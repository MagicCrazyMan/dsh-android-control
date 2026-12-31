/**
 * Paired-device registry and the Host side of the pairing/session handshake.
 *
 * All mutations here are fail-closed: a device is usable only after an owner
 * approves a pending request, and the approval is persisted before it becomes
 * effective. Invitations, pending requests, challenges and tickets are
 * deliberately process-local and bounded; approved public keys survive Host
 * restarts. No reusable device secret is stored on the Host.
 * @module dsh-android-control/device-pairing
 */

import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import {
  DEVICE_PROTOCOL_VERSION,
  DeviceAuthError,
  claimSigningText,
  createPairingCode,
  decodeBase64Url,
  deviceIdFor,
  formatPairingCode,
  generateHostIdentity,
  intersectScopes,
  loadHostIdentity,
  normalizePairingCode,
  normalizeScopes,
  pairStatusSigningText,
  pairingCodeMatches,
  pairingCodeLookupDigest,
  parseP256PublicKey,
  randomToken,
  sessionAcceptSigningText,
  sessionSigningText,
  sha256Base64Url,
  signText,
  verifyText,
  keyFingerprint,
} from './device-auth.js'

const REGISTRY_VERSION = 1
const ID_PATTERN = /^[A-Za-z0-9_-]{16,64}$/
const DEFAULT_CONFIG = Object.freeze({
  invitationTtlMs: 5 * 60_000,
  pendingTtlMs: 10 * 60_000,
  terminalRetentionMs: 30 * 60_000,
  challengeTtlMs: 60_000,
  ticketTtlMs: 30_000,
  maxInvitations: 32,
  maxPending: 64,
  maxChallenges: 512,
  maxTickets: 512,
  claimRate: { limit: 30, windowMs: 60_000 },
  pairingStatusRate: { limit: 120, windowMs: 60_000 },
  challengeRate: { limit: 60, windowMs: 60_000 },
  sessionRate: { limit: 60, windowMs: 60_000 },
})

/** @param {unknown} value @param {number} fallback */
function positiveNumber(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback
}

/** @param {unknown} value */
function opaqueId(value, label = 'id') {
  if (typeof value !== 'string' || !ID_PATTERN.test(value)) {
    throw new DeviceAuthError('invalid-request', `${label} is invalid`, 400)
  }
  return value
}

/** @param {unknown} value @param {string} label @param {number} max @param {boolean} required */
function cleanText(value, label, max, required = false) {
  if (value === undefined || value === null) {
    if (required) throw new DeviceAuthError('invalid-request', `${label} is required`, 400)
    return ''
  }
  if (typeof value !== 'string') throw new DeviceAuthError('invalid-request', `${label} must be text`, 400)
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, '').trim()
  if (cleaned.length > max) throw new DeviceAuthError('invalid-request', `${label} is too long`, 400)
  if (required && cleaned.length === 0) throw new DeviceAuthError('invalid-request', `${label} is required`, 400)
  return cleaned
}

/** Only these non-secret device details cross the pairing boundary. */
function cleanDeviceInfo(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new DeviceAuthError('invalid-device-info', 'deviceInfo must be an object', 400)
  }
  const name = cleanText(input.name, 'device name', 64)
  const model = cleanText(input.model, 'device model', 64)
  const manufacturer = cleanText(input.manufacturer, 'device manufacturer', 64)
  const androidVersion = cleanText(input.androidVersion, 'Android version', 40)
  const appVersion = cleanText(input.appVersion, 'app version', 40)
  if (input.capabilities !== undefined) {
    if (!Array.isArray(input.capabilities) || input.capabilities.length > 32
      || input.capabilities.some(item => typeof item !== 'string' || item.length === 0 || item.length > 40)) {
      throw new DeviceAuthError('invalid-device-info', 'device capabilities are invalid', 400)
    }
  }
  return {
    name: name || model || 'Android 设备',
    model,
    manufacturer,
    androidVersion,
    appVersion,
  }
}

/** @param {string} source */
function sourceKey(source) {
  return typeof source === 'string' && source.length > 0 ? source.slice(0, 160) : 'unknown'
}

/** @param {Record<string, unknown>} config */
function mergeConfig(config) {
  const merged = { ...DEFAULT_CONFIG, ...config }
  for (const key of ['claimRate', 'pairingStatusRate', 'challengeRate', 'sessionRate']) {
    merged[key] = { ...DEFAULT_CONFIG[key], ...(config?.[key] ?? {}) }
  }
  return merged
}

export class DevicePairingService {
  /**
   * @param {{
   *   stateDir: string,
   *   logger?: { info?: Function, warn?: Function, error?: Function },
   *   now?: () => number,
   *   config?: Partial<typeof DEFAULT_CONFIG>,
   * }} options
   */
  constructor({ stateDir, logger, now = () => Date.now(), config = {} }) {
    if (typeof stateDir !== 'string' || stateDir === '') throw new Error('stateDir is required')
    this.stateDir = stateDir
    this.logger = logger
    this.now = now
    this.config = mergeConfig(config)

    mkdirSync(stateDir, { recursive: true, mode: 0o700 })
    this.hostKeyPath = join(stateDir, 'app-host-key.pem')
    this.registryPath = join(stateDir, 'app-devices.json')
    this.auditPath = join(stateDir, 'app-audit.jsonl')

    this.#loadOrCreateHostKey()
    this.#loadRegistry()

    /** @type {Map<string, any>} */
    this.invitations = new Map()
    /** @type {Map<string, string>} code lookup digest → invitation id */
    this.invitationsByCode = new Map()
    /** @type {Map<string, any>} */
    this.pending = new Map()
    /** @type {Map<string, { deviceId: string, nonce: string, expiresAt: number }>} */
    this.challenges = new Map()
    /** @type {Map<string, { deviceId: string, sessionId: string, scopes: string[], expiresAt: number, used: boolean }>} */
    this.tickets = new Map()
    /** @type {Map<string, { start: number, count: number }>} */
    this.rate = new Map()
    /** @type {Set<(deviceId: string, reason: string) => void>} */
    this.revocationListeners = new Set()
  }

  get hostInfo() {
    return {
      hostId: this.host.hostId,
      publicKey: this.host.publicKey,
      fingerprint: this.host.fingerprint,
      protocolVersion: DEVICE_PROTOCOL_VERSION,
    }
  }

  /**
   * Subscribe to invalidation of a device's active authorization or scopes.
   * Connections must close their authenticated sockets when called.
   * @param {(deviceId: string, reason: string) => void} listener
   * @returns {() => void}
   */
  onInvalidated(listener) {
    if (typeof listener !== 'function') throw new TypeError('listener must be a function')
    this.revocationListeners.add(listener)
    return () => this.revocationListeners.delete(listener)
  }

  // ---------------------------------------------------------------------------
  // Owner-authorized operations (HTTP handlers enforce the owner principal).

  /**
   * Generate a one-time invitation. The plaintext code is returned once and
   * only its digest is retained; it is never written to disk or logs.
   * @param {{ scopes: string[], ttlMs?: number }} input
   */
  createInvitation({ scopes, ttlMs } = {}) {
    const now = this.now()
    this.#prune(now)
    const allowedScopes = normalizeScopes(scopes)
    const active = [...this.invitations.values()].filter(item => item.expiresAt > now && item.cancelledAt === null)
    if (this.invitations.size >= this.config.maxInvitations || active.length >= this.config.maxInvitations) {
      throw new DeviceAuthError('invitation-limit', 'too many outstanding invitations', 409)
    }
    const ttl = ttlMs === undefined
      ? this.config.invitationTtlMs
      : Math.min(Math.max(positiveNumber(ttlMs, this.config.invitationTtlMs), 1_000), 3_600_000)
    let invitationId
    let code
    let codeDigest
    let codeLookup
    do {
      invitationId = randomToken(18)
      code = createPairingCode()
      codeDigest = pairingCodeLookupDigest(code)
      codeLookup = codeDigest.toString('hex')
    } while (this.invitations.has(invitationId) || this.invitationsByCode.has(codeLookup))
    const invitation = {
      id: invitationId,
      codeDigest,
      codeLookup,
      allowedScopes,
      createdAt: now,
      expiresAt: now + ttl,
      cancelledAt: null,
      consumedBy: null,
      pendingId: null,
    }
    this.invitations.set(invitationId, invitation)
    this.invitationsByCode.set(codeLookup, invitationId)
    this.#audit('invitation.created', { invitationId, scopes: allowedScopes, expiresAt: invitation.expiresAt })
    return {
      invitationId,
      code: formatPairingCode(code),
      allowedScopes,
      createdAt: now,
      expiresAt: invitation.expiresAt,
      host: this.hostInfo,
    }
  }

  /** Cancel an unclaimed invitation. @param {{ invitationId: string }} input */
  cancelInvitation({ invitationId } = {}) {
    const now = this.now()
    this.#prune(now)
    const id = opaqueId(invitationId, 'invitationId')
    const invitation = this.invitations.get(id)
    if (invitation === undefined) throw new DeviceAuthError('invitation-not-found', 'invitation not found', 404)
    if (invitation.pendingId !== null) {
      throw new DeviceAuthError('invitation-claimed', 'invitation has already been claimed; decide its request instead', 409)
    }
    if (invitation.cancelledAt === null) {
      invitation.cancelledAt = now
      this.invitationsByCode.delete(invitation.codeLookup)
      this.#audit('invitation.cancelled', { invitationId: id })
    }
    return { invitationId: id, cancelled: true }
  }

  /** List only requests still awaiting an owner decision. */
  listPending() {
    const now = this.now()
    this.#prune(now)
    return [...this.pending.values()]
      .filter(item => this.#pendingStatus(item, now) === 'pending')
      .map(item => ({
        pendingId: item.id,
        deviceId: item.deviceId,
        device: { ...item.deviceInfo },
        allowedScopes: [...item.allowedScopes],
        createdAt: item.createdAt,
        expiresAt: item.expiresAt,
        fingerprint: keyFingerprint(item.publicKey),
      }))
  }

  /**
   * Record the first owner decision. Repeating a decision returns the original
   * result; an approved device is persisted before the pending state changes.
   * @param {{ pendingId: string, approve: boolean, scopes?: string[] }} input
   */
  decidePending({ pendingId, approve, scopes } = {}) {
    const now = this.now()
    this.#prune(now)
    const id = opaqueId(pendingId, 'pendingId')
    const request = this.pending.get(id)
    if (request === undefined) throw new DeviceAuthError('pending-not-found', 'pairing request not found', 404)
    const status = this.#pendingStatus(request, now)
    if (status !== 'pending') return this.#publicDecision(request, status)
    if (approve !== true && approve !== false) {
      throw new DeviceAuthError('invalid-request', 'approve must be true or false', 400)
    }
    if (approve === false) {
      request.status = 'denied'
      request.decidedAt = now
      this.#audit('pairing.denied', { pendingId: id, deviceId: request.deviceId })
      return this.#publicDecision(request, 'denied')
    }
    const grantedScopes = normalizeScopes(scopes)
    if (intersectScopes(grantedScopes, request.allowedScopes).length !== grantedScopes.length) {
      throw new DeviceAuthError('invalid-scopes', 'granted scopes exceed the invitation', 400)
    }
    const previous = this.devices.get(request.deviceId)
    const activePrevious = previous !== undefined && previous.revokedAt === null
    const record = {
      deviceId: request.deviceId,
      publicKey: request.publicKey,
      ...request.deviceInfo,
      scopes: grantedScopes,
      createdAt: previous?.createdAt ?? request.createdAt,
      approvedAt: now,
      lastSeenAt: null,
      revokedAt: null,
      revokedReason: null,
    }
    this.devices.set(record.deviceId, record)
    try {
      this.#saveRegistry()
    } catch (error) {
      if (previous === undefined) this.devices.delete(record.deviceId)
      else this.devices.set(record.deviceId, previous)
      throw error
    }
    request.status = 'approved'
    request.decidedAt = now
    request.scopes = grantedScopes
    request.invalidatedAt = now
    this.#invalidateDeviceAuth(record.deviceId)
    this.#audit('pairing.approved', {
      pendingId: id,
      deviceId: record.deviceId,
      scopes: grantedScopes,
      replacesGrant: activePrevious,
    })
    if (activePrevious) this.#notifyInvalidated(record.deviceId, 'grant-changed')
    return this.#publicDecision(request, 'approved')
  }

  /** List active device grants, without public keys. */
  listDevices() {
    this.#prune(this.now())
    return [...this.devices.values()]
      .filter(record => record.revokedAt === null)
      .map(record => this.#publicDevice(record))
  }

  /**
   * Rename a device or replace its scopes. Scope changes invalidate every
   * live session and ticket so narrower permissions take effect immediately.
   * @param {{ deviceId: string, name?: string, scopes?: string[] }} input
   */
  updateDevice({ deviceId, name, scopes } = {}) {
    const id = opaqueId(deviceId, 'deviceId')
    const record = this.#activeDevice(id)
    let changedScopes = false
    if (name !== undefined) record.name = cleanText(name, 'device name', 64, true)
    if (scopes !== undefined) {
      const next = normalizeScopes(scopes)
      changedScopes = next.join(',') !== record.scopes.join(',')
      record.scopes = next
    }
    try {
      this.#saveRegistry()
    } catch (error) {
      // Re-read the persisted copy so an unsaved in-memory change cannot remain.
      this.#loadRegistry()
      throw error
    }
    this.#audit('device.updated', { deviceId: id, scopes: record.scopes, scopesChanged: changedScopes })
    if (changedScopes) {
      this.#invalidateDeviceAuth(id)
      this.#notifyInvalidated(id, 'scopes-changed')
    }
    return this.#publicDevice(record)
  }

  /**
   * Refresh the helper version an authenticated device reports in its
   * `hello`. This is advisory metadata: an unchanged or empty version is a
   * no-op, and a persistence failure is logged without blocking the session.
   * @param {string} deviceId
   * @param {string} appVersion
   * @returns {boolean} whether the stored version changed
   */
  recordConnectedAppVersion(deviceId, appVersion) {
    const record = this.devices.get(deviceId)
    if (record === undefined || record.revokedAt !== null) return false
    const next = cleanText(appVersion, 'app version', 40)
    if (next === '' || next === record.appVersion) return false
    const previous = record.appVersion
    record.appVersion = next
    try {
      this.#saveRegistry()
    } catch (error) {
      record.appVersion = previous
      this.logger?.warn?.(`[android-control] could not persist app version for ${record.deviceId}: ${error?.message ?? error}`)
      return false
    }
    this.#audit('device.app_version', { deviceId: record.deviceId, appVersion: next })
    return true
  }

  /** Revoke one device grant. The next session and every live socket fail. */
  revokeDevice({ deviceId } = {}) {
    const id = opaqueId(deviceId, 'deviceId')
    const record = this.devices.get(id)
    if (record === undefined) throw new DeviceAuthError('device-not-found', 'device not found', 404)
    if (record.revokedAt !== null) {
      this.#invalidateDeviceAuth(id)
      this.#notifyInvalidated(id, 'revoked')
      return this.#publicDevice(record)
    }
    const now = this.now()
    record.revokedAt = now
    record.revokedReason = 'owner'
    try {
      this.#saveRegistry()
    } catch (error) {
      record.revokedAt = null
      record.revokedReason = null
      throw error
    }
    this.#invalidateDeviceAuth(id)
    this.#notifyInvalidated(id, 'revoked')
    this.#audit('device.revoked', { deviceId: id })
    return this.#publicDevice(record)
  }

  // ---------------------------------------------------------------------------
  // Unauthenticated device-facing handshake endpoints.

  /**
   * Claim a one-time invitation with a device public key and proof of
   * possession. Successful claims wait for an owner decision before use.
   * @param {Record<string, any>} input
   * @param {{ source?: string }} [context]
   */
  claimPairing(input, context = {}) {
    const now = this.now()
    this.#prune(now)
    this.#takeRate('claim', sourceKey(context.source), this.config.claimRate)
    let code
    try {
      code = normalizePairingCode(input?.code)
    } catch {
      throw new DeviceAuthError('invalid-invitation', 'invitation is not valid', 401)
    }
    const codeLookup = pairingCodeLookupDigest(code).toString('hex')
    const invitationId = this.invitationsByCode.get(codeLookup)
    const invitation = invitationId === undefined ? undefined : this.invitations.get(invitationId)
    if (invitation === undefined || invitation.cancelledAt !== null) {
      this.#audit('pairing.claim_failed', { reason: 'invitation' })
      throw new DeviceAuthError('invalid-invitation', 'invitation is not valid', 401)
    }
    if (!pairingCodeMatches(code, invitation.codeDigest)) {
      this.#audit('pairing.claim_failed', { reason: 'invitation' })
      throw new DeviceAuthError('invalid-invitation', 'invitation is not valid', 401)
    }
    if (invitation.consumedBy === null && invitation.expiresAt <= now) {
      this.#audit('pairing.claim_failed', { reason: 'expired', invitationId })
      throw new DeviceAuthError('invalid-invitation', 'invitation is not valid', 401)
    }
    if (input?.protocolVersion !== DEVICE_PROTOCOL_VERSION) {
      throw new DeviceAuthError('protocol-version', 'unsupported protocol version', 400)
    }
    const { spki } = parseP256PublicKey(input?.publicKey)
    if (spki !== input.publicKey) {
      throw new DeviceAuthError('invalid-public-key', 'public key is not canonical', 400)
    }
    const deviceId = opaqueId(input?.deviceId, 'deviceId')
    if (deviceId !== deviceIdFor(spki)) {
      throw new DeviceAuthError('invalid-device-id', 'deviceId does not match the public key', 400)
    }
    if (input?.hostId !== this.host.hostId) {
      throw new DeviceAuthError('invalid-host', 'invitation belongs to another Host', 400)
    }
    const signingText = claimSigningText({
      invitationId,
      hostId: this.host.hostId,
      code,
      deviceId,
      publicKey: spki,
      protocolVersion: DEVICE_PROTOCOL_VERSION,
    })
    if (!verifyText(spki, signingText, input?.signature)) {
      throw new DeviceAuthError('invalid-proof', 'device key proof is invalid', 401)
    }
    const deviceInfo = cleanDeviceInfo(input?.deviceInfo)

    if (invitation.consumedBy !== null) {
      if (invitation.consumedBy !== deviceId) {
        throw new DeviceAuthError('invitation-used', 'invitation has already been used', 409)
      }
      const previous = this.pending.get(invitation.pendingId)
      if (previous === undefined) {
        throw new DeviceAuthError('invitation-used', 'invitation has already been used', 409)
      }
      const status = this.#pendingStatus(previous, now)
      if (status === 'expired') {
        this.#audit('pairing.expired', { pendingId: previous.id, deviceId })
      }
      return {
        pendingId: previous.id,
        status,
        expiresAt: previous.expiresAt,
        allowedScopes: [...previous.allowedScopes],
        host: this.hostInfo,
      }
    }
    const outstanding = [...this.pending.values()].filter(item => this.#pendingStatus(item, now) === 'pending')
    if (outstanding.length >= this.config.maxPending) {
      throw new DeviceAuthError('pending-limit', 'too many pairing requests; try again later', 503)
    }
    const pendingId = randomToken(18)
    const request = {
      id: pendingId,
      invitationId,
      deviceId,
      publicKey: spki,
      deviceInfo,
      allowedScopes: [...invitation.allowedScopes],
      status: 'pending',
      createdAt: now,
      expiresAt: now + this.config.pendingTtlMs,
      decidedAt: null,
      scopes: [],
      invalidatedAt: null,
    }
    this.pending.set(pendingId, request)
    invitation.consumedBy = deviceId
    invitation.pendingId = pendingId
    this.#audit('pairing.requested', {
      invitationId,
      pendingId,
      deviceId,
      scopes: request.allowedScopes,
    })
    return {
      pendingId,
      status: 'pending',
      expiresAt: request.expiresAt,
      allowedScopes: [...request.allowedScopes],
      host: this.hostInfo,
    }
  }

  /**
   * Read a pending request's status with a device-key signature. This is
   * read-only and has no bearer secret: an unknown key cannot impersonate it.
   * @param {Record<string, any>} input
   * @param {{ source?: string }} [context]
   */
  pairingStatus(input, context = {}) {
    const now = this.now()
    this.#prune(now)
    this.#takeRate('pair-status', sourceKey(context.source), this.config.pairingStatusRate)
    const pendingId = opaqueId(input?.pendingId, 'pendingId')
    const deviceId = opaqueId(input?.deviceId, 'deviceId')
    const request = this.pending.get(pendingId)
    if (request === undefined || request.deviceId !== deviceId) {
      throw new DeviceAuthError('pending-not-found', 'pairing request not found', 404)
    }
    const signingText = pairStatusSigningText({ pendingId, deviceId, hostId: this.host.hostId })
    if (!verifyText(request.publicKey, signingText, input?.signature)) {
      throw new DeviceAuthError('invalid-proof', 'device key proof is invalid', 401)
    }
    const status = this.#pendingStatus(request, now)
    if (status === 'expired' && request.expiredAudited !== true) {
      request.expiredAudited = true
      this.#audit('pairing.expired', { pendingId, deviceId })
    }
    return {
      pendingId,
      status,
      ...(status === 'approved' ? { scopes: [...request.scopes] } : {}),
      ...(status === 'pending' || status === 'approved' ? { expiresAt: request.expiresAt } : {}),
      hostId: this.host.hostId,
    }
  }

  /**
   * Issue a fresh, short-lived challenge for a currently approved device.
   * @param {Record<string, any>} input
   * @param {{ source?: string }} [context]
   */
  createSessionChallenge(input, context = {}) {
    const now = this.now()
    this.#prune(now)
    this.#takeRate('challenge', sourceKey(context.source), this.config.challengeRate)
    const deviceId = opaqueId(input?.deviceId, 'deviceId')
    const record = this.#activeDeviceOrNull(deviceId)
    if (record === null) {
      this.#audit('session.challenge_failed', { deviceId, reason: 'not-authorized' })
      throw new DeviceAuthError('device-not-authorized', 'device is not authorized', 401)
    }
    if (this.challenges.size >= this.config.maxChallenges) {
      throw new DeviceAuthError('challenge-limit', 'too many outstanding challenges', 503)
    }
    const challengeId = randomToken(16)
    const nonce = randomToken(32)
    const expiresAt = now + this.config.challengeTtlMs
    this.challenges.set(challengeId, { deviceId, nonce, expiresAt })
    return { challengeId, nonce, expiresAt, protocolVersion: DEVICE_PROTOCOL_VERSION, hostId: this.host.hostId }
  }

  /**
   * Exchange a device-signed challenge for a one-use WebSocket ticket and a
   * Host signature over this fresh session.
   * @param {Record<string, any>} input
   * @param {{ source?: string }} [context]
   */
  createSessionTicket(input, context = {}) {
    const now = this.now()
    this.#prune(now)
    this.#takeRate('session', sourceKey(context.source), this.config.sessionRate)
    const challengeId = opaqueId(input?.challengeId, 'challengeId')
    const deviceId = opaqueId(input?.deviceId, 'deviceId')
    const challenge = this.challenges.get(challengeId)
    // Consume before checking the proof so a captured challenge has one attempt.
    if (challenge !== undefined) this.challenges.delete(challengeId)
    if (challenge === undefined || challenge.deviceId !== deviceId || challenge.expiresAt <= now) {
      throw new DeviceAuthError('challenge-invalid', 'session challenge is invalid or expired', 401)
    }
    const record = this.#activeDeviceOrNull(deviceId)
    if (record === null) {
      this.#audit('session.proof_failed', { deviceId, reason: 'not-authorized' })
      throw new DeviceAuthError('device-not-authorized', 'device is not authorized', 401)
    }
    if (input?.protocolVersion !== DEVICE_PROTOCOL_VERSION) {
      throw new DeviceAuthError('protocol-version', 'unsupported protocol version', 400)
    }
    let clientNonce
    try {
      const bytes = decodeBase64Url(input?.clientNonce, 'clientNonce', 64)
      if (bytes.length < 16) throw new Error('short nonce')
      clientNonce = input.clientNonce
    } catch {
      throw new DeviceAuthError('invalid-request', 'clientNonce is invalid', 400)
    }
    const signingText = sessionSigningText({
      challengeId,
      nonce: challenge.nonce,
      deviceId,
      hostId: this.host.hostId,
      clientNonce,
      protocolVersion: DEVICE_PROTOCOL_VERSION,
    })
    if (!verifyText(record.publicKey, signingText, input?.signature)) {
      this.#audit('session.proof_failed', { deviceId, reason: 'signature' })
      throw new DeviceAuthError('invalid-proof', 'device key proof is invalid', 401)
    }
    if (this.tickets.size >= this.config.maxTickets) {
      throw new DeviceAuthError('ticket-limit', 'too many outstanding tickets', 503)
    }
    const sessionId = randomToken(16)
    const ticket = randomToken(32)
    const expiresAt = now + this.config.ticketTtlMs
    const ticketDigest = sha256Base64Url(ticket)
    this.tickets.set(ticketDigest, {
      deviceId,
      sessionId,
      scopes: [...record.scopes],
      expiresAt,
      used: false,
    })
    const hostProof = signText(this.host.privateKey, sessionAcceptSigningText({
      hostId: this.host.hostId,
      deviceId,
      sessionId,
      clientNonce,
      protocolVersion: DEVICE_PROTOCOL_VERSION,
    }))
    record.lastSeenAt = now
    try {
      this.#saveRegistry()
    } catch {
      // Last-seen persistence is advisory; authentication does not depend on it.
    }
    this.#audit('session.ticket_issued', { deviceId, sessionId, scopes: record.scopes })
    return {
      sessionId,
      ticket,
      expiresAt,
      hostProof,
      scopes: [...record.scopes],
      protocolVersion: DEVICE_PROTOCOL_VERSION,
    }
  }

  /**
   * Single-use ticket consumption for the WebSocket upgrade. The returned
   * session is authenticated but not yet active on a socket.
   * @param {unknown} ticket
   */
  consumeSessionTicket(ticket) {
    const now = this.now()
    this.#prune(now)
    if (typeof ticket !== 'string' || ticket.length === 0 || ticket.length > 128) {
      throw new DeviceAuthError('ticket-invalid', 'device session ticket is invalid', 401)
    }
    const digest = sha256Base64Url(ticket)
    const entry = this.tickets.get(digest)
    if (entry === undefined || entry.used || entry.expiresAt <= now) {
      throw new DeviceAuthError('ticket-invalid', 'device session ticket is invalid', 401)
    }
    // Consume before checking the registry root: a ticket never gets two tries.
    entry.used = true
    this.tickets.delete(digest)
    const record = this.#activeDeviceOrNull(entry.deviceId)
    if (record === null) throw new DeviceAuthError('device-not-authorized', 'device is not authorized', 401)
    const scopes = intersectScopes(record.scopes, entry.scopes)
    if (scopes.length === 0) throw new DeviceAuthError('device-not-authorized', 'device is not authorized', 401)
    return {
      sessionId: entry.sessionId,
      deviceId: record.deviceId,
      scopes,
      device: { name: record.name, model: record.model, appVersion: record.appVersion },
    }
  }

  // ---------------------------------------------------------------------------
  // Internal state and helpers.

  /** @param {string} deviceId */
  #activeDeviceOrNull(deviceId) {
    const record = this.devices.get(deviceId)
    return record !== undefined && record.revokedAt === null ? record : null
  }

  /** @param {string} deviceId */
  #activeDevice(deviceId) {
    const record = this.#activeDeviceOrNull(deviceId)
    if (record === null) throw new DeviceAuthError('device-not-found', 'device not found', 404)
    return record
  }

  /** @param {any} record @param {number} now */
  #pendingStatus(record, now) {
    if (record.status === 'pending' && record.expiresAt <= now) return 'expired'
    return record.status
  }

  /** @param {any} request @param {string} status */
  #publicDecision(request, status) {
    return {
      pendingId: request.id,
      deviceId: request.deviceId,
      status,
      ...(status === 'approved' ? { scopes: [...request.scopes] } : {}),
    }
  }

  /** @param {any} record */
  #publicDevice(record) {
    return {
      deviceId: record.deviceId,
      name: record.name,
      model: record.model,
      manufacturer: record.manufacturer,
      androidVersion: record.androidVersion,
      appVersion: record.appVersion,
      scopes: [...record.scopes],
      fingerprint: keyFingerprint(record.publicKey),
      createdAt: record.createdAt,
      approvedAt: record.approvedAt,
      lastSeenAt: record.lastSeenAt,
      revokedAt: record.revokedAt,
    }
  }

  /** @param {string} deviceId */
  #invalidateDeviceAuth(deviceId) {
    for (const [id, challenge] of this.challenges) {
      if (challenge.deviceId === deviceId) this.challenges.delete(id)
    }
    for (const [digest, ticket] of this.tickets) {
      if (ticket.deviceId === deviceId) this.tickets.delete(digest)
    }
  }

  /** @param {string} deviceId @param {string} reason */
  #notifyInvalidated(deviceId, reason) {
    for (const listener of this.revocationListeners) {
      try {
        listener(deviceId, reason)
      } catch (error) {
        this.logger?.warn?.(`[android-control] device invalidation listener failed: ${error?.message ?? error}`)
      }
    }
  }

  #loadOrCreateHostKey() {
    if (existsSync(this.hostKeyPath)) {
      const privatePem = readFileSync(this.hostKeyPath, 'utf8')
      this.host = loadHostIdentity(privatePem)
      try {
        chmodSync(this.hostKeyPath, 0o600)
      } catch {
        // Read access already succeeded; permissions are best-effort here.
      }
      return
    }
    const generated = generateHostIdentity()
    try {
      writeFileSync(this.hostKeyPath, generated.privatePem, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    } catch (error) {
      if (error?.code === 'EEXIST') {
        this.host = loadHostIdentity(readFileSync(this.hostKeyPath, 'utf8'))
        return
      }
      throw new DeviceAuthError('host-key-write-failed', 'could not persist Host identity key', 500)
    }
    this.host = {
      privateKey: loadHostIdentity(generated.privatePem).privateKey,
      publicKey: generated.publicKey,
      hostId: generated.hostId,
      fingerprint: generated.fingerprint,
    }
  }

  #loadRegistry() {
    /** @type {Map<string, any>} */
    const devices = new Map()
    if (existsSync(this.registryPath)) {
      let parsed
      try {
        parsed = JSON.parse(readFileSync(this.registryPath, 'utf8'))
      } catch {
        throw new DeviceAuthError('registry-invalid', 'device registry is unreadable', 500)
      }
      if (parsed === null || typeof parsed !== 'object' || parsed.version !== REGISTRY_VERSION
        || !Array.isArray(parsed.devices)) {
        throw new DeviceAuthError('registry-invalid', 'device registry has an unsupported format', 500)
      }
      for (const item of parsed.devices) {
        const record = this.#validateStoredDevice(item)
        if (devices.has(record.deviceId)) {
          throw new DeviceAuthError('registry-invalid', 'device registry contains duplicate devices', 500)
        }
        devices.set(record.deviceId, record)
      }
    }
    this.devices = devices
  }

  /** @param {any} item */
  #validateStoredDevice(item) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      throw new DeviceAuthError('registry-invalid', 'device registry entry is invalid', 500)
    }
    let spki
    try {
      spki = parseP256PublicKey(item.publicKey).spki
    } catch {
      throw new DeviceAuthError('registry-invalid', 'device registry contains an invalid public key', 500)
    }
    const deviceId = opaqueId(item.deviceId, 'stored deviceId')
    if (deviceId !== deviceIdFor(spki)) {
      throw new DeviceAuthError('registry-invalid', 'device registry key does not match its identity', 500)
    }
    const scopes = normalizeScopes(item.scopes, { allowEmpty: true })
    return {
      deviceId,
      publicKey: spki,
      name: cleanText(item.name, 'stored device name', 64, true),
      model: cleanText(item.model, 'stored device model', 64),
      manufacturer: cleanText(item.manufacturer, 'stored device manufacturer', 64),
      androidVersion: cleanText(item.androidVersion, 'stored Android version', 40),
      appVersion: cleanText(item.appVersion, 'stored app version', 40),
      scopes,
      createdAt: positiveNumber(item.createdAt, 0),
      approvedAt: positiveNumber(item.approvedAt, 0),
      lastSeenAt: item.lastSeenAt === null ? null : positiveNumber(item.lastSeenAt, 0),
      revokedAt: item.revokedAt === null || item.revokedAt === undefined ? null : positiveNumber(item.revokedAt, 0),
      revokedReason: typeof item.revokedReason === 'string' ? item.revokedReason : null,
    }
  }

  #saveRegistry() {
    const payload = `${JSON.stringify({
      version: REGISTRY_VERSION,
      devices: [...this.devices.values()],
    }, null, 2)}\n`
    const temporary = `${this.registryPath}.${process.pid}.${randomToken(6)}.tmp`
    try {
      writeFileSync(temporary, payload, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
      renameSync(temporary, this.registryPath)
      try {
        chmodSync(this.registryPath, 0o600)
      } catch {
        // Best effort; the file was created 0600 and renamed atomically.
      }
    } catch {
      try {
        unlinkSync(temporary)
      } catch {
        // Nothing to clean up.
      }
      throw new DeviceAuthError('registry-write-failed', 'could not persist the device registry', 500)
    }
  }

  /** @param {number} now */
  #prune(now) {
    const retention = this.config.terminalRetentionMs
    for (const [id, invitation] of this.invitations) {
      if (invitation.expiresAt + retention <= now) {
        this.invitations.delete(id)
        this.invitationsByCode.delete(invitation.codeLookup)
      }
    }
    for (const [id, request] of this.pending) {
      const status = request.status === 'pending' && request.expiresAt <= now ? 'expired' : request.status
      if (request.expiresAt + retention <= now && (status !== 'pending' || request.expiresAt <= now)) {
        this.pending.delete(id)
      }
    }
    for (const [id, challenge] of this.challenges) {
      if (challenge.expiresAt <= now) this.challenges.delete(id)
    }
    for (const [digest, ticket] of this.tickets) {
      if (ticket.expiresAt + 60_000 <= now) this.tickets.delete(digest)
    }
    if (this.rate.size > 2048) this.#pruneRate(now)
  }

  /** @param {string} bucket @param {string} key @param {{ limit: number, windowMs: number }} rule */
  #takeRate(bucket, key, rule) {
    const now = this.now()
    const mapKey = `${bucket}\0${key}`
    const entry = this.rate.get(mapKey)
    if (entry === undefined || entry.start + rule.windowMs <= now) {
      this.rate.set(mapKey, { start: now, count: 1 })
      return
    }
    if (entry.count >= rule.limit) {
      throw new DeviceAuthError('rate-limited', 'too many requests; try again later', 429)
    }
    entry.count += 1
  }

  /** @param {number} now */
  #pruneRate(now) {
    const maxWindow = Math.max(
      this.config.claimRate.windowMs,
      this.config.pairingStatusRate.windowMs,
      this.config.challengeRate.windowMs,
      this.config.sessionRate.windowMs,
    )
    for (const [key, entry] of this.rate) {
      if (entry.start + maxWindow <= now) this.rate.delete(key)
    }
  }

  /** @param {string} event @param {Record<string, unknown>} details */
  #audit(event, details) {
    const record = { at: new Date(this.now()).toISOString(), event, ...details }
    try {
      appendFileSync(this.auditPath, `${JSON.stringify(record)}\n`, { encoding: 'utf8', mode: 0o600 })
    } catch (error) {
      this.logger?.warn?.(`[android-control] could not append app audit event: ${error?.message ?? error}`)
    }
    this.logger?.info?.(`[android-control] app ${event}`)
  }
}

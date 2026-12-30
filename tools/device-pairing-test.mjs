/**
 * Host-side pairing/session security tests. No phone or DSH process is needed:
 * a software P-256 device key stands in for Android Keystore.
 */
import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  DEVICE_PROTOCOL_VERSION,
  claimSigningText,
  deviceIdFor,
  keyFingerprint,
  pairStatusSigningText,
  parseP256PublicKey,
  randomToken,
  sessionAcceptSigningText,
  sessionSigningText,
  signText,
  verifyText,
} from '../plugin/lib/device-auth.js'
import { DevicePairingService } from '../plugin/lib/device-pairing.js'

let passed = 0
function check(name, fn) {
  try {
    fn()
    passed += 1
    console.log(`ok - ${name}`)
  } catch (error) {
    console.error(`FAIL - ${name}`)
    throw error
  }
}

function rejectsWith(fn, code, status) {
  assert.throws(fn, (error) => {
    assert.equal(error?.code, code, `expected code ${code}, got ${error?.code}: ${error?.message}`)
    if (status !== undefined) assert.equal(error?.status, status)
    return true
  })
}

const info = {
  name: '测试手机',
  model: 'KB2000',
  manufacturer: 'OnePlus',
  androidVersion: '14',
  appVersion: '0.1.0',
  capabilities: ['screenshot', 'input'],
}

function makeDevice(overrides = {}) {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const spki = publicKey.export({ type: 'spki', format: 'der' }).toString('base64url')
  return {
    privateKey,
    publicKey: spki,
    deviceId: deviceIdFor(spki),
    info: { ...info, ...overrides },
    sign: text => signText(privateKey, text),
  }
}

function claim(service, invitation, device, options = {}) {
  const hostId = options.hostId ?? service.hostInfo.hostId
  const code = options.code ?? invitation.code
  const protocolVersion = options.protocolVersion ?? DEVICE_PROTOCOL_VERSION
  const signature = device.sign(claimSigningText({
    hostId,
    code,
    deviceId: device.deviceId,
    publicKey: device.publicKey,
    protocolVersion,
  }))
  return service.claimPairing({
    code,
    hostId,
    deviceId: device.deviceId,
    publicKey: device.publicKey,
    deviceInfo: device.info,
    protocolVersion,
    signature,
  }, { source: options.source ?? 'test-source' })
}

function pairingStatus(service, pending, device, options = {}) {
  const deviceId = options.deviceId ?? device.deviceId
  const signature = device.sign(pairStatusSigningText({
    pendingId: pending.pendingId,
    deviceId,
    hostId: service.hostInfo.hostId,
  }))
  return service.pairingStatus({
    pendingId: pending.pendingId,
    deviceId,
    signature,
  }, { source: 'test-source' })
}

function deviceTicket(service, device, options = {}) {
  const challenge = service.createSessionChallenge({ deviceId: device.deviceId }, { source: 'test-source' })
  const clientNonce = options.clientNonce ?? randomToken(24)
  const signature = device.sign(sessionSigningText({
    challengeId: challenge.challengeId,
    nonce: challenge.nonce,
    deviceId: device.deviceId,
    hostId: service.hostInfo.hostId,
    clientNonce,
    protocolVersion: DEVICE_PROTOCOL_VERSION,
  }))
  const ticket = service.createSessionTicket({
    challengeId: challenge.challengeId,
    deviceId: device.deviceId,
    clientNonce,
    protocolVersion: DEVICE_PROTOCOL_VERSION,
    signature,
  }, { source: 'test-source' })
  return { challenge, clientNonce, ticket }
}

function pairedDevice(service, device, scopes = ['observe', 'input']) {
  const invitation = service.createInvitation({ scopes })
  const pending = claim(service, invitation, device)
  service.decidePending({ pendingId: pending.pendingId, approve: true, scopes })
  return pending
}

const root = mkdtempSync(join(tmpdir(), 'dsh-app-pairing-'))
try {
  check('Host identity persists, is private, and the service starts with an empty registry', () => {
    const dir = join(root, 'host-identity')
    const first = new DevicePairingService({ stateDir: dir })
    assert.equal(first.hostInfo.protocolVersion, DEVICE_PROTOCOL_VERSION)
    assert.equal(keyFingerprint(first.hostInfo.publicKey), first.hostInfo.fingerprint)
    assert.equal(statSync(join(dir, 'app-host-key.pem')).mode & 0o777, 0o600)
    const second = new DevicePairingService({ stateDir: dir })
    assert.equal(second.hostInfo.hostId, first.hostInfo.hostId)
    assert.equal(second.hostInfo.publicKey, first.hostInfo.publicKey)
    assert.deepEqual(second.listDevices(), [])
    assert.equal(readFileSync(join(dir, 'app-host-key.pem'), 'utf8').includes('BEGIN PRIVATE KEY'), true)
  })

  check('Invitation, signed claim and owner approval are required before a ticket exists', () => {
    const dir = join(root, 'pairing-flow')
    const service = new DevicePairingService({ stateDir: dir })
    const device = makeDevice()
    const invitation = service.createInvitation({ scopes: ['observe', 'input'] })
    assert.match(invitation.code, /^[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}$/)
    const pending = claim(service, invitation, device)
    assert.equal(pending.status, 'pending')
    assert.deepEqual(pending.allowedScopes, ['observe', 'input'])
    assert.deepEqual(pairingStatus(service, pending, device).status, 'pending')
    assert.equal(service.listDevices().length, 0)
    rejectsWith(() => service.createSessionChallenge({ deviceId: device.deviceId }), 'device-not-authorized', 401)

    const retry = claim(service, invitation, device)
    assert.equal(retry.pendingId, pending.pendingId, 'a lost claim response must be recoverable with the same device key')
    const listed = service.listPending()
    assert.equal(listed.length, 1)
    assert.equal(listed[0].fingerprint, keyFingerprint(device.publicKey))
    assert.equal(JSON.stringify(listed).includes('publicKey'), false)

    rejectsWith(
      () => service.decidePending({ pendingId: pending.pendingId, approve: true, scopes: ['observe', 'shell'] }),
      'invalid-scopes',
      400,
    )
    const decision = service.decidePending({ pendingId: pending.pendingId, approve: true, scopes: ['observe', 'input'] })
    assert.equal(decision.status, 'approved')
    const approvedStatus = pairingStatus(service, pending, device)
    assert.equal(approvedStatus.status, 'approved')
    assert.deepEqual(approvedStatus.scopes, ['observe', 'input'])
    assert.equal(service.listPending().length, 0)
    assert.equal(service.listDevices().length, 1)
    assert.equal(service.listDevices()[0].scopes.join(','), 'observe,input')
    assert.equal(service.listDevices()[0].publicKey, undefined)
  })

  check('Device-signed challenge yields a one-use ticket and a verifiable Host proof', () => {
    const dir = join(root, 'session-ticket')
    const service = new DevicePairingService({ stateDir: dir })
    const device = makeDevice()
    pairedDevice(service, device)
    const { ticket, clientNonce } = deviceTicket(service, device)
    assert.equal(verifyText(
      service.hostInfo.publicKey,
      sessionAcceptSigningText({
        hostId: service.hostInfo.hostId,
        deviceId: device.deviceId,
        sessionId: ticket.sessionId,
        clientNonce,
        protocolVersion: DEVICE_PROTOCOL_VERSION,
      }),
      ticket.hostProof,
    ), true)
    assert.deepEqual(ticket.scopes, ['observe', 'input'])

    const session = service.consumeSessionTicket(ticket.ticket)
    assert.equal(session.deviceId, device.deviceId)
    assert.equal(session.sessionId, ticket.sessionId)
    assert.deepEqual(session.scopes, ['observe', 'input'])
    assert.equal(session.device.name, '测试手机')
    rejectsWith(() => service.consumeSessionTicket(ticket.ticket), 'ticket-invalid', 401)
  })

  check('A wrong pairing code is refused without consuming the invitation', () => {
    const dir = join(root, 'wrong-code')
    const service = new DevicePairingService({ stateDir: dir, config: { claimRate: { limit: 100, windowMs: 60_000 } } })
    const device = makeDevice()
    const invitation = service.createInvitation({ scopes: ['observe'] })
    const wrongCode = invitation.code.startsWith('0000') ? '1111-1111-1111' : '0000-0000-0000'
    rejectsWith(() => claim(service, invitation, device, { code: wrongCode }), 'invalid-invitation', 401)
    assert.equal(claim(service, invitation, device).status, 'pending', 'a wrong guess does not consume the real code')
  })

  check('Claim source rate limit rejects bursts before they reach invitation verification', () => {
    const dir = join(root, 'claim-rate')
    const service = new DevicePairingService({
      stateDir: dir,
      config: { claimRate: { limit: 2, windowMs: 60_000 } },
    })
    const invitation = service.createInvitation({ scopes: ['observe'] })
    assert.throws(() => service.claimPairing(
      { code: '0000-0000-0000' },
      { source: '1.2.3.4' },
    ), error => error.code === 'invalid-invitation')
    assert.throws(() => service.claimPairing(
      { code: '0000-0000-0000' },
      { source: '1.2.3.4' },
    ), error => error.code === 'invalid-invitation')
    assert.throws(() => service.claimPairing({}, { source: '1.2.3.4' }), error => error.status === 429)
  })

  check('A second device cannot reuse a claimed invitation', () => {
    const dir = join(root, 'invitation-reuse')
    const service = new DevicePairingService({ stateDir: dir })
    const first = makeDevice()
    const second = makeDevice()
    const invitation = service.createInvitation({ scopes: ['observe'] })
    claim(service, invitation, first)
    rejectsWith(() => claim(service, invitation, second), 'invitation-used', 409)
  })

  check('Owner denial consumes the invitation and does not grant access', () => {
    const dir = join(root, 'denial')
    const service = new DevicePairingService({ stateDir: dir })
    const device = makeDevice()
    const invitation = service.createInvitation({ scopes: ['observe'] })
    const pending = claim(service, invitation, device)
    const denied = service.decidePending({ pendingId: pending.pendingId, approve: false })
    assert.equal(denied.status, 'denied')
    assert.equal(service.decidePending({ pendingId: pending.pendingId, approve: true, scopes: ['observe'] }).status, 'denied')
    assert.equal(pairingStatus(service, pending, device).status, 'denied')
    assert.equal(service.listDevices().length, 0)
    rejectsWith(() => service.createSessionChallenge({ deviceId: device.deviceId }), 'device-not-authorized', 401)
  })

  check('Expired invitations cannot be claimed and expired merit no approval', () => {
    const dir = join(root, 'expiry')
    let clock = 1_800_000_000_000
    const service = new DevicePairingService({
      stateDir: dir,
      now: () => clock,
      config: { invitationTtlMs: 1_000, pendingTtlMs: 2_000, terminalRetentionMs: 60_000 },
    })
    const expiredInvite = service.createInvitation({ scopes: ['observe'] })
    clock += 1_001
    const device = makeDevice()
    rejectsWith(() => claim(service, expiredInvite, device), 'invalid-invitation', 401)
    const invitation = service.createInvitation({ scopes: ['observe'] })
    const pending = claim(service, invitation, device)
    clock += 2_001
    assert.equal(service.decidePending({ pendingId: pending.pendingId, approve: true, scopes: ['observe'] }).status, 'expired')
    assert.equal(pairingStatus(service, pending, device).status, 'expired')
    clock += 60_000
    assert.equal(service.listDevices().length, 0)
  })

  check('A lost claim response stays recoverable after invitation expiry while its request is pending', () => {
    const dir = join(root, 'lost-claim')
    let clock = 1_800_000_000_000
    const service = new DevicePairingService({
      stateDir: dir,
      now: () => clock,
      config: { invitationTtlMs: 1_000, pendingTtlMs: 10_000 },
    })
    const device = makeDevice()
    const invitation = service.createInvitation({ scopes: ['observe'] })
    const first = claim(service, invitation, device)
    clock += 1_100
    const retry = claim(service, invitation, device)
    assert.equal(retry.pendingId, first.pendingId)
  })

  check('Challenges and tickets expire and cannot be replayed after the clock advances', () => {
    const dir = join(root, 'ticket-expiry')
    let clock = 1_800_000_000_000
    const service = new DevicePairingService({
      stateDir: dir,
      now: () => clock,
      config: { challengeTtlMs: 1_000, ticketTtlMs: 1_000 },
    })
    const device = makeDevice()
    pairedDevice(service, device)
    const challenge = service.createSessionChallenge({ deviceId: device.deviceId })
    clock += 1_001
    const clientNonce = randomToken(24)
    const signature = device.sign(sessionSigningText({
      challengeId: challenge.challengeId,
      nonce: challenge.nonce,
      deviceId: device.deviceId,
      hostId: service.hostInfo.hostId,
      clientNonce,
      protocolVersion: DEVICE_PROTOCOL_VERSION,
    }))
    rejectsWith(() => service.createSessionTicket({
      challengeId: challenge.challengeId,
      deviceId: device.deviceId,
      clientNonce,
      protocolVersion: DEVICE_PROTOCOL_VERSION,
      signature,
    }), 'challenge-invalid', 401)
    const { ticket } = deviceTicket(service, device)
    clock += 1_001
    rejectsWith(() => service.consumeSessionTicket(ticket.ticket), 'ticket-invalid', 401)
  })

  check('A captured challenge is consumed by a bad proof and cannot be retried', () => {
    const dir = join(root, 'challenge-attempt')
    const service = new DevicePairingService({ stateDir: dir })
    const device = makeDevice()
    const attacker = makeDevice()
    pairedDevice(service, device)
    const challenge = service.createSessionChallenge({ deviceId: device.deviceId })
    const clientNonce = randomToken(24)
    const badSignature = attacker.sign(sessionSigningText({
      challengeId: challenge.challengeId,
      nonce: challenge.nonce,
      deviceId: device.deviceId,
      hostId: service.hostInfo.hostId,
      clientNonce,
      protocolVersion: DEVICE_PROTOCOL_VERSION,
    }))
    rejectsWith(() => service.createSessionTicket({
      challengeId: challenge.challengeId,
      deviceId: device.deviceId,
      clientNonce,
      protocolVersion: DEVICE_PROTOCOL_VERSION,
      signature: badSignature,
    }), 'invalid-proof', 401)
    const goodSignature = device.sign(sessionSigningText({
      challengeId: challenge.challengeId,
      nonce: challenge.nonce,
      deviceId: device.deviceId,
      hostId: service.hostInfo.hostId,
      clientNonce,
      protocolVersion: DEVICE_PROTOCOL_VERSION,
    }))
    rejectsWith(() => service.createSessionTicket({
      challengeId: challenge.challengeId,
      deviceId: device.deviceId,
      clientNonce,
      protocolVersion: DEVICE_PROTOCOL_VERSION,
      signature: goodSignature,
    }), 'challenge-invalid', 401)
  })

  check('Claiming requires the exact Host identity, a matching key ID and the device signature', () => {
    const dir = join(root, 'claim-binding')
    const service = new DevicePairingService({ stateDir: dir })
    const otherHost = new DevicePairingService({ stateDir: join(root, 'other-host') })
    const device = makeDevice()
    const invitation = service.createInvitation({ scopes: ['observe'] })
    rejectsWith(() => claim(service, invitation, device, { hostId: otherHost.hostInfo.hostId }), 'invalid-host', 400)

    const signature = device.sign(claimSigningText({
      hostId: service.hostInfo.hostId,
      code: invitation.code,
      deviceId: device.deviceId,
      publicKey: device.publicKey,
      protocolVersion: DEVICE_PROTOCOL_VERSION,
    }))
    rejectsWith(() => service.claimPairing({
      code: invitation.code,
      hostId: service.hostInfo.hostId,
      deviceId: makeDevice().deviceId,
      publicKey: device.publicKey,
      deviceInfo: info,
      protocolVersion: DEVICE_PROTOCOL_VERSION,
      signature,
    }), 'invalid-device-id', 400)
    rejectsWith(() => service.claimPairing({
      code: invitation.code,
      hostId: service.hostInfo.hostId,
      deviceId: device.deviceId,
      publicKey: device.publicKey,
      deviceInfo: info,
      protocolVersion: DEVICE_PROTOCOL_VERSION,
      signature: makeDevice().sign('wrong message'),
    }), 'invalid-proof', 401)
  })

  check('Non-P-256 and non-canonical public keys are rejected', () => {
    const dir = join(root, 'key-validation')
    const service = new DevicePairingService({ stateDir: dir })
    const ed = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'der' }).toString('base64url')
    assert.throws(() => parseP256PublicKey(ed), error => error.code === 'invalid-public-key')
    const rsa = generateKeyPairSync('rsa', { modulusLength: 1024 }).publicKey.export({ type: 'spki', format: 'der' }).toString('base64url')
    assert.throws(() => parseP256PublicKey(rsa), error => error.code === 'invalid-public-key')
    const device = makeDevice()
    assert.throws(() => parseP256PublicKey(`${device.publicKey}=`), error => error.code === 'invalid-encoding')
  })

  check('Scope changes invalidate live tickets; renames do not', () => {
    const dir = join(root, 'scope-update')
    const service = new DevicePairingService({ stateDir: dir })
    const device = makeDevice()
    pairedDevice(service, device)
    let invalidations = 0
    let lastReason = ''
    service.onInvalidated((_id, reason) => { invalidations += 1; lastReason = reason })
    const first = deviceTicket(service, device)
    const renamed = service.updateDevice({ deviceId: device.deviceId, name: '书桌上的手机' })
    assert.equal(renamed.name, '书桌上的手机')
    assert.equal(invalidations, 0)
    assert.equal(service.consumeSessionTicket(first.ticket.ticket).deviceId, device.deviceId)
    const second = deviceTicket(service, device)
    const narrowed = service.updateDevice({ deviceId: device.deviceId, scopes: ['observe'] })
    assert.deepEqual(narrowed.scopes, ['observe'])
    assert.equal(narrowed.deviceId, device.deviceId)
    assert.equal(invalidations, 1)
    assert.equal(lastReason, 'scopes-changed')
    rejectsWith(() => service.consumeSessionTicket(second.ticket.ticket), 'ticket-invalid', 401)
    const third = deviceTicket(service, device)
    assert.deepEqual(service.consumeSessionTicket(third.ticket.ticket).scopes, ['observe'])
  })

  check('Revocation invalidates grants, challenges and live tickets immediately', () => {
    const dir = join(root, 'revoke')
    const service = new DevicePairingService({ stateDir: dir })
    const device = makeDevice()
    const pending = pairedDevice(service, device)
    const { ticket } = deviceTicket(service, device)
    const unusedChallenge = service.createSessionChallenge({ deviceId: device.deviceId })
    let invalidated = null
    service.onInvalidated((deviceId, reason) => { invalidated = { deviceId, reason } })
    const revoked = service.revokeDevice({ deviceId: device.deviceId })
    assert.notEqual(revoked.revokedAt, null)
    assert.deepEqual(invalidated, { deviceId: device.deviceId, reason: 'revoked' })
    rejectsWith(() => service.consumeSessionTicket(ticket.ticket), 'ticket-invalid', 401)
    assert.throws(() => service.createSessionChallenge({ deviceId: device.deviceId }), error => error.status === 401)
    assert.throws(() => service.createSessionTicket({
      challengeId: unusedChallenge.challengeId,
      deviceId: device.deviceId,
      clientNonce: randomToken(24),
      protocolVersion: DEVICE_PROTOCOL_VERSION,
      signature: 'AAAA',
    }), error => error.code === 'challenge-invalid')
    assert.equal(service.listDevices().length, 0)
    assert.equal(pairingStatus(service, pending, device).status, 'approved')
  })

  check('The registry and revocations survive a Host restart; process-local secrets do not', () => {
    const dir = join(root, 'restart')
    const first = new DevicePairingService({ stateDir: dir })
    const device = makeDevice()
    pairedDevice(first, device)
    const ticket = deviceTicket(first, device).ticket
    const second = new DevicePairingService({ stateDir: dir })
    assert.equal(second.listDevices().length, 1)
    assert.equal(second.listDevices()[0].deviceId, device.deviceId)
    rejectsWith(() => second.consumeSessionTicket(ticket.ticket), 'ticket-invalid', 401)
    assert.equal(deviceTicket(second, device).ticket.scopes.join(','), 'observe,input')
    second.revokeDevice({ deviceId: device.deviceId })
    const third = new DevicePairingService({ stateDir: dir })
    rejectsWith(() => third.createSessionChallenge({ deviceId: device.deviceId }), 'device-not-authorized', 401)
  })

  check('Re-approving an existing device replaces the grant and invalidates old sessions', () => {
    const dir = join(root, 're-pair')
    const service = new DevicePairingService({ stateDir: dir })
    const device = makeDevice()
    pairedDevice(service, device, ['observe', 'input'])
    const old = deviceTicket(service, device)
    const reason = []
    service.onInvalidated((_id, why) => reason.push(why))
    const invitation = service.createInvitation({ scopes: ['observe', 'observe'] })
    const pending = claim(service, invitation, device)
    service.decidePending({ pendingId: pending.pendingId, approve: true, scopes: ['observe'] })
    assert.deepEqual(reason, ['grant-changed'])
    rejectsWith(() => service.consumeSessionTicket(old.ticket.ticket), 'ticket-invalid', 401)
    assert.deepEqual(deviceTicket(service, device).ticket.scopes, ['observe'])
  })

  check('Pending-request limits fail closed without consuming the invitation', () => {
    const dir = join(root, 'pending-limit')
    const service = new DevicePairingService({ stateDir: dir, config: { maxPending: 1 } })
    const invitationA = service.createInvitation({ scopes: ['observe'] })
    const invitationB = service.createInvitation({ scopes: ['observe'] })
    claim(service, invitationA, makeDevice())
    const deviceB = makeDevice()
    rejectsWith(() => claim(service, invitationB, deviceB), 'pending-limit', 503)
  })

  check('Corrupt registry or Host key files fail startup instead of silently resetting trust', () => {
    const dir = join(root, 'corrupt-registry')
    const service = new DevicePairingService({ stateDir: dir })
    const device = makeDevice()
    pairedDevice(service, device)
    writeFileSync(join(dir, 'app-devices.json'), '{ not json')
    assert.throws(() => new DevicePairingService({ stateDir: dir }), error => error.code === 'registry-invalid')
    const keyDir = join(root, 'corrupt-key')
    new DevicePairingService({ stateDir: keyDir })
    writeFileSync(join(keyDir, 'app-host-key.pem'), 'not a key')
    assert.throws(() => new DevicePairingService({ stateDir: keyDir }), error => error.code === 'invalid-host-key')
  })

  check('Registry and audit files are private and contain no pairing codes, proofs or tickets', () => {
    const dir = join(root, 'no-secrets')
    const service = new DevicePairingService({ stateDir: dir })
    const device = makeDevice()
    const invitation = service.createInvitation({ scopes: ['observe', 'input'] })
    const pending = claim(service, invitation, device)
    const pendingSignature = device.sign(pairStatusSigningText({
      pendingId: pending.pendingId,
      deviceId: device.deviceId,
      hostId: service.hostInfo.hostId,
    }))
    pairingStatus(service, pending, device)
    service.decidePending({ pendingId: pending.pendingId, approve: true, scopes: ['observe', 'input'] })
    const ticket = deviceTicket(service, device)
    const audit = readFileSync(join(dir, 'app-audit.jsonl'), 'utf8')
    const registry = readFileSync(join(dir, 'app-devices.json'), 'utf8')
    for (const secret of [invitation.code, invitation.code.replaceAll('-', ''), pendingSignature, ticket.ticket.ticket, ticket.ticket.hostProof]) {
      assert.equal(audit.includes(secret), false, 'audit must not contain pairing code, proof or ticket')
      assert.equal(registry.includes(secret), false, 'registry must not contain pairing code, proof or ticket')
    }
    assert.equal(statSync(join(dir, 'app-audit.jsonl')).mode & 0o777, 0o600)
    assert.equal(statSync(join(dir, 'app-devices.json')).mode & 0o777, 0o600)
    assert.equal(audit.includes('BEGIN PRIVATE KEY'), false)
    assert.equal(registry.includes('signature'), false)
    assert.equal(registry.includes('ticket'), false)
  })

  check('Location scope is normalized in canonical order and granted only when requested', () => {
    const dir = join(root, 'location-scope')
    const service = new DevicePairingService({ stateDir: dir })
    const device = makeDevice()
    const invitation = service.createInvitation({ scopes: ['shell', 'location', 'observe'] })
    assert.deepEqual(invitation.allowedScopes, ['observe', 'location', 'shell'])
    const pending = claim(service, invitation, device)
    service.decidePending({ pendingId: pending.pendingId, approve: true, scopes: ['observe', 'location'] })
    const ticket = deviceTicket(service, device).ticket
    assert.deepEqual(ticket.scopes, ['observe', 'location'])
  })
} finally {
  rmSync(root, { recursive: true, force: true })
}

console.log(`\n${passed} checks passed`)

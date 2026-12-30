/**
 * Cryptographic and canonical-encoding primitives for paired Android helpers.
 *
 * The device proves possession of an ECDSA P-256 key held in Android Keystore.
 * The Host keeps a separate P-256 identity key in its state directory. Every
 * signature covers a domain-separated, newline-joined list of constrained
 * fields; the same strings are implemented by the Android client. Public keys
 * and signatures use unpadded base64url; public keys are X.509 SubjectPublicKeyInfo.
 *
 * This module contains no transport or storage policy.
 * @module dsh-android-control/device-auth
 */

import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign,
  verify,
} from 'node:crypto'

/** Wire protocol version for pairing, session authentication and the channel. */
export const DEVICE_PROTOCOL_VERSION = 1

/** Capability names understood by the paired-device channel. */
export const DEVICE_SCOPES = Object.freeze(['observe', 'input', 'files', 'location', 'clipboard', 'notify', 'notifications', 'shell'])

/** Crockford base32: no I, L, O or U, so a typed code has one obvious reading. */
const PAIR_CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
const PAIR_CODE_LENGTH = 12
const PAIR_CODE_LOOKUP_MESSAGE = 'dsh-android-pair-code-lookup/v1'
const BASE64URL = /^[A-Za-z0-9_-]+$/
const MAX_KEY_BYTES = 256
const MAX_SIGNATURE_BYTES = 256
const P256_CURVES = new Set(['prime256v1', 'secp256r1', 'P-256'])

/** Error with a stable machine code and HTTP status. */
export class DeviceAuthError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {number} [status]
   */
  constructor(code, message, status = 400) {
    super(message)
    this.name = 'DeviceAuthError'
    this.code = code
    this.status = status
  }
}

/** @param {Buffer|Uint8Array|string} value */
export function sha256(value) {
  return createHash('sha256').update(value).digest()
}

/** @param {Buffer|Uint8Array|string} value */
export function sha256Base64Url(value) {
  return sha256(value).toString('base64url')
}

/**
 * Strictly decode canonical unpadded base64url. Node's decoder otherwise
 * accepts padding and ignores some invalid trailing characters.
 * @param {unknown} value
 * @param {string} label
 * @param {number} [maxBytes]
 * @returns {Buffer}
 */
export function decodeBase64Url(value, label, maxBytes = Infinity) {
  if (typeof value !== 'string' || value.length === 0 || value.length > maxBytes * 2 || !BASE64URL.test(value)) {
    throw new DeviceAuthError('invalid-encoding', `${label} is not valid base64url`, 400)
  }
  const bytes = Buffer.from(value, 'base64url')
  if (bytes.length > maxBytes || bytes.toString('base64url') !== value) {
    throw new DeviceAuthError('invalid-encoding', `${label} is not canonical base64url`, 400)
  }
  return bytes
}

/**
 * Parse and constrain a P-256 device/host public key from SPKI DER.
 * @param {unknown} value base64url SPKI
 * @returns {{ key: import('node:crypto').KeyObject, spki: string }}
 */
export function parseP256PublicKey(value) {
  const der = decodeBase64Url(value, 'public key', MAX_KEY_BYTES)
  let key
  try {
    key = createPublicKey({ key: der, format: 'der', type: 'spki' })
  } catch {
    throw new DeviceAuthError('invalid-public-key', 'public key is not valid SPKI', 400)
  }
  if (key.asymmetricKeyType !== 'ec' || !P256_CURVES.has(String(key.asymmetricKeyDetails?.namedCurve ?? ''))) {
    throw new DeviceAuthError('invalid-public-key', 'public key must be an EC P-256 key', 400)
  }
  const spki = key.export({ type: 'spki', format: 'der' }).toString('base64url')
  return { key, spki }
}

/** @param {string} spki */
export function deviceIdFor(spki) {
  return sha256Base64Url(Buffer.concat([Buffer.from('dsh-android-device-id/v1\0'), Buffer.from(spki, 'utf8')]))
}

/** @param {string} spki */
export function hostIdFor(spki) {
  return sha256Base64Url(Buffer.concat([Buffer.from('dsh-android-host-id/v1\0'), Buffer.from(spki, 'utf8')]))
}

/**
 * Human-comparable SHA-256 fingerprint of a public key.
 * @param {string} spki
 * @returns {string} colon-separated lowercase hex
 */
export function keyFingerprint(spki) {
  const { spki: canonical } = parseP256PublicKey(spki)
  const hex = sha256(Buffer.from(canonical, 'base64url')).toString('hex')
  return hex.match(/.{2}/g).join(':').toUpperCase()
}

/** Create a fresh Host identity key pair. */
export function generateHostIdentity() {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' })
  const spki = publicKey.export({ type: 'spki', format: 'der' }).toString('base64url')
  return { privatePem, publicKey: spki, hostId: hostIdFor(spki), fingerprint: keyFingerprint(spki) }
}

/**
 * Load a persisted Host identity PEM and validate that it is an EC P-256 key.
 * @param {string} privatePem
 */
export function loadHostIdentity(privatePem) {
  let privateKey
  try {
    privateKey = createPrivateKey(privatePem)
  } catch {
    throw new DeviceAuthError('invalid-host-key', 'Host identity key is not valid PEM', 500)
  }
  if (privateKey.asymmetricKeyType !== 'ec'
    || !P256_CURVES.has(String(privateKey.asymmetricKeyDetails?.namedCurve ?? ''))) {
    throw new DeviceAuthError('invalid-host-key', 'Host identity key must be an EC P-256 key', 500)
  }
  const spki = createPublicKey(privateKey).export({ type: 'spki', format: 'der' }).toString('base64url')
  return { privateKey, publicKey: spki, hostId: hostIdFor(spki), fingerprint: keyFingerprint(spki) }
}

/**
 * Sign UTF-8 text and return unpadded base64url DER.
 * @param {import('node:crypto').KeyObject} privateKey
 * @param {string} text
 */
export function signText(privateKey, text) {
  return sign('sha256', Buffer.from(text, 'utf8'), privateKey).toString('base64url')
}

/**
 * Verify a base64url ECDSA-SHA256 signature over UTF-8 text.
 * Invalid arguments return false; callers decide whether that is an auth error.
 * @param {string} spki
 * @param {string} text
 * @param {unknown} signature
 */
export function verifyText(spki, text, signature) {
  try {
    const { key } = parseP256PublicKey(spki)
    const der = decodeBase64Url(signature, 'signature', MAX_SIGNATURE_BYTES)
    return verify('sha256', Buffer.from(text, 'utf8'), key, der)
  } catch {
    return false
  }
}

/** Create a 12-character one-time pairing code. */
export function createPairingCode() {
  const bytes = randomBytes(PAIR_CODE_LENGTH)
  let code = ''
  for (let index = 0; index < PAIR_CODE_LENGTH; index += 1) code += PAIR_CODE_ALPHABET[bytes[index] & 31]
  return code
}

/** Format a pairing code for display as `XXXX-XXXX-XXXX`. */
export function formatPairingCode(code) {
  const normalized = normalizePairingCode(code)
  return `${normalized.slice(0, 4)}-${normalized.slice(4, 8)}-${normalized.slice(8, 12)}`
}

/**
 * Normalize human input without weakening the code entropy. O/I/L map to
 * 0/1, matching Crockford's convention; hyphens and whitespace are layout.
 * @param {unknown} code
 */
export function normalizePairingCode(code) {
  if (typeof code !== 'string') {
    throw new DeviceAuthError('invalid-pair-code', 'pairing code is required', 400)
  }
  const compact = code.toUpperCase().replace(/[\s-]+/g, '').replace(/O/g, '0').replace(/[IL]/g, '1')
  if (compact.length !== PAIR_CODE_LENGTH || [...compact].some(char => !PAIR_CODE_ALPHABET.includes(char))) {
    throw new DeviceAuthError('invalid-pair-code', 'pairing code is invalid', 400)
  }
  return compact
}

/** Compare a submitted pairing code with its stored lookup digest. */
export function pairingCodeMatches(code, expectedDigest) {
  const digest = pairingCodeLookupDigest(code)
  if (!Buffer.isBuffer(expectedDigest) || expectedDigest.length !== digest.length) return false
  let difference = 0
  for (let index = 0; index < digest.length; index += 1) difference |= digest[index] ^ expectedDigest[index]
  return difference === 0
}

/**
 * Index digest for a pairing code. The code carries 60 random bits; this
 * digest lets the Host find its invitation without asking the phone to type a
 * separate internal invitation id. Online guesses remain rate-limited and a
 * correct guess still needs the owner's approval.
 * @param {string} code
 */
export function pairingCodeLookupDigest(code) {
  return sha256(`${PAIR_CODE_LOOKUP_MESSAGE}\0${normalizePairingCode(code)}`)
}

/**
 * Validate and canonicalize scope names. The returned order is stable so
 * session grants compare independent of input ordering.
 * @param {unknown} scopes
 * @param {{ allowEmpty?: boolean }} [options]
 * @returns {string[]}
 */
export function normalizeScopes(scopes, options = {}) {
  if (!Array.isArray(scopes)) {
    throw new DeviceAuthError('invalid-scopes', 'scopes must be an array', 400)
  }
  const requested = new Set()
  for (const scope of scopes) {
    if (typeof scope !== 'string' || !DEVICE_SCOPES.includes(scope)) {
      throw new DeviceAuthError('invalid-scopes', 'unknown device scope', 400)
    }
    requested.add(scope)
  }
  const normalized = DEVICE_SCOPES.filter(scope => requested.has(scope))
  if (normalized.length === 0 && options.allowEmpty !== true) {
    throw new DeviceAuthError('invalid-scopes', 'at least one device scope is required', 400)
  }
  return normalized
}

/**
 * Intersect two scope lists, preserving canonical order.
 * @param {unknown} left
 * @param {unknown} right
 */
export function intersectScopes(left, right) {
  const a = normalizeScopes(left, { allowEmpty: true })
  const b = new Set(normalizeScopes(right, { allowEmpty: true }))
  return a.filter(scope => b.has(scope))
}

/**
 * Build the exact text a device signs when claiming an invitation.
 * @param {{ hostId: string, code: string, deviceId: string, publicKey: string, protocolVersion: number }} input
 */
export function claimSigningText(input) {
  return [
    'dsh-android-device-claim/v1',
    input.hostId,
    normalizePairingCode(input.code),
    input.deviceId,
    input.publicKey,
    String(input.protocolVersion),
  ].join('\n')
}

/**
 * Build the text a device signs to read its pending pairing status. The
 * request is read-only, so a captured signature cannot change Host state.
 * @param {{ pendingId: string, deviceId: string, hostId: string }} input
 */
export function pairStatusSigningText(input) {
  return [
    'dsh-android-device-pair-status/v1',
    input.pendingId,
    input.deviceId,
    input.hostId,
  ].join('\n')
}

/**
 * Build the text a device signs to exchange a Host challenge for a ticket.
 * @param {{ challengeId: string, nonce: string, deviceId: string, hostId: string, clientNonce: string, protocolVersion: number }} input
 */
export function sessionSigningText(input) {
  return [
    'dsh-android-device-session/v1',
    input.challengeId,
    input.nonce,
    input.deviceId,
    input.hostId,
    input.clientNonce,
    String(input.protocolVersion),
  ].join('\n')
}

/**
 * Build the Host's proof that it accepted this device's fresh session. The
 * device verifies it with the Host key learned during pairing, giving key
 * continuity independent of TLS certificate rotation.
 * @param {{ hostId: string, deviceId: string, sessionId: string, clientNonce: string, protocolVersion: number }} input
 */
export function sessionAcceptSigningText(input) {
  return [
    'dsh-android-device-accept/v1',
    input.hostId,
    input.deviceId,
    input.sessionId,
    input.clientNonce,
    String(input.protocolVersion),
  ].join('\n')
}

/** Cryptographically random unpadded base64url token. */
export function randomToken(bytes = 32) {
  return randomBytes(bytes).toString('base64url')
}

/**
 * Dedicated HTTPS listener for the paired App device plane.
 *
 * DSH's own web server stays the owner-facing surface. This listener is an
 * optional, separate TLS endpoint that exposes only the six anonymous device
 * routes, so a DSH host without a public domain can still accept native App
 * connections. TLS is mandatory; the certificate is validated at load time and
 * pinned by the App (leaf SPKI SHA-256), never by ignoring trust errors.
 * @module dsh-android-control/device-listener
 */

import { createHash, createPrivateKey, X509Certificate } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { createServer as createHttpsServer } from 'node:https'
import { isIP } from 'node:net'
import { networkInterfaces } from 'node:os'
import { isAbsolute } from 'node:path'
import { createSecureContext } from 'node:tls'

/** Maximum number of configured listener entries accepted from plugin config. */
export const MAX_LISTENERS = 16

const MAX_CERT_BYTES = 256 * 1024
const MAX_KEY_BYTES = 64 * 1024
const MIN_TLS_VERSION = 'TLSv1.2'
const TLS_HANDSHAKE_TIMEOUT_MS = 10_000
const HEADERS_TIMEOUT_MS = 15_000
const REQUEST_TIMEOUT_MS = 20_000
const KEEP_ALIVE_TIMEOUT_MS = 5_000
const MAX_HEADER_BYTES = 16 * 1024
const MAX_HEADERS_COUNT = 64
const DEFAULT_GLOBAL_MAX_CONNECTIONS = 256
const DEFAULT_PER_IP_MAX_CONNECTIONS = 32
const DEFAULT_REQUEST_RATE = Object.freeze({ limit: 240, windowMs: 60_000 })
const DEFAULT_RETRY_BASE_MS = 5_000
const DEFAULT_RETRY_MAX_MS = 60_000
const RETRYABLE_BIND_CODES = new Set(['EADDRNOTAVAIL', 'ENODEV', 'ENETDOWN'])

/** @typedef {{ code: string, message: string, index?: number, address?: string, port?: number }} ListenerIssue */

/** @param {unknown} field */
function unwrapVolatile(field) {
  let value = field
  if (value !== null && typeof value === 'object' && typeof value.get === 'function') {
    try {
      value = value.get()
    } catch {
      value = undefined
    }
  }
  return value
}

/**
 * Read the listener settings from the live (possibly volatile) plugin config.
 * Missing fields mean "disabled" so older configs and fresh installs stay off.
 * @param {Record<string, unknown> | undefined} config
 * @returns {{ enabled: boolean, listeners: Array<{ address: string, port: unknown }>, tlsCertPath: string, tlsKeyPath: string }}
 */
export function readListenerSettings(config) {
  const rawListeners = unwrapVolatile(config?.listeners)
  const listeners = Array.isArray(rawListeners)
    ? rawListeners.map((item) => {
      const entry = item !== null && typeof item === 'object' ? item : {}
      const address = unwrapVolatile(entry.address)
      const port = unwrapVolatile(entry.port)
      return {
        address: typeof address === 'string' ? address : '',
        port,
      }
    })
    : []
  const certPath = unwrapVolatile(config?.tlsCertPath)
  const keyPath = unwrapVolatile(config?.tlsKeyPath)
  return {
    enabled: unwrapVolatile(config?.listenerEnabled) === true,
    listeners,
    tlsCertPath: typeof certPath === 'string' ? certPath.trim() : '',
    tlsKeyPath: typeof keyPath === 'string' ? keyPath.trim() : '',
  }
}

/**
 * Parse and canonicalize an IP literal. Returns null for hostnames, zone IDs,
 * CIDR suffixes and anything else that is not an address.
 * @param {unknown} raw
 * @returns {{ address: string, family: 4 | 6, unspecified?: boolean, mapped?: boolean, linkLocal?: boolean } | null}
 */
export function parseIpLiteral(raw) {
  if (typeof raw !== 'string') return null
  let value = raw.trim()
  if (value.startsWith('[') && value.endsWith(']')) value = value.slice(1, -1)
  if (value === '' || value.includes('%') || value.includes('/') || /\s/.test(value)) return null
  const family = isIP(value)
  if (family === 4) {
    return { address: value, family: 4, ...(value === '0.0.0.0' ? { unspecified: true } : {}) }
  }
  if (family !== 6) return null
  let canonical
  try {
    canonical = new URL(`http://[${value}]/`).hostname
    if (!canonical.startsWith('[') || !canonical.endsWith(']')) return null
    canonical = canonical.slice(1, -1)
  } catch {
    return null
  }
  if (canonical === '::' || canonical === '::0') {
    return { address: '::', family: 6, unspecified: true }
  }
  if (canonical.startsWith('::ffff:')) {
    return { address: canonical, family: 6, mapped: true }
  }
  const first = Number.parseInt(canonical.split(':')[0] || '0', 16)
  if ((first & 0xffc0) === 0xfe80) {
    return { address: canonical, family: 6, linkLocal: true }
  }
  return { address: canonical, family: 6 }
}

/** @param {string} address @param {number} port */
export function formatListenerUrl(address, port) {
  const host = isIP(address) === 6 ? `[${address}]` : address
  return `https://${host}:${port}`
}

/** @param {unknown} value */
function normalizePort(value) {
  if (typeof value === 'number') return value
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) return Number(value.trim())
  return Number.NaN
}

/**
 * Validate raw listener settings. Invalid entries are reported and skipped;
 * valid entries remain usable.
 * @param {{ enabled?: unknown, listeners?: unknown, tlsCertPath?: unknown, tlsKeyPath?: unknown }} raw
 * @returns {{ enabled: boolean, listeners: Array<{ index: number, address: string, family: 4 | 6, port: number, url: string }>, certPath: string, keyPath: string, errors: ListenerIssue[] }}
 */
export function normalizeListenerSettings(raw) {
  const errors = []
  const enabled = raw?.enabled === true
  const certPath = typeof raw?.tlsCertPath === 'string' ? raw.tlsCertPath.trim() : ''
  const keyPath = typeof raw?.tlsKeyPath === 'string' ? raw.tlsKeyPath.trim() : ''
  const rawListeners = Array.isArray(raw?.listeners) ? raw.listeners : []
  if (rawListeners.length > MAX_LISTENERS) {
    errors.push({
      code: 'too-many-listeners',
      message: `at most ${MAX_LISTENERS} listener entries are allowed`,
    })
  }
  const seen = new Set()
  const listeners = []
  const count = Math.min(rawListeners.length, MAX_LISTENERS)
  for (let index = 0; index < count; index += 1) {
    const item = rawListeners[index] !== null && typeof rawListeners[index] === 'object' ? rawListeners[index] : {}
    const rawAddress = typeof item.address === 'string' ? item.address.trim() : ''
    const port = normalizePort(item.port)
    if (rawAddress === '') {
      errors.push({ code: 'address-required', index, message: `listener ${index + 1}: address is required` })
      continue
    }
    const ip = parseIpLiteral(rawAddress)
    if (ip === null) {
      errors.push({
        code: 'invalid-address',
        index,
        message: `listener ${index + 1}: address must be a literal IPv4 or IPv6 address`,
      })
      continue
    }
    if (ip.unspecified) {
      errors.push({
        code: 'unspecified-address',
        index,
        message: `listener ${index + 1}: wildcard addresses (0.0.0.0 / ::) are not allowed; list explicit interface addresses`,
      })
      continue
    }
    if (ip.mapped) {
      errors.push({
        code: 'unsupported-address',
        index,
        message: `listener ${index + 1}: IPv4-mapped IPv6 addresses are not supported; use the IPv4 literal`,
      })
      continue
    }
    if (ip.linkLocal) {
      errors.push({
        code: 'unsupported-address',
        index,
        message: `listener ${index + 1}: link-local IPv6 addresses are not supported`,
      })
      continue
    }
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      errors.push({
        code: 'invalid-port',
        index,
        message: `listener ${index + 1}: port must be an integer between 1 and 65535`,
      })
      continue
    }
    const dedupeKey = `${ip.address}|${port}`
    if (seen.has(dedupeKey)) {
      errors.push({
        code: 'duplicate-listener',
        index,
        message: `listener ${index + 1}: duplicate ${ip.address}:${port}`,
      })
      continue
    }
    seen.add(dedupeKey)
    listeners.push({
      index,
      address: ip.address,
      family: ip.family,
      port,
      url: formatListenerUrl(ip.address, port),
    })
  }
  if (enabled && rawListeners.length === 0) {
    errors.push({
      code: 'no-listeners',
      message: 'at least one listener address is required when the device listener is enabled',
    })
  }
  return { enabled, listeners, certPath, keyPath, errors }
}

/** Error with a stable machine-readable code for config/status reporting. */
export class ListenerError extends Error {
  /** @param {string} code @param {string} message */
  constructor(code, message) {
    super(message)
    this.name = 'ListenerError'
    this.code = code
  }
}

/** @param {string} value */
function normalizeFingerprint(value) {
  return String(value ?? '').replace(/[^0-9a-fA-F]/g, '').toLowerCase()
}

/**
 * @param {string} filePath
 * @param {string} label
 * @param {string} codePrefix
 * @param {number} maxBytes
 * @param {boolean} checkPermissions
 */
async function readTlsFile(filePath, label, codePrefix, maxBytes, checkPermissions) {
  let info
  try {
    info = await stat(filePath)
  } catch (error) {
    throw new ListenerError(`${codePrefix}-unreadable`, `cannot read TLS ${label} file: ${String(error?.code ?? error?.message ?? error)}`)
  }
  if (!info.isFile()) {
    throw new ListenerError(`${codePrefix}-unreadable`, `TLS ${label} path is not a regular file`)
  }
  if (info.size <= 0 || info.size > maxBytes) {
    throw new ListenerError(`${codePrefix}-unreadable`, `TLS ${label} file is empty or exceeds ${maxBytes} bytes`)
  }
  if (checkPermissions && process.platform !== 'win32' && (info.mode & 0o077) !== 0) {
    throw new ListenerError(
      `${codePrefix}-permissions`,
      `TLS ${label} file is readable beyond its owner (mode ${(info.mode & 0o777).toString(8)}); run chmod 600 on it`,
    )
  }
  let text
  try {
    text = await readFile(filePath, 'utf8')
  } catch (error) {
    throw new ListenerError(`${codePrefix}-unreadable`, `cannot read TLS ${label} file: ${String(error?.code ?? error?.message ?? error)}`)
  }
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    throw new ListenerError(`${codePrefix}-unreadable`, `TLS ${label} file exceeds ${maxBytes} bytes`)
  }
  return text
}

/**
 * Read and validate a PEM certificate chain + private key pair.
 * @param {{ certPath: string, keyPath: string }} input
 */
export async function loadTlsMaterial({ certPath, keyPath }) {
  if (typeof certPath !== 'string' || certPath.trim() === '') {
    throw new ListenerError('certificate-path-missing', 'TLS certificate path is required')
  }
  if (typeof keyPath !== 'string' || keyPath.trim() === '') {
    throw new ListenerError('key-path-missing', 'TLS private key path is required')
  }
  if (!isAbsolute(certPath)) {
    throw new ListenerError('certificate-path-relative', 'TLS certificate path must be absolute')
  }
  if (!isAbsolute(keyPath)) {
    throw new ListenerError('key-path-relative', 'TLS private key path must be absolute')
  }
  const certText = await readTlsFile(certPath, 'certificate', 'certificate', MAX_CERT_BYTES, false)
  const keyText = await readTlsFile(keyPath, 'private key', 'key', MAX_KEY_BYTES, true)

  const certBlocks = certText.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g)
  if (certBlocks === null || certBlocks.length === 0) {
    throw new ListenerError('certificate-invalid', 'TLS certificate file contains no PEM certificate')
  }
  let leaf
  try {
    leaf = new X509Certificate(certBlocks[0])
  } catch (error) {
    throw new ListenerError('certificate-invalid', `TLS certificate is not valid X.509: ${String(error?.message ?? error)}`)
  }
  if (!/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.test(keyText)) {
    throw new ListenerError('key-invalid', 'TLS private key file contains no PEM private key')
  }
  if (/ENCRYPTED/.test(keyText)) {
    throw new ListenerError('key-encrypted', 'encrypted TLS private keys are not supported; use an unencrypted PKCS#8 or PKCS#1 PEM key')
  }
  let privateKey
  try {
    privateKey = createPrivateKey(keyText)
  } catch (error) {
    const message = String(error?.message ?? error)
    if (/encrypt|passphrase/i.test(message)) {
      throw new ListenerError('key-encrypted', 'encrypted TLS private keys are not supported; use an unencrypted PKCS#8 or PKCS#1 PEM key')
    }
    throw new ListenerError('key-invalid', `TLS private key could not be parsed: ${message}`)
  }
  let matches = false
  try {
    matches = leaf.checkPrivateKey(privateKey)
  } catch {
    matches = false
  }
  if (!matches) {
    throw new ListenerError('certificate-key-mismatch', 'TLS private key does not match the certificate public key')
  }

  const publicKey = leaf.publicKey
  const keyType = publicKey.asymmetricKeyType
  const keyDetails = publicKey.asymmetricKeyDetails ?? {}
  let keySize
  if (keyType === 'rsa' || keyType === 'rsa-pss') {
    keySize = keyDetails.modulusLength ?? 0
    if (keySize < 2048) {
      throw new ListenerError('key-too-weak', 'RSA keys shorter than 2048 bits are not supported')
    }
  } else if (keyType === 'ec') {
    keySize = keyDetails.namedCurve
    if (!['prime256v1', 'secp384r1', 'secp521r1'].includes(keySize)) {
      throw new ListenerError('key-too-weak', 'EC keys must use P-256, P-384 or P-521')
    }
  } else if (keyType === 'ed25519' || keyType === 'ed448') {
    keySize = keyType
  } else {
    throw new ListenerError('key-unsupported', `unsupported TLS key type: ${String(keyType ?? 'unknown')}`)
  }

  const validFrom = new Date(leaf.validFrom)
  const validTo = new Date(leaf.validTo)
  const now = Date.now()
  if (Number.isNaN(validFrom.getTime()) || Number.isNaN(validTo.getTime())) {
    throw new ListenerError('certificate-invalid', 'TLS certificate validity dates are invalid')
  }
  if (now < validFrom.getTime()) {
    throw new ListenerError('certificate-not-yet-valid', `TLS certificate is not valid before ${validFrom.toISOString()}`)
  }
  if (now > validTo.getTime()) {
    throw new ListenerError('certificate-expired', `TLS certificate expired at ${validTo.toISOString()}`)
  }

  const san = leaf.subjectAltName ?? ''
  if (san === '') {
    throw new ListenerError('certificate-no-san', 'TLS certificate must contain a subjectAltName extension')
  }
  const dnsNames = []
  const ips = []
  for (const match of san.matchAll(/(?:^|,\s*)(DNS|IP Address):([^,]+)/g)) {
    const kind = match[1]
    const value = match[2].trim()
    if (value === '') continue
    if (kind === 'DNS') {
      if (value.includes('*')) {
        throw new ListenerError('certificate-wildcard-san', 'wildcard DNS SANs are not supported; use exact addresses or names')
      }
      dnsNames.push(value)
    } else {
      ips.push(value)
    }
  }
  if (dnsNames.length === 0 && ips.length === 0) {
    throw new ListenerError('certificate-no-san', 'TLS certificate has no DNS or IP subjectAltName entries')
  }

  const certPem = `${certBlocks.join('\n')}\n`
  try {
    createSecureContext({ cert: certPem, key: keyText, minVersion: MIN_TLS_VERSION })
  } catch (error) {
    throw new ListenerError('certificate-key-invalid', `TLS certificate and key are not usable together: ${String(error?.message ?? error)}`)
  }

  const sha256 = normalizeFingerprint(leaf.fingerprint256 ?? createHash('sha256').update(leaf.raw).digest('hex'))
  const spkiSha256 = createHash('sha256')
    .update(publicKey.export({ type: 'spki', format: 'der' }))
    .digest('hex')

  return {
    cert: certPem,
    key: keyText,
    x509: leaf,
    validToMs: validTo.getTime(),
    dnsNames: new Set(dnsNames.map(name => name.toLowerCase())),
    info: {
      subject: leaf.subject,
      issuer: leaf.issuer,
      dnsNames,
      ips,
      validFrom: validFrom.toISOString(),
      validTo: validTo.toISOString(),
      sha256,
      spkiSha256,
      keyType: String(keyType ?? ''),
      keySize,
    },
  }
}

/** @param {Awaited<ReturnType<typeof loadTlsMaterial>>} material */
function certificateStatus(material) {
  return {
    subject: material.info.subject,
    issuer: material.info.issuer,
    dnsNames: [...material.info.dnsNames],
    ips: [...material.info.ips],
    validFrom: material.info.validFrom,
    validTo: material.info.validTo,
    daysRemaining: Math.floor((material.validToMs - Date.now()) / 86_400_000),
    sha256: material.info.sha256,
    spkiSha256: material.info.spkiSha256,
    keyType: material.info.keyType,
    keySize: material.info.keySize,
  }
}

/** @returns {Array<{ name: string, address: string, family: 'IPv4' | 'IPv6' }>} */
export function listLocalAddresses() {
  const result = []
  const seen = new Set()
  let interfaces
  try {
    interfaces = networkInterfaces()
  } catch {
    return result
  }
  for (const [name, entries] of Object.entries(interfaces)) {
    for (const entry of entries ?? []) {
      if (entry.internal) continue
      const familyRaw = entry.family
      const family = familyRaw === 'IPv4' || familyRaw === 4 ? 4 : familyRaw === 'IPv6' || familyRaw === 6 ? 6 : 0
      if (family === 0) continue
      const parsed = parseIpLiteral(entry.address)
      if (parsed === null || parsed.unspecified || parsed.mapped || parsed.linkLocal) continue
      if (seen.has(parsed.address)) continue
      seen.add(parsed.address)
      result.push({ name, address: parsed.address, family: parsed.family === 6 ? 'IPv6' : 'IPv4' })
    }
  }
  result.sort((left, right) => {
    if (left.family !== right.family) return left.family === 'IPv4' ? -1 : 1
    return left.address.localeCompare(right.address)
  })
  return result
}

/** @param {string} address @param {number} port */
function recordKey(address, port) {
  return `${address}|${port}`
}

/** @param {unknown} source */
function sourceKey(source) {
  return typeof source === 'string' && source.length > 0 ? source.slice(0, 160) : 'unknown'
}

class SourceRateLimiter {
  /** @param {{ limit: number, windowMs: number }} rule */
  constructor(rule) {
    this.limit = rule.limit
    this.windowMs = rule.windowMs
    this.buckets = new Map()
  }

  /** @param {unknown} source */
  allow(source) {
    const now = Date.now()
    const key = sourceKey(source)
    const entry = this.buckets.get(key)
    if (entry === undefined || entry.start + this.windowMs <= now) {
      if (this.buckets.size > 2048) {
        for (const [bucketKey, bucket] of this.buckets) {
          if (bucket.start + this.windowMs <= now) this.buckets.delete(bucketKey)
        }
        if (this.buckets.size > 4096) this.buckets.clear()
      }
      this.buckets.set(key, { start: now, count: 1 })
      return true
    }
    if (entry.count >= this.limit) return false
    entry.count += 1
    return true
  }
}

/** @param {import('node:http').ServerResponse} res @param {number} status @param {string} message */
function sendPlain(res, status, message) {
  if (res.headersSent || res.writableEnded) return
  res.statusCode = status
  res.setHeader('content-type', 'text/plain; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.setHeader('x-content-type-options', 'nosniff')
  res.setHeader('referrer-policy', 'no-referrer')
  res.end(message)
}

/** @param {import('node:stream').Duplex} socket @param {number} status @param {string} message */
function rejectUpgrade(socket, status, message) {
  if (socket.destroyed) return
  const reason = { 400: 'Bad Request', 403: 'Forbidden', 404: 'Not Found', 429: 'Too Many Requests' }[status] ?? 'Error'
  try {
    socket.end(
      `HTTP/1.1 ${status} ${reason}\r\n`
      + 'Connection: close\r\n'
      + 'Cache-Control: no-store\r\n'
      + 'Content-Type: text/plain; charset=utf-8\r\n'
      + `Content-Length: ${Buffer.byteLength(message)}\r\n\r\n${message}`,
    )
  } catch {
    try { socket.destroy() } catch { /* already closed */ }
  }
}

export class DeviceListenerManager {
  #routes
  #upgrades
  #logger
  #readSettings
  #hostAddresses
  #retryBaseMs
  #retryMaxMs
  #globalMaxConnections
  #perIpMaxConnections
  #requestLimiter
  #queue = Promise.resolve()
  #records = new Map()
  #material = null
  #errors = []
  #enabled = false
  #lastRawSettings = null
  #disposed = false
  #connections = new Set()
  #connectionsByIp = new Map()

  /**
   * @param {{
   *   routes: Array<{ path: string, auth?: string, handler: Function }>,
   *   upgrades: Array<{ path: string, auth?: string, handler: Function }>,
   *   logger?: { info?: Function, warn?: Function },
   *   readSettings?: () => unknown,
   *   retryBaseMs?: number,
   *   retryMaxMs?: number,
   *   globalMaxConnections?: number,
   *   perIpMaxConnections?: number,
   *   requestRate?: { limit: number, windowMs: number },
   *   hostAddresses?: () => Array<{ name: string, address: string, family: string }>,
   * }} options
   */
  constructor(options) {
    this.#routes = new Map()
    this.#upgrades = new Map()
    for (const route of options.routes ?? []) {
      if (route?.auth !== 'anonymous' || typeof route.path !== 'string' || typeof route.handler !== 'function') {
        throw new TypeError('device listener routes must be anonymous device handlers')
      }
      this.#routes.set(route.path, route)
    }
    for (const upgrade of options.upgrades ?? []) {
      if (upgrade?.auth !== 'anonymous' || typeof upgrade.path !== 'string' || typeof upgrade.handler !== 'function') {
        throw new TypeError('device listener upgrades must be anonymous device handlers')
      }
      this.#upgrades.set(upgrade.path, upgrade)
    }
    this.#logger = options.logger
    this.#readSettings = typeof options.readSettings === 'function' ? options.readSettings : null
    this.#hostAddresses = typeof options.hostAddresses === 'function' ? options.hostAddresses : listLocalAddresses
    this.#retryBaseMs = Number.isFinite(options.retryBaseMs) && options.retryBaseMs > 0 ? options.retryBaseMs : DEFAULT_RETRY_BASE_MS
    this.#retryMaxMs = Number.isFinite(options.retryMaxMs) && options.retryMaxMs > 0 ? options.retryMaxMs : DEFAULT_RETRY_MAX_MS
    this.#globalMaxConnections = Number.isInteger(options.globalMaxConnections) && options.globalMaxConnections > 0 ? options.globalMaxConnections : DEFAULT_GLOBAL_MAX_CONNECTIONS
    this.#perIpMaxConnections = Number.isInteger(options.perIpMaxConnections) && options.perIpMaxConnections > 0 ? options.perIpMaxConnections : DEFAULT_PER_IP_MAX_CONNECTIONS
    this.#requestLimiter = new SourceRateLimiter(options.requestRate ?? DEFAULT_REQUEST_RATE)
  }

  /** Current status for the owner settings page. Never contains private key material. */
  getStatus() {
    const listeners = [...this.#records.values()]
      .map(record => ({
        address: record.address,
        port: record.port,
        family: record.family === 6 ? 'IPv6' : 'IPv4',
        url: record.url,
        state: record.state,
        ...(record.code === null ? {} : { code: record.code }),
        ...(record.error === null ? {} : { error: record.error }),
        retryScheduled: record.retryTimer !== null,
      }))
      .sort((left, right) => left.address.localeCompare(right.address) || left.port - right.port)
    return {
      enabled: this.#enabled,
      listeners,
      certificate: this.#material === null ? null : certificateStatus(this.#material),
      errors: this.#errors.map(error => ({ ...error })),
      hostAddresses: this.#hostAddresses(),
    }
  }

  /**
   * Reconcile the live listener set with new plugin settings.
   * @param {unknown} rawSettings
   * @returns {Promise<void>}
   */
  reconcile(rawSettings) {
    this.#lastRawSettings = rawSettings
    return this.#enqueue(() => this.#apply(rawSettings))
  }

  /** Re-read the current settings (and certificate/key files) and apply them. */
  reload() {
    return this.#enqueue(async () => {
      const settings = this.#readSettings === null ? this.#lastRawSettings : this.#readSettings()
      if (settings !== null && settings !== undefined) await this.#apply(settings)
    })
  }

  async dispose() {
    this.#disposed = true
    await this.#queue.catch(() => {})
    const records = [...this.#records.values()]
    this.#records.clear()
    await Promise.all(records.map(record => this.#closeRecord(record)))
    this.#material = null
    this.#errors = []
    this.#connections.clear()
    this.#connectionsByIp.clear()
  }

  /** @param {() => Promise<void>} work */
  #enqueue(work) {
    const run = this.#queue.then(async () => {
      if (this.#disposed) return
      await work()
    }).catch((error) => {
      this.#logger?.warn?.(`[android-control] device listener update failed: ${String(error?.message ?? error)}`)
    })
    this.#queue = run
    return run
  }

  /** @param {unknown} raw */
  async #apply(raw) {
    const normalized = normalizeListenerSettings(raw)
    this.#enabled = normalized.enabled
    if (!normalized.enabled) {
      const records = [...this.#records.values()]
      this.#records.clear()
      await Promise.all(records.map(record => this.#closeRecord(record)))
      this.#material = null
      this.#errors = []
      return
    }
    const errors = normalized.errors.map(error => ({ ...error }))
    if (normalized.listeners.length === 0) {
      if (!errors.some(error => error.code === 'no-listeners')) {
        errors.push({ code: 'no-listeners', message: 'no usable listener addresses are configured' })
      }
      // Keep any already-running listeners rather than tearing them down
      // because of a bad draft; the owner sees the errors and can fix them.
      this.#errors = errors
      return
    }
    let material
    try {
      material = await loadTlsMaterial({ certPath: normalized.certPath, keyPath: normalized.keyPath })
    } catch (error) {
      if (!(error instanceof ListenerError)) throw error
      errors.push({ code: error.code, message: error.message })
      this.#errors = errors
      return
    }
    const covered = []
    for (const entry of normalized.listeners) {
      if (material.x509.checkIP(entry.address) === undefined) {
        errors.push({
          code: 'certificate-san-missing',
          index: entry.index,
          address: entry.address,
          port: entry.port,
          message: `certificate SAN does not cover listener address ${entry.address}`,
        })
        continue
      }
      covered.push(entry)
    }
    if (covered.length === 0) {
      if (!errors.some(error => error.code === 'certificate-san-missing' || error.code === 'no-listeners')) {
        errors.push({ code: 'no-covered-listeners', message: 'no configured listener address is covered by the certificate' })
      }
      this.#errors = errors
      return
    }
    const desiredKeys = new Set(covered.map(entry => recordKey(entry.address, entry.port)))
    for (const [key, record] of [...this.#records]) {
      if (!desiredKeys.has(key)) {
        this.#records.delete(key)
        await this.#closeRecord(record)
      }
    }
    const applyErrors = []
    for (const entry of covered) {
      const key = recordKey(entry.address, entry.port)
      let record = this.#records.get(key)
      if (record === undefined) {
        record = this.#makeRecord(entry, material)
        this.#records.set(key, record)
        await this.#startRecord(record)
        continue
      }
      record.desired = true
      const changed = record.material.cert !== material.cert
        || record.material.key !== material.key
        || record.material.info.sha256 !== material.info.sha256
      if (record.server === null) {
        record.material = material
        this.#clearRetry(record)
        record.retryAttempt = 0
        await this.#startRecord(record)
      } else if (changed) {
        try {
          record.server.setSecureContext({ cert: material.cert, key: material.key })
          record.material = material
        } catch (error) {
          const message = `cannot apply TLS certificate: ${String(error?.message ?? error)}`
          applyErrors.push({ code: 'tls-context-failed', address: record.address, port: record.port, message })
        }
      }
    }
    this.#material = material
    this.#errors = [...errors, ...applyErrors]
  }

  /** @param {{ address: string, port: number, family: 4 | 6, url: string }} entry @param {Awaited<ReturnType<typeof loadTlsMaterial>>} material */
  #makeRecord(entry, material) {
    return {
      key: recordKey(entry.address, entry.port),
      address: entry.address,
      port: entry.port,
      family: entry.family,
      url: entry.url,
      material,
      server: null,
      state: 'pending',
      code: null,
      error: null,
      retryTimer: null,
      retryAttempt: 0,
      desired: true,
      sockets: new Set(),
      lastLogged: 'pending||',
    }
  }

  /** @param {any} record */
  #logTransition(record) {
    const signature = `${record.state}|${record.code ?? ''}|${record.error ?? ''}`
    if (record.lastLogged === signature) return
    record.lastLogged = signature
    if (record.state === 'listening') {
      this.#logger?.info?.(`[android-control] device listener listening on ${record.url}`)
    } else if (record.state === 'error') {
      this.#logger?.warn?.(`[android-control] device listener ${record.url} failed: ${record.error ?? record.code ?? 'unknown error'}`)
    }
  }

  /** @param {any} record */
  #clearRetry(record) {
    if (record.retryTimer !== null) {
      clearTimeout(record.retryTimer)
      record.retryTimer = null
    }
  }

  /** @param {any} record @param {any} error */
  #markRecordError(record, error) {
    const code = typeof error?.code === 'string' ? error.code : 'listener-error'
    const message = String(error?.message ?? error ?? 'listener failed')
    record.state = 'error'
    record.code = code
    record.error = message
    record.server = null
    if (RETRYABLE_BIND_CODES.has(code) && !this.#disposed && record.desired && this.#records.get(record.key) === record) {
      this.#scheduleRetry(record)
    }
    this.#logTransition(record)
  }

  /** @param {any} record */
  #scheduleRetry(record) {
    if (record.retryTimer !== null) return
    const attempt = record.retryAttempt
    const delay = Math.min(this.#retryMaxMs, this.#retryBaseMs * (2 ** Math.min(attempt, 6)))
    record.retryAttempt = attempt + 1
    record.retryTimer = setTimeout(() => {
      record.retryTimer = null
      void this.#enqueue(async () => {
        if (this.#disposed || !record.desired || this.#records.get(record.key) !== record || record.server !== null) return
        await this.#startRecord(record)
      })
    }, delay)
    record.retryTimer.unref?.()
  }

  /** @param {any} record */
  async #startRecord(record) {
    if (this.#disposed || !record.desired || this.#records.get(record.key) !== record || record.server !== null) return
    let server
    try {
      server = createHttpsServer({
        cert: record.material.cert,
        key: record.material.key,
        minVersion: MIN_TLS_VERSION,
        ALPNProtocols: ['http/1.1'],
        handshakeTimeout: TLS_HANDSHAKE_TIMEOUT_MS,
        headersTimeout: HEADERS_TIMEOUT_MS,
        requestTimeout: REQUEST_TIMEOUT_MS,
        keepAliveTimeout: KEEP_ALIVE_TIMEOUT_MS,
        maxHeaderSize: MAX_HEADER_BYTES,
      }, (req, res) => { this.#handleRequest(record, req, res) })
    } catch (error) {
      this.#markRecordError(record, error)
      return
    }
    server.maxHeadersCount = MAX_HEADERS_COUNT
    server.maxConnections = this.#globalMaxConnections
    server.on('connection', socket => { this.#handleConnection(record, socket) })
    server.on('upgrade', (req, socket, head) => { this.#handleUpgrade(record, req, socket, head) })
    server.on('tlsClientError', () => { /* rejected handshakes are expected; do not log per-connection */ })
    server.on('error', (error) => {
      if (record.server === server) {
        this.#logger?.warn?.(`[android-control] device listener ${record.url} error: ${String(error?.message ?? error)}`)
      }
    })
    const result = await new Promise((resolve) => {
      let settled = false
      const onError = (error) => {
        if (settled) return
        settled = true
        server.off('listening', onListening)
        resolve({ ok: false, error })
      }
      const onListening = () => {
        if (settled) return
        settled = true
        server.off('error', onError)
        resolve({ ok: true })
      }
      server.once('error', onError)
      server.once('listening', onListening)
      try {
        server.listen({ host: record.address, port: record.port, exclusive: true })
      } catch (error) {
        onError(error)
      }
    })
    if (!result.ok) {
      try { server.close() } catch { /* never listened */ }
      this.#markRecordError(record, result.error)
      return
    }
    record.server = server
    record.state = 'listening'
    record.code = null
    record.error = null
    record.retryAttempt = 0
    this.#clearRetry(record)
    this.#logTransition(record)
  }

  /** @param {any} record */
  async #closeRecord(record) {
    record.desired = false
    this.#clearRetry(record)
    const server = record.server
    record.server = null
    record.state = 'stopped'
    for (const socket of [...record.sockets]) {
      try { socket.destroy() } catch { /* already closed */ }
    }
    record.sockets.clear()
    if (server === null) return
    await new Promise((resolve) => {
      let settled = false
      let timer = null
      const finish = () => {
        if (settled) return
        settled = true
        if (timer !== null) clearTimeout(timer)
        resolve()
      }
      try {
        server.close(finish)
      } catch {
        finish()
      }
      try { server.closeAllConnections?.() } catch { /* ignore */ }
      timer = setTimeout(finish, 2_000)
      timer.unref?.()
    })
  }

  /** @param {any} record @param {import('node:net').Socket} socket */
  #handleConnection(record, socket) {
    socket.on('error', () => { /* client aborts must not crash the host */ })
    const source = sourceKey(socket.remoteAddress)
    const current = this.#connectionsByIp.get(source) ?? 0
    if (this.#connections.size >= this.#globalMaxConnections || current >= this.#perIpMaxConnections) {
      socket.destroy()
      return
    }
    this.#connections.add(socket)
    record.sockets.add(socket)
    this.#connectionsByIp.set(source, current + 1)
    socket.once('close', () => {
      this.#connections.delete(socket)
      record.sockets.delete(socket)
      const remaining = (this.#connectionsByIp.get(source) ?? 1) - 1
      if (remaining <= 0) this.#connectionsByIp.delete(source)
      else this.#connectionsByIp.set(source, remaining)
    })
  }

  /** @param {any} record @param {import('node:http').IncomingMessage} req */
  #checkFence(record, req) {
    const hostHeader = req.headers.host
    if (typeof hostHeader !== 'string' || hostHeader === '' || hostHeader.length > 255 || /[\s,/]/.test(hostHeader)) {
      return false
    }
    let hostUrl
    try {
      hostUrl = new URL(`https://${hostHeader}`)
    } catch {
      return false
    }
    if (hostUrl.username !== '' || hostUrl.password !== '' || hostUrl.pathname !== '/' || hostUrl.search !== '' || hostUrl.hash !== '') {
      return false
    }
    let hostname = hostUrl.hostname
    if (hostname.startsWith('[') && hostname.endsWith(']')) hostname = hostname.slice(1, -1)
    const port = hostUrl.port === '' ? 443 : Number(hostUrl.port)
    if (port !== record.port) return false
    const material = record.material
    if (material === null) return false
    const ip = parseIpLiteral(hostname)
    if (ip !== null) {
      if (material.x509.checkIP(ip.address) === undefined) return false
    } else {
      if (!material.dnsNames.has(hostname.toLowerCase())) return false
    }
    const secFetchSite = req.headers['sec-fetch-site']
    if (typeof secFetchSite === 'string' && secFetchSite.toLowerCase() === 'cross-site') return false
    const originHeader = req.headers.origin
    if (originHeader !== undefined) {
      if (typeof originHeader !== 'string' || originHeader === '' || originHeader.length > 512) return false
      let originUrl
      try {
        originUrl = new URL(originHeader)
      } catch {
        return false
      }
      if (originUrl.protocol !== 'https:' || originUrl.username !== '' || originUrl.password !== '') return false
      if (originUrl.pathname !== '/' || originUrl.search !== '' || originUrl.hash !== '') return false
      let originHost = originUrl.hostname
      if (originHost.startsWith('[') && originHost.endsWith(']')) originHost = originHost.slice(1, -1)
      const originPort = originUrl.port === '' ? 443 : Number(originUrl.port)
      if (originHost.toLowerCase() !== hostname.toLowerCase() || originPort !== port) return false
    }
    return true
  }

  /** @param {any} record @param {import('node:http').IncomingMessage} req @param {import('node:http').ServerResponse} res */
  #handleRequest(record, req, res) {
    res.setHeader('cache-control', 'no-store')
    res.setHeader('x-content-type-options', 'nosniff')
    res.setHeader('referrer-policy', 'no-referrer')
    const source = sourceKey(req.socket.remoteAddress)
    if (!this.#requestLimiter.allow(source)) {
      res.setHeader('retry-after', '60')
      sendPlain(res, 429, 'Too Many Requests')
      return
    }
    if (!this.#checkFence(record, req)) {
      sendPlain(res, 403, 'Forbidden')
      return
    }
    let target
    try {
      target = new URL(req.url ?? '/', 'https://listener.invalid')
    } catch {
      sendPlain(res, 400, 'Bad Request')
      return
    }
    const route = this.#routes.get(target.pathname)
    if (route === undefined) {
      sendPlain(res, 404, 'Not Found')
      return
    }
    Promise.resolve()
      .then(() => route.handler(req, res, undefined))
      .catch((error) => {
        this.#logger?.warn?.(`[android-control] device listener route failed: ${String(error?.message ?? error)}`)
        if (!res.headersSent) sendPlain(res, 500, 'Internal Server Error')
        else {
          try { res.destroy() } catch { /* already closed */ }
        }
      })
  }

  /** @param {any} record @param {import('node:http').IncomingMessage} req @param {import('node:stream').Duplex} socket @param {Buffer} head */
  #handleUpgrade(record, req, socket, head) {
    socket.on('error', () => { /* client aborts during upgrade */ })
    const source = sourceKey(req.socket.remoteAddress)
    if (!this.#requestLimiter.allow(source)) {
      rejectUpgrade(socket, 429, 'Too Many Requests')
      return
    }
    if (!this.#checkFence(record, req)) {
      rejectUpgrade(socket, 403, 'Forbidden')
      return
    }
    let target
    try {
      target = new URL(req.url ?? '/', 'https://listener.invalid')
    } catch {
      rejectUpgrade(socket, 400, 'Bad Request')
      return
    }
    const upgrade = this.#upgrades.get(target.pathname)
    if (upgrade === undefined) {
      rejectUpgrade(socket, 404, 'Not Found')
      return
    }
    Promise.resolve()
      .then(() => upgrade.handler(req, socket, head, undefined))
      .catch((error) => {
        this.#logger?.warn?.(`[android-control] device listener upgrade failed: ${String(error?.message ?? error)}`)
        try { socket.destroy() } catch { /* already closed */ }
      })
  }
}

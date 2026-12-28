/**
 * File transfer between the DSH host and the selected Android phone.
 *
 * All byte movement uses `adb push/pull` for one serial pinned at the start of
 * the operation. Remote paths are restricted to the configured writable roots
 * (shared storage and `/data/local/tmp` by default); transfers are queued per
 * device and published atomically through sibling staging paths so a cancel or
 * failure never leaves a truncated target file.
 * @module dsh-android-control/files
 */

import { constants as fsConstants, createWriteStream } from 'node:fs'
import { copyFile, link, lstat, mkdir, open, rename, rm, stat, unlink } from 'node:fs/promises'
import { dirname as hostDirname, join, posix } from 'node:path'
import { randomBytes, randomUUID } from 'node:crypto'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'

/** Default remote roots when the config does not provide a usable list. */
const DEFAULT_ROOTS = ['/sdcard', '/data/local/tmp']
/** Maximum bytes accepted for one upload request without config. */
const DEFAULT_MAX_BYTES = 2 * 1024 * 1024 * 1024
/** Default per-transfer adb timeout. */
const DEFAULT_TIMEOUT_MS = 30 * 60_000
/** Hard cap for one directory listing. */
export const MAX_LIST_ENTRIES = 5000
/** How long resolved remote roots stay cached per device serial. */
const ROOT_CACHE_MS = 60_000
/** One APP files.read RPC returns at most this many bytes. */
const APP_READ_CHUNK_BYTES = 4 * 1024 * 1024
/** One APP files.writeChunk RPC carries at most this many raw bytes. */
const APP_WRITE_CHUNK_BYTES = 160 * 1024

/** Error codes mapped to stable HTTP statuses and UI copy. */
const STATUS_BY_CODE = {
  INVALID_PATH: 400,
  OUTSIDE_ROOTS: 403,
  NOT_FOUND: 404,
  NOT_FILE: 400,
  ALREADY_EXISTS: 409,
  TOO_LARGE: 413,
  PERMISSION_DENIED: 403,
  NO_SPACE: 507,
  ABORTED: 499,
  TIMEOUT: 504,
  ADB_FAILED: 500,
}

/** Failure with a stable code and HTTP-like status. */
export class FileTransferError extends Error {
  /**
   * @param {keyof typeof STATUS_BY_CODE} code
   * @param {string} message
   */
  constructor(code, message) {
    super(message)
    this.name = 'FileTransferError'
    this.code = code
    this.status = STATUS_BY_CODE[code] ?? 500
  }
}

/** @param {unknown} signal */
function throwIfAborted(signal) {
  if (signal?.aborted) throw new FileTransferError('ABORTED', 'transfer cancelled')
}

/** @param {string} value @returns {string} POSIX single-quoted shell word */
export function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`
}

/** @param {string} name @returns {boolean} */
function hasControlChars(value) {
  return /[\u0000-\u001f\u007f]/.test(value)
}

/**
 * Normalize an absolute remote POSIX path.
 * @param {unknown} input
 * @param {{ allowRoot?: boolean }} [options]
 * @returns {string}
 */
export function normalizeRemotePath(input, options = {}) {
  if (typeof input !== 'string' || input === '') {
    throw new FileTransferError('INVALID_PATH', 'path must be a non-empty absolute Android path')
  }
  if (hasControlChars(input)) {
    throw new FileTransferError('INVALID_PATH', 'path must not contain control characters')
  }
  if (!input.startsWith('/')) {
    throw new FileTransferError('INVALID_PATH', `path must be absolute (start with "/"): ${input}`)
  }
  let path = posix.normalize(input)
  if (path.startsWith('//')) path = `/${path.replace(/^\/+/, '')}`
  if (path.length > 1) path = path.replace(/\/+$/, '')
  if (path === '/' && options.allowRoot !== true) {
    throw new FileTransferError('INVALID_PATH', 'filesystem root is not a file path')
  }
  return path
}

/**
 * Validate a single browser/upload filename (no directory components).
 * @param {unknown} input
 * @returns {string}
 */
export function validateUploadName(input) {
  if (typeof input !== 'string' || input === '' || input === '.' || input === '..') {
    throw new FileTransferError('INVALID_PATH', 'filename must be a non-empty file name')
  }
  if (/[/\\]/.test(input) || hasControlChars(input)) {
    throw new FileTransferError('INVALID_PATH', 'filename must not contain path separators or control characters')
  }
  if (Buffer.byteLength(input, 'utf8') > 255) {
    throw new FileTransferError('INVALID_PATH', 'filename is longer than 255 bytes')
  }
  return input
}

/**
 * Map an adb/shell failure message to a stable transfer code.
 * @param {string} message
 * @returns {FileTransferError}
 */
export function classifyAdbFailure(message) {
  const detail = String(message ?? '').trim().slice(0, 600) || 'adb command failed'
  const lower = detail.toLowerCase()
  if (lower.includes('no space left')) return new FileTransferError('NO_SPACE', `phone storage is full: ${detail}`)
  if (lower.includes('read-only file system')) return new FileTransferError('PERMISSION_DENIED', `phone storage is read-only: ${detail}`)
  if (lower.includes('permission denied') || lower.includes('operation not permitted')) {
    return new FileTransferError('PERMISSION_DENIED', detail)
  }
  if (lower.includes('no such file') || lower.includes('does not exist') || lower.includes('not found')) {
    return new FileTransferError('NOT_FOUND', detail)
  }
  if (lower.includes('is a directory') || lower.includes('not a file') || lower.includes('not a regular file')) {
    return new FileTransferError('NOT_FILE', detail)
  }
  return new FileTransferError('ADB_FAILED', detail)
}

/**
 * Parse the NUL-delimited records produced by the device listing script.
 * @param {Buffer|string} output
 * @returns {Array<{type: 'f'|'d'|'l'|'o', size: number, mtimeMs: number, name: string}>}
 */
export function parseListRecords(output) {
  const text = Buffer.isBuffer(output) ? output.toString('utf8') : String(output ?? '')
  const records = []
  for (const record of text.split('\0')) {
    if (record === '') continue
    const first = record.indexOf('|')
    const second = first < 0 ? -1 : record.indexOf('|', first + 1)
    const third = second < 0 ? -1 : record.indexOf('|', second + 1)
    if (first < 0 || second < 0 || third < 0) continue
    const type = record.slice(0, first)
    const size = Number(record.slice(first + 1, second))
    const seconds = Number(record.slice(second + 1, third))
    const name = record.slice(third + 1)
    if (name === '') continue
    records.push({
      type: type === 'f' || type === 'd' || type === 'l' ? type : 'o',
      size: Number.isFinite(size) && size >= 0 ? size : 0,
      mtimeMs: Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 0,
      name,
    })
  }
  return records
}

/**
 * Parse the NUL-delimited records from toybox `find -printf
 * '%M|%s|%T@|%f\0'`: one process reads every entry's metadata instead of
 * spawning `stat` twice per entry (which cost seconds on shared storage).
 * @param {Buffer|string} output
 * @returns {Array<{type: 'f'|'d'|'l'|'o', size: number, mtimeMs: number, name: string}>}
 */
export function parseFindPrintfRecords(output) {
  const text = Buffer.isBuffer(output) ? output.toString('utf8') : String(output ?? '')
  const records = []
  for (const record of text.split('\0')) {
    if (record === '') continue
    const first = record.indexOf('|')
    const second = first < 0 ? -1 : record.indexOf('|', first + 1)
    const third = second < 0 ? -1 : record.indexOf('|', second + 1)
    if (first < 0 || second < 0 || third < 0) continue
    const mode = record.slice(0, first)
    const size = Number(record.slice(first + 1, second))
    const seconds = Number(record.slice(second + 1, third))
    const name = record.slice(third + 1)
    if (name === '') continue
    const kind = mode.startsWith('d') ? 'd' : mode.startsWith('-') ? 'f' : mode.startsWith('l') ? 'l' : 'o'
    records.push({
      type: kind,
      size: Number.isFinite(size) && size >= 0 ? size : 0,
      mtimeMs: Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds * 1000) : 0,
      name,
    })
  }
  return records
}

/**
 * Encode a filename for the RFC 5987 `filename*` parameter.
 * @param {string} name
 * @returns {string}
 */
export function encodeRFC5987(name) {
  return encodeURIComponent(name).replace(/['()*]/g, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)
}

/**
 * Build a safe `Content-Disposition` attachment header for a remote filename.
 * @param {string} name
 * @returns {string}
 */
export function contentDisposition(name) {
  const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_')
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeRFC5987(name)}`
}

/** @param {string} canonical @param {string} root @returns {boolean} */
function isWithin(canonical, root) {
  if (root === '/') return canonical.startsWith('/')
  return canonical === root || canonical.startsWith(`${root}/`)
}

/**
 * Per-device FIFO transfer queue with cancellation before and during a task.
 */
class DeviceQueue {
  constructor() {
    /** @type {Array<{task: Function, controller: AbortController, resolve: Function, reject: Function}>} */
    this.items = []
    this.running = false
  }
}

/** Manages listing, upload and download for the plugin's active phone. */
export class FileTransferManager {
  /**
   * @param {{ controller: any, logger?: any }} options
   */
  constructor({ controller, logger }) {
    this.controller = controller
    this.logger = logger
    this.tempDir = join(controller.stateDir, 'transfers')
    /** @type {Map<string, DeviceQueue>} */
    this.queues = new Map()
    /** @type {Set<{controller: AbortController}>} */
    this.jobs = new Set()
    /** @type {Promise<void>|null} */
    this.ready = null
    /** @type {Map<string, { key: string, expiresAt: number, context: any }>} */
    this.rootCache = new Map()
    this.disposed = false
  }

  /** Ensure the private host staging directory exists, clearing stale files once. */
  async ensureTempDir() {
    if (this.ready === null) {
      this.ready = (async () => {
        await mkdir(this.controller.stateDir, { recursive: true, mode: 0o700 })
        await rm(this.tempDir, { recursive: true, force: true })
        await mkdir(this.tempDir, { recursive: true, mode: 0o700 })
      })()
    }
    return this.ready
  }

  /** Abort active/queued jobs and remove host staging files. */
  async dispose() {
    this.disposed = true
    for (const job of [...this.jobs]) job.controller.abort()
    for (const queue of this.queues.values()) {
      for (const item of [...queue.items]) item.controller.abort()
    }
    this.queues.clear()
    this.rootCache.clear()
    await rm(this.tempDir, { recursive: true, force: true }).catch(() => {})
  }

  /** @returns {number} */
  maxBytes() {
    const value = Number(this.controller.config?.transferMaxBytes)
    return Number.isFinite(value) && value > 0 ? Math.floor(value) : DEFAULT_MAX_BYTES
  }

  /** @returns {number} */
  timeoutMs() {
    const value = Number(this.controller.config?.transferTimeoutMs)
    return Number.isFinite(value) && value > 0 ? Math.floor(value) : DEFAULT_TIMEOUT_MS
  }

  /** @returns {string[]} */
  configuredRoots() {
    const configured = this.controller.config?.fileRoots
    const list = Array.isArray(configured) ? configured : DEFAULT_ROOTS
    const roots = []
    for (const raw of list) {
      if (typeof raw !== 'string') continue
      try {
        const normalized = normalizeRemotePath(raw, { allowRoot: true })
        if (normalized !== '/' && !roots.includes(normalized)) roots.push(normalized)
      } catch {
        // Ignore malformed configured roots.
      }
    }
    return roots.length > 0 ? roots : DEFAULT_ROOTS
  }

  /** Resolve the controller's active device once and pin its serial. */
  async #resolveDevice(signal) {
    throwIfAborted(signal)
    if (this.controller.ready) await this.controller.ready
    throwIfAborted(signal)
    const device = await this.controller.resolve()
    if (!device?.serial) throw new FileTransferError('ADB_FAILED', 'no Android device is available')
    return { serial: device.serial, transport: device.transport }
  }

  /** @param {string} serial */
  #isAppSerial(serial) {
    return typeof serial === 'string' && serial.startsWith('app:')
  }

  /**
   * Translate APP device errors into the stable file-transfer error codes.
   * @param {unknown} error
   * @param {AbortSignal|undefined} signal
   */
  #mapAppError(error, signal) {
    if (signal?.aborted) return new FileTransferError('ABORTED', 'transfer cancelled')
    if (error instanceof FileTransferError) return error
    const code = typeof error?.code === 'string' ? error.code : ''
    const message = String(error?.message ?? error)
    switch (code) {
      case 'file-not-found':
      case 'file-not-directory': return new FileTransferError('NOT_FOUND', message)
      case 'file-not-regular': return new FileTransferError('NOT_FILE', message)
      case 'file-exists': return new FileTransferError('ALREADY_EXISTS', message)
      case 'invalid-path':
      case 'invalid-read':
      case 'invalid-write': return new FileTransferError('INVALID_PATH', message)
      case 'file-write-too-large': return new FileTransferError('TOO_LARGE', message)
      case 'scope-denied':
      case 'missing-scope': return new FileTransferError('PERMISSION_DENIED', 'APP device has not granted the files scope')
      case 'shizuku-not-installed':
      case 'shizuku-not-running':
      case 'shizuku-not-authorized':
      case 'shizuku-unsupported-identity':
      case 'files-access-required':
      case 'files-outside-shared':
      case 'android-version-too-low':
      case 'accessibility-disabled': return new FileTransferError('PERMISSION_DENIED', message)
      case 'timeout': return new FileTransferError('TIMEOUT', 'APP file transfer timed out')
      case 'cancelled': return new FileTransferError('ABORTED', 'transfer cancelled')
      default: return new FileTransferError('ADB_FAILED', message || 'APP file operation failed')
    }
  }

  /**
   * Invoke one controller file RPC with abort checking and error mapping.
   * @template T
   * @param {AbortSignal|undefined} signal
   * @param {() => Promise<T>} task
   * @returns {Promise<T>}
   */
  async #appFile(signal, task) {
    throwIfAborted(signal)
    try {
      return await task()
    } catch (error) {
      throw this.#mapAppError(error, signal)
    }
  }

  /**
   * Execute one adb invocation with the transfer timeout and abort signal.
   * @param {string} serial
   * @param {string[]} args
   * @param {{ signal?: AbortSignal, timeoutMs?: number, maxBytes?: number }} [options]
   */
  async #adb(serial, args, options = {}) {
    throwIfAborted(options.signal)
    const result = await this.controller.adb.run(['-s', serial, ...args], {
      timeoutMs: options.timeoutMs ?? this.timeoutMs(),
      maxBytes: options.maxBytes,
      signal: options.signal,
    })
    if (result.aborted) throw new FileTransferError('ABORTED', 'transfer cancelled')
    if (result.timedOut) throw new FileTransferError('TIMEOUT', 'adb file transfer timed out')
    return result
  }

  /** Run a raw device shell command and return its stdout bytes. */
  async #execOut(serial, command, options = {}) {
    const result = await this.#adb(serial, ['exec-out', command], {
      maxBytes: 16 * 1024 * 1024,
      ...options,
    })
    if (result.code !== 0) {
      const detail = result.stderr || result.stdout.toString('utf8')
      throw classifyAdbFailure(detail || `device command failed with exit ${result.code}`)
    }
    return result.stdout
  }

  /** Resolve configured roots to their real paths on this device. */
  async #resolveRoots(serial, signal) {
    const configured = this.configuredRoots()
    const capabilityKey = this.#isAppSerial(serial)
      ? `${this.controller.appCapability?.(serial, 'files.shared')?.available === true}:${this.controller.appCapability?.(serial, 'files.privileged')?.available === true}`
      : ''
    const cacheKey = `${configured.join('\0')}\0${capabilityKey}`
    const cached = this.rootCache.get(serial)
    if (cached !== undefined && cached.key === cacheKey && cached.expiresAt > Date.now()) {
      return cached.context
    }
    const roots = []
    if (this.#isAppSerial(serial)) {
      for (const root of configured) {
        throwIfAborted(signal)
        const sharedRoot = root === '/sdcard' || root.startsWith('/storage/emulated/')
          || root.startsWith('/storage/self/primary')
        if (typeof this.controller.appCapability === 'function') {
          const sharedAvailable = sharedRoot
            && this.controller.appCapability(serial, 'files.shared')?.available === true
          const privilegedAvailable = this.controller.appCapability(serial, 'files.privileged')?.available === true
          if (!sharedAvailable && !privilegedAvailable) continue
        }
        try {
          const resolved = await this.#appFile(signal, () => this.controller.fileRealpath(serial, root))
          const canonical = String(resolved?.path ?? '')
          if (!canonical.startsWith('/')) continue
          if (roots.some(item => item.canonical === canonical && item.alias === root)) continue
          roots.push({ alias: root, canonical })
        } catch (error) {
          if (error instanceof FileTransferError
            && (error.code === 'NOT_FOUND' || error.code === 'INVALID_PATH')) continue
          throw error
        }
      }
    } else {
      const loop = configured.map(root => shellQuote(root)).join(' ')
      const script = `for r in ${loop}; do if [ -d "$r" ]; then printf '%s\\000%s\\000' "$r" "$(cd "$r" 2>/dev/null && pwd -P)"; fi; done`
      const output = await this.#execOut(serial, script, { signal, maxBytes: 64 * 1024 })
      const fields = output.toString('utf8').split('\0')
      for (let index = 0; index + 1 < fields.length; index += 2) {
        const alias = fields[index]
        const canonical = fields[index + 1]
        if (!alias || !canonical?.startsWith('/') || !alias.startsWith('/')) continue
        if (roots.some(root => root.canonical === canonical && root.alias === alias)) continue
        roots.push({ alias, canonical })
      }
    }
    if (roots.length === 0) {
      throw new FileTransferError('OUTSIDE_ROOTS', `none of the configured file roots exists on the phone: ${configured.join(', ')}`)
    }
    const rootFor = (canonical) => {
      let best = null
      for (const root of roots) {
        if (!isWithin(canonical, root.canonical)) continue
        if (best === null || root.canonical.length > best.canonical.length) best = root
      }
      return best
    }
    const display = (canonical) => {
      const root = rootFor(canonical)
      if (!root) return canonical
      if (canonical === root.canonical) return root.alias
      return `${root.alias}${canonical.slice(root.canonical.length)}`
    }
    const context = { roots, rootFor, display }
    this.rootCache.set(serial, { key: cacheKey, expiresAt: Date.now() + ROOT_CACHE_MS, context })
    return context
  }

  /** Resolve a remote directory through its real path and check the roots. */
  async #resolveDirectory(serial, rawPath, rootCtx, signal) {
    const normalized = normalizeRemotePath(rawPath, { allowRoot: true })
    let canonical
    if (this.#isAppSerial(serial)) {
      try {
        const resolved = await this.#appFile(signal, () => this.controller.fileRealpath(serial, normalized))
        canonical = String(resolved?.path ?? '')
      } catch (error) {
        if (error instanceof FileTransferError && error.code === 'NOT_FOUND') {
          throw new FileTransferError('NOT_FOUND', `directory not found: ${normalized}`)
        }
        throw error
      }
    } else {
      const result = await this.#adb(serial, [
        'exec-out',
        `cd ${shellQuote(normalized)} 2>/dev/null && pwd -P`,
      ], { signal, maxBytes: 16 * 1024 })
      canonical = result.stdout.toString('utf8').replace(/\r?\n$/, '')
      if (result.code !== 0 || canonical === '' || !canonical.startsWith('/')) {
        throw new FileTransferError('NOT_FOUND', `directory not found: ${normalized}`)
      }
    }
    if (canonical === '' || !canonical.startsWith('/')) {
      throw new FileTransferError('NOT_FOUND', `directory not found: ${normalized}`)
    }
    if (!rootCtx.rootFor(canonical)) {
      throw new FileTransferError('OUTSIDE_ROOTS', `path is outside the allowed file roots: ${rootCtx.display(canonical)}`)
    }
    return canonical
  }

  /**
   * Resolve a remote file path without requiring it to exist.
   * @returns {Promise<{canonical: string, parentCanonical: string, name: string, display: string}>}
   */
  async #resolveFileTarget(serial, rawPath, rootCtx, signal) {
    const normalized = normalizeRemotePath(rawPath)
    let candidate = normalized
    for (const root of rootCtx.roots) {
      if (normalized === root.alias || normalized.startsWith(`${root.alias}/`)) {
        candidate = `${root.canonical}${normalized.slice(root.alias.length)}`
        break
      }
    }
    const name = posix.basename(candidate)
    if (name === '' || name === '.' || name === '..') {
      throw new FileTransferError('INVALID_PATH', `not a valid file path: ${rawPath}`)
    }
    const parentRaw = posix.dirname(candidate)
    const parentCanonical = await this.#resolveDirectory(serial, parentRaw, rootCtx, signal)
    const canonical = posix.join(parentCanonical, name)
    if (!rootCtx.rootFor(canonical)) {
      throw new FileTransferError('OUTSIDE_ROOTS', `path is outside the allowed file roots: ${rootCtx.display(canonical)}`)
    }
    return { canonical, parentCanonical, name, display: rootCtx.display(canonical) }
  }

  /** Query a canonical remote path without following a final symlink. */
  async #statRemote(serial, canonicalPath, signal) {
    if (this.#isAppSerial(serial)) {
      const info = await this.#appFile(signal, () => this.controller.fileStat(serial, canonicalPath))
      const kind = typeof info?.kind === 'string' ? info.kind : 'missing'
      if (kind === 'file') {
        const size = Number(info.size)
        const mtime = Number(info.mtimeMs)
        if (!Number.isFinite(size) || size < 0) {
          throw new FileTransferError('ADB_FAILED', `could not read the size of ${canonicalPath}`)
        }
        return { kind, size, mtimeMs: Number.isFinite(mtime) ? mtime : 0 }
      }
      return { kind, size: 0, mtimeMs: 0 }
    }
    const p = shellQuote(canonicalPath)
    const script = [
      `p=${p};`,
      'if [ -L "$p" ]; then printf \'symlink\\n\';',
      'elif [ -d "$p" ]; then printf \'dir\\n\';',
      'elif [ -f "$p" ]; then printf \'file\\n\';',
      '  s=$(stat -c %s "$p" 2>/dev/null) || s=-1;',
      '  m=$(stat -c %Y "$p" 2>/dev/null) || m=0;',
      '  printf \'%s\\n%s\\n\' "$s" "$m";',
      'elif [ -e "$p" ]; then printf \'other\\n\';',
      'else printf \'missing\\n\'; fi',
    ].join(' ')
    const output = await this.#execOut(serial, script, { signal, maxBytes: 4096 })
    const lines = output.toString('utf8').trim().split(/\r?\n/)
    const kind = lines[0] ?? 'missing'
    if (kind === 'file') {
      const size = Number(lines[1])
      const mtime = Number(lines[2])
      if (!Number.isFinite(size) || size < 0) {
        throw new FileTransferError('ADB_FAILED', `could not read the size of ${canonicalPath}`)
      }
      return { kind, size, mtimeMs: Number.isFinite(mtime) ? mtime * 1000 : 0 }
    }
    return { kind, size: 0, mtimeMs: 0 }
  }

  /** Require an existing regular remote file and enforce the size cap. */
  async #requireRemoteFile(serial, target, signal) {
    const info = await this.#statRemote(serial, target.canonical, signal)
    if (info.kind === 'missing') throw new FileTransferError('NOT_FOUND', `file not found: ${target.display}`)
    if (info.kind === 'symlink') throw new FileTransferError('NOT_FILE', `refusing to transfer a symbolic link: ${target.display}`)
    if (info.kind !== 'file') throw new FileTransferError('NOT_FILE', `not a regular file: ${target.display}`)
    if (info.size > this.maxBytes()) {
      throw new FileTransferError('TOO_LARGE', `file exceeds the ${this.maxBytes()} byte transfer limit: ${target.display}`)
    }
    return info
  }

  /** Enqueue a task on one device's queue with abort support while waiting. */
  #enqueue(serial, externalSignal, task) {
    if (this.disposed) return Promise.reject(new FileTransferError('ABORTED', 'transfer manager is disposed'))
    try {
      throwIfAborted(externalSignal)
    } catch (error) {
      return Promise.reject(error)
    }
    let queue = this.queues.get(serial)
    if (!queue) {
      queue = new DeviceQueue()
      this.queues.set(serial, queue)
    }
    return new Promise((resolve, reject) => {
      const job = {
        task,
        controller: new AbortController(),
        resolve,
        reject,
        onAbort: null,
      }
      const onAbort = () => {
        job.controller.abort()
        if (queue.items.includes(job)) {
          queue.items.splice(queue.items.indexOf(job), 1)
          this.jobs.delete(job)
          externalSignal?.removeEventListener('abort', onAbort)
          reject(new FileTransferError('ABORTED', 'transfer cancelled'))
        }
      }
      job.onAbort = onAbort
      externalSignal?.addEventListener('abort', onAbort, { once: true })
      this.jobs.add(job)
      queue.items.push(job)
      this.#pump(serial, queue)
      const cleanup = () => {
        externalSignal?.removeEventListener('abort', onAbort)
        this.jobs.delete(job)
      }
      // resolve/reject wrappers remove listeners even when the task throws.
      const originalResolve = job.resolve
      const originalReject = job.reject
      job.resolve = value => { cleanup(); originalResolve(value) }
      job.reject = error => { cleanup(); originalReject(error) }
    })
  }

  #pump(serial, queue) {
    if (queue.running) return
    const job = queue.items.shift()
    if (!job) {
      this.queues.delete(serial)
      return
    }
    queue.running = true
    Promise.resolve()
      .then(() => {
        throwIfAborted(job.controller.signal)
        return job.task(job.controller.signal)
      })
      .then(job.resolve, job.reject)
      .finally(() => {
        queue.running = false
        if (queue.items.length > 0) this.#pump(serial, queue)
        else this.queues.delete(serial)
      })
  }

  /** Run an adb push to a remote staging path, verify size and publish it. */
  async #pushHostFile(serial, hostFile, bytes, target, overwrite, signal) {
    if (this.#isAppSerial(serial)) {
      await this.#pushHostFileApp(serial, hostFile, bytes, target, overwrite, signal)
      return
    }
    const tempPath = posix.join(target.parentCanonical, `.dsh-part-${randomBytes(6).toString('hex')}`)
    let published = false
    try {
      const pushed = await this.#adb(serial, ['push', hostFile, tempPath], { signal, maxBytes: 1024 * 1024 })
      if (pushed.code !== 0) throw classifyAdbFailure(pushed.stderr || pushed.stdout.toString('utf8'))
      const staged = await this.#statRemote(serial, tempPath, signal)
      if (staged.kind !== 'file' || staged.size !== bytes) {
        throw new FileTransferError('ADB_FAILED', `phone received ${staged.size} of ${bytes} bytes; upload was incomplete`)
      }
      const tmpQ = shellQuote(tempPath)
      const dstQ = shellQuote(target.canonical)
      let script
      if (overwrite) {
        script = `mv -f ${tmpQ} ${dstQ} && printf 'moved\\n'`
      } else {
        script = `if [ -e ${dstQ} ] || [ -L ${dstQ} ]; then printf 'exists\\n'; else mv ${tmpQ} ${dstQ} && printf 'moved\\n'; fi`
      }
      const renameResult = await this.#execOut(serial, script, { signal, maxBytes: 4096 })
      const marker = renameResult.toString('utf8').trim()
      if (marker === 'exists') throw new FileTransferError('ALREADY_EXISTS', `remote file already exists: ${target.display}`)
      if (marker !== 'moved') throw new FileTransferError('ADB_FAILED', `could not finalize remote file: ${target.display}`)
      published = true
    } finally {
      if (!published) await this.#removeRemote(serial, tempPath)
    }
  }

  /** APP-mode variant of #pushHostFile using chunked files.writeChunk RPCs. */
  async #pushHostFileApp(serial, hostFile, bytes, target, overwrite, signal) {
    const tempPath = posix.join(target.parentCanonical, `.dsh-part-${randomBytes(6).toString('hex')}`)
    let published = false
    let handle = null
    try {
      handle = await open(hostFile, 'r')
      const buffer = Buffer.allocUnsafe(APP_WRITE_CHUNK_BYTES)
      if (bytes === 0) {
        await this.#appFile(signal, () => this.controller.fileWriteChunk(serial, tempPath, 0, ''))
      }
      let offset = 0
      while (offset < bytes) {
        throwIfAborted(signal)
        const want = Math.min(buffer.length, bytes - offset)
        const { bytesRead } = await handle.read(buffer, 0, want, offset)
        if (bytesRead <= 0) {
          throw new FileTransferError('ADB_FAILED', `local upload source ended after ${offset} of ${bytes} bytes`)
        }
        const encoded = buffer.subarray(0, bytesRead).toString('base64')
        await this.#appFile(signal, () => this.controller.fileWriteChunk(serial, tempPath, offset, encoded))
        offset += bytesRead
      }
      await handle.close()
      handle = null
      const staged = await this.#statRemote(serial, tempPath, signal)
      if (staged.kind !== 'file' || staged.size !== bytes) {
        throw new FileTransferError('ADB_FAILED', `phone received ${staged.size} of ${bytes} bytes; upload was incomplete`)
      }
      try {
        const renamed = await this.#appFile(signal, () =>
          this.controller.fileRename(serial, tempPath, target.canonical, overwrite))
        if (renamed?.result !== 'moved') {
          throw new FileTransferError('ADB_FAILED', `could not finalize remote file: ${target.display}`)
        }
      } catch (error) {
        if (error instanceof FileTransferError && error.code === 'ALREADY_EXISTS') {
          throw new FileTransferError('ALREADY_EXISTS', `remote file already exists: ${target.display}`)
        }
        throw error
      }
      published = true
    } finally {
      if (handle !== null) await handle.close().catch(() => {})
      if (!published) await this.#removeRemote(serial, tempPath)
    }
  }

  /** Copy one canonical remote file to a host staging path for either transport. */
  async #pullRemoteFile(serial, remoteCanonical, hostFile, expectedSize, signal) {
    if (!this.#isAppSerial(serial)) {
      const pulled = await this.#adb(serial, ['pull', remoteCanonical, hostFile], {
        signal,
        maxBytes: 1024 * 1024,
      })
      if (pulled.code !== 0) throw classifyAdbFailure(pulled.stderr || pulled.stdout.toString('utf8'))
      return
    }
    let handle = null
    let completed = false
    try {
      handle = await open(hostFile, 'wx', 0o600)
      let offset = 0
      while (offset < expectedSize) {
        throwIfAborted(signal)
        const want = Math.min(APP_READ_CHUNK_BYTES, expectedSize - offset)
        const result = await this.#appFile(signal, () =>
          this.controller.fileRead(serial, remoteCanonical, offset, want))
        const data = result?.binaryData
        if (!Buffer.isBuffer(data) || data.length !== want) {
          throw new FileTransferError('ADB_FAILED', `download chunk at ${offset} was incomplete (${data?.length ?? 0} of ${want} bytes)`)
        }
        const { bytesWritten } = await handle.write(data, 0, data.length, offset)
        if (bytesWritten !== data.length) {
          throw new FileTransferError('ADB_FAILED', `could not write host staging file at ${offset}`)
        }
        offset += data.length
      }
      await handle.close()
      handle = null
      completed = true
    } finally {
      if (handle !== null) await handle.close().catch(() => {})
      if (!completed) await rm(hostFile, { force: true }).catch(() => {})
    }
  }

  /** Best-effort removal of a remote staging path. */
  async #removeRemote(serial, path) {
    if (this.#isAppSerial(serial)) {
      try {
        await this.#appFile(undefined, () => this.controller.fileDelete(serial, path))
      } catch {
        // Staging files are hidden dotfiles; cleanup is best effort.
      }
      return
    }
    try {
      await this.#adb(serial, ['exec-out', `rm -f ${shellQuote(path)}`], { timeoutMs: 10_000, maxBytes: 4096 })
    } catch {
      // Staging files are hidden dotfiles; cleanup is best effort.
    }
  }

  /** Stream a request body into a new private temp file with a byte cap. */
  async #receiveToFile(req, file, maxBytes, signal) {
    let bytes = 0
    const counter = new Transform({
      transform(chunk, _encoding, callback) {
        bytes += chunk.length
        if (bytes > maxBytes) {
          callback(new FileTransferError('TOO_LARGE', `upload exceeds the ${maxBytes} byte transfer limit`))
          return
        }
        callback(null, chunk)
      },
    })
    const write = createWriteStream(file, { flags: 'wx', mode: 0o600 })
    try {
      await pipeline(req, counter, write, { signal })
    } catch (error) {
      write.destroy()
      await rm(file, { force: true }).catch(() => {})
      if (signal?.aborted) throw new FileTransferError('ABORTED', 'transfer cancelled')
      if (error instanceof FileTransferError) throw error
      if (error?.code === 'ERR_STREAM_PREMATURE_CLOSE' || error?.code === 'ECONNRESET' || error?.code === 'ABORT_ERR') {
        throw new FileTransferError('ABORTED', 'upload connection closed before the file was complete')
      }
      throw new FileTransferError('ADB_FAILED', `failed to receive upload: ${String(error?.message ?? error)}`)
    }
    return bytes
  }

  /**
   * List one directory on the active phone.
   * @param {{ path?: string, includeHidden?: boolean }} [request]
   * @param {{ signal?: AbortSignal }} [options]
   */
  async listFiles(request = {}, options = {}) {
    const { signal } = options
    const path = request.path === undefined ? '/sdcard' : request.path
    const includeHidden = request.includeHidden === true
    const device = await this.#resolveDevice(signal)
    const serial = device.serial
    const rootCtx = await this.#resolveRoots(serial, signal)
    const canonicalDir = await this.#resolveDirectory(serial, path, rootCtx, signal)

    const fastScript = `cd ${shellQuote(canonicalDir)} || exit 1; find . -mindepth 1 -maxdepth 1 -printf '%M|%s|%T@|%f\\000'`
    // Older toybox builds may lack -printf: fall back to the per-entry script.
    const fallbackScript = [
      `cd ${shellQuote(canonicalDir)} || exit 1;`,
      "find . -mindepth 1 -maxdepth 1 -exec sh -c '",
      'for f do',
      'if [ -L "$f" ]; then t=l; sz=0; mt=0;',
      'elif [ -d "$f" ]; then t=d; sz=0; mt=$(stat -c %Y "$f" 2>/dev/null || echo 0);',
      'elif [ -f "$f" ]; then t=f; sz=$(stat -c %s "$f" 2>/dev/null || echo 0); mt=$(stat -c %Y "$f" 2>/dev/null || echo 0);',
      'else t=o; sz=0; mt=0; fi;',
      'printf "%s|%s|%s|%s\\000" "$t" "$sz" "$mt" "${f#./}";',
      'done',
      "' sh {} +",
    ].join(' ')
    let parsed
    let helperTruncated = false
    if (this.#isAppSerial(serial)) {
      const result = await this.#appFile(signal, () => this.controller.fileList(serial, canonicalDir, includeHidden))
      helperTruncated = result?.truncated === true
      const items = Array.isArray(result?.entries) ? result.entries : []
      parsed = items.map((entry) => {
        const kind = entry?.kind
        return {
          name: String(entry?.name ?? ''),
          type: kind === 'file' ? 'f' : kind === 'dir' ? 'd' : kind === 'symlink' ? 'l' : 'o',
          size: Number(entry?.size) || 0,
          mtimeMs: Number(entry?.mtimeMs) || 0,
        }
      })
    } else {
      try {
        const output = await this.#execOut(serial, fastScript, { signal, maxBytes: 16 * 1024 * 1024 })
        parsed = parseFindPrintfRecords(output)
      } catch (error) {
        if (error instanceof FileTransferError && error.code === 'ABORTED') throw error
        if (error instanceof FileTransferError && error.code === 'TIMEOUT') throw error
        throwIfAborted(signal)
        const output = await this.#execOut(serial, fallbackScript, { signal, maxBytes: 16 * 1024 * 1024 })
        parsed = parseListRecords(output)
      }
    }
    let entries = parsed
      .filter(entry => includeHidden || !entry.name.startsWith('.'))
      .map(entry => ({
        name: entry.name,
        path: rootCtx.display(posix.join(canonicalDir, entry.name)),
        kind: entry.type === 'f' ? 'file' : entry.type === 'd' ? 'dir' : entry.type === 'l' ? 'symlink' : 'other',
        size: entry.size,
        mtimeMs: entry.mtimeMs,
      }))
    entries.sort((a, b) => {
      if (a.kind === 'dir' && b.kind !== 'dir') return -1
      if (a.kind !== 'dir' && b.kind === 'dir') return 1
      return a.name < b.name ? -1 : a.name > b.name ? 1 : 0
    })
    const truncated = helperTruncated || entries.length > MAX_LIST_ENTRIES
    if (truncated) entries = entries.slice(0, MAX_LIST_ENTRIES)
    const parentCanonical = posix.dirname(canonicalDir)
    const parent = parentCanonical !== canonicalDir && rootCtx.rootFor(parentCanonical)
      ? rootCtx.display(parentCanonical)
      : null
    return {
      ok: true,
      serial,
      transport: device.transport,
      path: rootCtx.display(canonicalDir),
      parent,
      roots: rootCtx.roots.map(root => root.alias),
      entries,
      truncated,
    }
  }

  /**
   * Receive a raw HTTP upload and copy it atomically to the phone.
   * @param {{ req: import('node:http').IncomingMessage, dir: string, name: string, overwrite?: boolean, signal?: AbortSignal }} options
   */
  async uploadFromRequest({ req, dir, name, overwrite = false, signal }) {
    const startedAt = Date.now()
    const safeName = validateUploadName(name)
    const normalizedDir = normalizeRemotePath(dir, { allowRoot: true })
    const maxBytes = this.maxBytes()
    const declared = Number(req.headers?.['content-length'])
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new FileTransferError('TOO_LARGE', `upload exceeds the ${maxBytes} byte transfer limit`)
    }
    const device = await this.#resolveDevice(signal)
    const serial = device.serial
    const rootCtx = await this.#resolveRoots(serial, signal)
    const canonicalDir = await this.#resolveDirectory(serial, normalizedDir, rootCtx, signal)
    const target = {
      canonical: posix.join(canonicalDir, safeName),
      parentCanonical: canonicalDir,
      name: safeName,
      display: rootCtx.display(posix.join(canonicalDir, safeName)),
    }
    if (!rootCtx.rootFor(target.canonical)) {
      throw new FileTransferError('OUTSIDE_ROOTS', `path is outside the allowed file roots: ${target.display}`)
    }
    const existing = await this.#statRemote(serial, target.canonical, signal)
    if (existing.kind === 'symlink') {
      throw new FileTransferError('NOT_FILE', `refusing to overwrite a symbolic link: ${target.display}`)
    }
    if (existing.kind !== 'missing' && existing.kind !== 'file') {
      throw new FileTransferError('NOT_FILE', `target is not a regular file: ${target.display}`)
    }
    if (existing.kind === 'file' && !overwrite) {
      throw new FileTransferError('ALREADY_EXISTS', `remote file already exists: ${target.display}`)
    }

    await this.ensureTempDir()
    const hostTemp = join(this.tempDir, `upload-${randomUUID()}.part`)
    try {
      const bytes = await this.#receiveToFile(req, hostTemp, maxBytes, signal)
      if (declared >= 0 && Number.isFinite(declared) && bytes !== declared) {
        throw new FileTransferError('ADB_FAILED', `upload body ended after ${bytes} of ${declared} bytes`)
      }
      await this.#enqueue(serial, signal, jobSignal =>
        this.#pushHostFile(serial, hostTemp, bytes, target, overwrite, jobSignal))
      return {
        ok: true,
        serial,
        transport: device.transport,
        path: target.display,
        bytes,
        durationMs: Date.now() - startedAt,
      }
    } finally {
      await rm(hostTemp, { force: true }).catch(() => {})
    }
  }

  /**
   * Copy one host file (already validated by the caller) to the phone.
   * @param {{ localPath: string, remotePath: string, overwrite?: boolean, signal?: AbortSignal }} options
   */
  async pushLocalFile({ localPath, remotePath, overwrite = false, signal }) {
    const startedAt = Date.now()
    const normalizedRemote = normalizeRemotePath(remotePath)
    throwIfAborted(signal)
    let hostInfo
    try {
      hostInfo = await lstat(localPath)
    } catch {
      throw new FileTransferError('NOT_FOUND', `local file not found: ${localPath}`)
    }
    if (hostInfo.isSymbolicLink()) throw new FileTransferError('NOT_FILE', `local path is a symbolic link: ${localPath}`)
    if (!hostInfo.isFile()) throw new FileTransferError('NOT_FILE', `local path is not a regular file: ${localPath}`)
    if (hostInfo.size > this.maxBytes()) {
      throw new FileTransferError('TOO_LARGE', `file exceeds the ${this.maxBytes()} byte transfer limit: ${localPath}`)
    }
    const device = await this.#resolveDevice(signal)
    const serial = device.serial
    const rootCtx = await this.#resolveRoots(serial, signal)
    const target = await this.#resolveFileTarget(serial, normalizedRemote, rootCtx, signal)
    const existing = await this.#statRemote(serial, target.canonical, signal)
    if (existing.kind === 'symlink') throw new FileTransferError('NOT_FILE', `refusing to overwrite a symbolic link: ${target.display}`)
    if (existing.kind !== 'missing' && existing.kind !== 'file') {
      throw new FileTransferError('NOT_FILE', `target is not a regular file: ${target.display}`)
    }
    if (existing.kind === 'file' && !overwrite) {
      throw new FileTransferError('ALREADY_EXISTS', `remote file already exists: ${target.display}`)
    }
    await this.#enqueue(serial, signal, jobSignal =>
      this.#pushHostFile(serial, localPath, hostInfo.size, target, overwrite, jobSignal))
    return {
      ok: true,
      serial,
      transport: device.transport,
      path: target.display,
      bytes: hostInfo.size,
      durationMs: Date.now() - startedAt,
    }
  }

  /** Pull one remote file into the private staging directory for HTTP streaming. */
  async pullToTemp({ remotePath, signal }) {
    const device = await this.#resolveDevice(signal)
    const serial = device.serial
    const rootCtx = await this.#resolveRoots(serial, signal)
    const target = await this.#resolveFileTarget(serial, remotePath, rootCtx, signal)
    const remoteInfo = await this.#requireRemoteFile(serial, target, signal)
    await this.ensureTempDir()
    const hostTemp = join(this.tempDir, `download-${randomUUID()}.part`)
    try {
      await this.#enqueue(serial, signal, async jobSignal => {
        await this.#pullRemoteFile(serial, target.canonical, hostTemp, remoteInfo.size, jobSignal)
        const info = await stat(hostTemp).catch(() => null)
        if (!info?.isFile() || info.size !== remoteInfo.size) {
          throw new FileTransferError('ADB_FAILED', `download was incomplete (${info?.size ?? 0} of ${remoteInfo.size} bytes)`)
        }
      })
      throwIfAborted(signal)
    } catch (error) {
      await rm(hostTemp, { force: true }).catch(() => {})
      throw error
    }
    return {
      file: hostTemp,
      name: target.name,
      displayPath: target.display,
      serial,
      transport: device.transport,
      size: remoteInfo.size,
      cleanup: () => rm(hostTemp, { force: true }).catch(() => {}),
    }
  }

  /**
   * Pull one remote file into a host destination with atomic publication.
   * @param {{ remotePath: string, localPath: string, overwrite?: boolean, signal?: AbortSignal }} options
   */
  async pullLocalFile({ remotePath, localPath, overwrite = false, signal }) {
    const startedAt = Date.now()
    const device = await this.#resolveDevice(signal)
    const serial = device.serial
    const rootCtx = await this.#resolveRoots(serial, signal)
    const target = await this.#resolveFileTarget(serial, remotePath, rootCtx, signal)
    const remoteInfo = await this.#requireRemoteFile(serial, target, signal)

    let parentInfo
    try {
      parentInfo = await stat(hostDirname(localPath))
    } catch {
      throw new FileTransferError('NOT_FOUND', `local destination directory not found: ${hostDirname(localPath)}`)
    }
    if (!parentInfo.isDirectory()) {
      throw new FileTransferError('INVALID_PATH', `local destination parent is not a directory: ${hostDirname(localPath)}`)
    }
    const existingHost = await lstat(localPath).catch(() => null)
    if (existingHost?.isSymbolicLink()) {
      throw new FileTransferError('NOT_FILE', `refusing to overwrite a local symbolic link: ${localPath}`)
    }
    if (existingHost && !existingHost.isFile()) {
      throw new FileTransferError('NOT_FILE', `local destination is not a regular file: ${localPath}`)
    }
    if (existingHost && !overwrite) {
      throw new FileTransferError('ALREADY_EXISTS', `local file already exists: ${localPath}`)
    }

    await this.ensureTempDir()
    const hostStage = join(hostDirname(localPath), `.dsh-part-${randomBytes(6).toString('hex')}`)
    let published = false
    try {
      await this.#enqueue(serial, signal, async jobSignal => {
        await this.#pullRemoteFile(serial, target.canonical, hostStage, remoteInfo.size, jobSignal)
        const info = await lstat(hostStage).catch(() => null)
        if (!info?.isFile() || info.size !== remoteInfo.size) {
          throw new FileTransferError('ADB_FAILED', `download was incomplete (${info?.size ?? 0} of ${remoteInfo.size} bytes)`)
        }
        if (!overwrite) {
          try {
            await link(hostStage, localPath)
          } catch (error) {
            if (error?.code === 'EEXIST') {
              throw new FileTransferError('ALREADY_EXISTS', `local file already exists: ${localPath}`)
            }
            if (error?.code === 'EPERM' || error?.code === 'ENOTSUP' || error?.code === 'EXDEV') {
              await copyFile(hostStage, localPath, fsConstants.COPYFILE_EXCL)
            } else {
              throw error
            }
          }
          await unlink(hostStage).catch(() => {})
        } else {
          await rename(hostStage, localPath)
        }
        published = true
      })
      throwIfAborted(signal)
    } finally {
      if (!published) await rm(hostStage, { force: true }).catch(() => {})
    }
    return {
      ok: true,
      serial,
      transport: device.transport,
      path: target.display,
      localPath,
      bytes: remoteInfo.size,
      durationMs: Date.now() - startedAt,
    }
  }
}

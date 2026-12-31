/**
 * Authenticated, outbound device WebSocket connections.
 *
 * A ticket from DevicePairingService authenticates the upgrade. Before doing
 * any work, the device must send `hello` declaring the scopes it accepts
 * locally; the effective grant is the intersection of that list and the Host
 * session grant. The Host sends RPC requests over the same socket and expects
 * one result per request id. No offline commands are buffered.
 * @module dsh-android-control/device-channel
 */

import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { ClientFrameDecoder, acceptWebSocket, websocketFrame } from './ws.js'
import {
  DEVICE_PROTOCOL_VERSION,
  DeviceAuthError,
  intersectScopes,
  normalizeScopes,
} from './device-auth.js'

const DEFAULT_MAX_MESSAGE_BYTES = 256 * 1024
const DEFAULT_HEARTBEAT_MS = 20_000
const DEFAULT_HELLO_TIMEOUT_MS = 10_000
// Method names allow camelCase (e.g. screen.stayAwake); capability names
// must follow the same rule so the device can advertise them in hello.
const CAPABILITY_PATTERN = /^[a-z][A-Za-z0-9._-]{0,47}$/
const METHOD_PATTERN = /^[a-z][a-zA-Z0-9._-]{0,63}$/
const REASON_PATTERN = /^[a-z][a-z0-9-]{0,47}$/
const BACKEND_PATTERN = /^[a-z][a-z0-9-]{0,31}$/
const MAX_CAPABILITIES = 64
const MAX_OPERATION_STATES = 96
const MAX_BACKEND_STATES = 16
const DEVICE_BACKENDS = new Set(['native', 'shizuku'])
const HOST_FEATURES = ['capability-update', 'device-events']
const MAX_PENDING_REQUESTS = 64
const BINARY_MAGIC = 'DSB1'
/** Bidirectional raw byte streams (scrcpy video/audio/control) over the device WS. */
const STREAM_MAGIC = 'DSB2'
const STREAM_HEADER_BYTES = 8
const STREAM_CHUNK_BYTES = 64 * 1024
const MAX_HOST_STREAMS = 8
const STREAM_KINDS = new Set(['video', 'control', 'audio'])
const BINARY_HEADER_BYTES = 13
const MAX_BINARY_BYTES = 16 * 1024 * 1024
const MAX_BINARY_TOTAL_BYTES = 32 * 1024 * 1024
const MAX_BINARY_STREAMS = 32
const MEDIA_TYPE_PATTERN = /^[A-Za-z0-9.+-]{1,32}\/[A-Za-z0-9.+-]{1,64}$/

/** Error raised by the device channel, distinct from HTTP-only auth errors. */
export class DeviceChannelError extends Error {
  /** @param {string} code @param {string} message */
  constructor(code, message) {
    super(message)
    this.name = 'DeviceChannelError'
    this.code = code
  }
}

/**
 * Encode a WebSocket close frame. Reason text is bounded per RFC 6455.
 * @param {number} code
 * @param {string} reason
 */
function closeFrame(code, reason) {
  const text = Buffer.from(String(reason ?? '').slice(0, 120), 'utf8')
  const payload = Buffer.allocUnsafe(2 + text.length)
  payload.writeUInt16BE(code, 0)
  text.copy(payload, 2)
  return websocketFrame(0x8, payload)
}

/** @param {unknown} value */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function normalizeCapabilities(value) {
  if (!Array.isArray(value) || value.length > MAX_CAPABILITIES
    || value.some(item => typeof item !== 'string' || !CAPABILITY_PATTERN.test(item))) {
    return null
  }
  return [...new Set(value)]
}

function normalizeOperationStates(value) {
  if (!isPlainObject(value) || Object.keys(value).length > MAX_OPERATION_STATES) return null
  const result = {}
  for (const [name, raw] of Object.entries(value)) {
    if (!CAPABILITY_PATTERN.test(name) || !isPlainObject(raw)) return null
    if (typeof raw.available !== 'boolean') return null
    const entry = { available: raw.available }
    if (raw.available) {
      if (typeof raw.backend !== 'string' || !DEVICE_BACKENDS.has(raw.backend)) return null
      entry.backend = raw.backend
    } else if (raw.reason !== undefined) {
      if (typeof raw.reason !== 'string' || !REASON_PATTERN.test(raw.reason)) return null
      entry.reason = raw.reason
    }
    result[name] = entry
  }
  return result
}

function normalizeBackendStates(value) {
  if (!isPlainObject(value) || Object.keys(value).length > MAX_BACKEND_STATES) return null
  const result = {}
  for (const [name, state] of Object.entries(value)) {
    if (!BACKEND_PATTERN.test(name) || typeof state !== 'string' || !BACKEND_PATTERN.test(state)) {
      return null
    }
    result[name] = state
  }
  return result
}

function cloneOperationStates(states) {
  if (states === null || states === undefined) return null
  const copy = {}
  for (const [name, state] of Object.entries(states)) copy[name] = { ...state }
  return copy
}

function cloneBackendStates(states) {
  if (states === null || states === undefined) return null
  return { ...states }
}

/** @param {string} reason */
function closeReason(reason) {
  switch (reason) {
    case 'revoked': return 'device grant revoked'
    case 'scopes-changed': return 'device grant changed'
    case 'grant-changed': return 'device grant replaced'
    default: return 'device session ended'
  }
}

/**
 * Socket-like byte stream backed by a device connection. It exposes the
 * EventEmitter + write/destroy surface ScrcpyStream/ScrcpyControl already use,
 * so both protocols can run unchanged over the paired APP WebSocket.
 */
class DeviceByteStream extends EventEmitter {
  /**
   * @param {number} streamId
   * @param {(chunk: Buffer) => boolean} send
   * @param {() => void} closeLocal
   */
  constructor(streamId, send, closeLocal) {
    super()
    this.streamId = streamId
    this.send = send
    this.closeLocal = closeLocal
    this.destroyed = false
    this.writable = true
    /** @type {Buffer[]} */
    this.pendingData = []
  }

  /** @param {Buffer|Uint8Array|string} chunk */
  write(chunk) {
    if (this.destroyed || !this.writable) return false
    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    if (data.length === 0) return true
    if (!this.send(data)) {
      this.destroy(new DeviceChannelError('device-offline', 'device stream is closed'))
      return false
    }
    return true
  }

  /** @param {Buffer|Uint8Array|string} [chunk] */
  end(chunk) {
    if (chunk !== undefined) this.write(chunk)
    this.destroy()
    return this
  }

  /** @param {Error} [error] */
  destroy(error) {
    if (this.destroyed) return this
    this.destroyed = true
    this.writable = false
    this.closeLocal()
    if (error !== undefined) queueMicrotask(() => this.#emitError(error))
    queueMicrotask(() => this.emit('close'))
    return this
  }

  /** @param {Buffer} chunk */
  remoteData(chunk) {
    if (this.destroyed) return
    if (this.listenerCount('data') > 0) this.emit('data', chunk)
    else this.pendingData.push(chunk)
  }

  /** @param {Error|null} error */
  remoteClose(error) {
    if (this.destroyed) return
    this.destroyed = true
    this.writable = false
    if (error !== null) this.#emitError(error)
    queueMicrotask(() => this.emit('close'))
  }

  /** @param {Error} error */
  #emitError(error) {
    if (this.listenerCount('error') > 0) this.emit('error', error)
  }

  /** Socket compatibility for code shared with the TCP path. */
  setNoDelay() {
    return this
  }

  /** Replay chunks that arrived between the open acknowledgement and `on('data')`. */
  on(event, listener) {
    const result = super.on(event, listener)
    if (event === 'data' && this.pendingData.length > 0) {
      const pending = this.pendingData
      this.pendingData = []
      for (const chunk of pending) this.emit('data', chunk)
    }
    return result
  }
}

export class DeviceConnectionHub {
  /**
   * @param {{
   *   pairing: import('./device-pairing.js').DevicePairingService,
   *   logger?: { info?: Function, warn?: Function, error?: Function },
   *   heartbeatMs?: number,
   *   helloTimeoutMs?: number,
   *   maxMessageBytes?: number,
   * }} options
   */
  constructor({ pairing, logger, heartbeatMs = DEFAULT_HEARTBEAT_MS, helloTimeoutMs = DEFAULT_HELLO_TIMEOUT_MS, maxMessageBytes = DEFAULT_MAX_MESSAGE_BYTES }) {
    this.pairing = pairing
    this.logger = logger
    this.heartbeatMs = heartbeatMs
    this.helloTimeoutMs = helloTimeoutMs
    this.maxMessageBytes = maxMessageBytes
    /** @type {Map<string, any>} */
    this.connections = new Map()
    /** @type {Set<(event: { deviceId: string, name: string, data: unknown }) => void>} */
    this.eventListeners = new Set()
    this.unsubscribeInvalidation = pairing.onInvalidated((deviceId, reason) => {
      const connection = this.connections.get(deviceId)
      if (connection !== undefined) connection.shutdown(4003, closeReason(reason))
    })
  }

  /**
   * Subscribe to advisory device events. Event payloads are remote input and
   * must not be treated as trusted authorization facts.
   * @param {(event: { deviceId: string, name: string, data: unknown }) => void} listener
   * @returns {() => void}
   */
  onEvent(listener) {
    if (typeof listener !== 'function') throw new TypeError('listener must be a function')
    this.eventListeners.add(listener)
    return () => this.eventListeners.delete(listener)
  }

  /** @param {string} deviceId */
  isOnline(deviceId) {
    const connection = this.connections.get(deviceId)
    return connection !== undefined && connection.ready === true && connection.closed === false
  }

  /** @param {string} deviceId */
  describe(deviceId) {
    const connection = this.connections.get(deviceId)
    if (connection === undefined || connection.closed || !connection.ready) {
      return { online: false, ready: false }
    }
    return {
      online: true,
      ready: true,
      sessionId: connection.sessionId,
      appVersion: connection.appVersion,
      scopes: [...connection.effectiveScopes],
      capabilities: [...connection.capabilities],
      operationStates: cloneOperationStates(connection.operationStates),
      backendStates: cloneBackendStates(connection.backendStates),
      capabilityVersion: connection.capabilityVersion,
      connectedAt: connection.connectedAt,
    }
  }

  /** Close and forget one device connection. @param {string} deviceId @param {number} [code] @param {string} [reason] */
  disconnect(deviceId, code = 4003, reason = 'disconnected by Host') {
    const connection = this.connections.get(deviceId)
    if (connection !== undefined) connection.shutdown(code, reason)
  }

  /**
   * Send one scoped request to an online device. Rejects without queueing when
   * the device is offline, the connection is still awaiting hello, or the
   * remote end does not accept the requested scope.
   * @param {string} deviceId
   * @param {string} method
   * @param {Record<string, unknown>} params
   * @param {{ scopes?: string[], timeoutMs?: number }} [options]
   */
  request(deviceId, method, params = {}, options = {}) {
    const connection = this.connections.get(deviceId)
    if (connection === undefined || connection.closed || !connection.ready) {
      return Promise.reject(new DeviceChannelError('device-offline', 'APP device is offline'))
    }
    return connection.request(method, params, options)
  }

  /**
   * Open one raw byte stream to the device (used by scrcpy over APP).
   * Resolves after the device has connected its loopback bridge socket.
   * @param {string} deviceId
   * @param {{ scid: string, kind: 'video'|'control'|'audio' }} options
   * @param {{ timeoutMs?: number }} [requestOptions]
   */
  openStream(deviceId, options, requestOptions = {}) {
    const connection = this.connections.get(deviceId)
    if (connection === undefined || connection.closed || !connection.ready) {
      return Promise.reject(new DeviceChannelError('device-offline', 'APP device is offline'))
    }
    return connection.openStream(options, requestOptions)
  }

  /**
   * Attach a socket already authenticated and upgraded by the route handler.
   * A newer connection supersedes an older one for the same device.
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:stream').Duplex} socket
   * @param {{ sessionId: string, deviceId: string, scopes: string[], device: object }} session
   */
  attach(req, socket, session) {
    const pairing = this.pairing
    const logger = this.logger
    const hub = this
    socket.setNoDelay?.(true)

    let closed = false
    let ready = false
    let alive = true
    let appVersion = ''
    let effectiveScopes = []
    let capabilities = []
    let operationStates = null
    let backendStates = null
    let capabilityVersion = 0
    let sequence = 0
    /** @type {Map<string, { resolve: Function, reject: Function, timer: NodeJS.Timeout }>} */
    const pending = new Map()
    /** @type {Map<number, { nextSeq: number, chunks: Buffer[], total: number, final: boolean }>} */
    const binaryStreams = new Map()
    let binaryBytes = 0
    /** @type {Map<number, DeviceByteStream>} */
    const hostStreams = new Map()
    /** @type {Map<number, { resolve: Function, reject: Function, timer: NodeJS.Timeout }>} */
    const pendingStreamOpens = new Map()
    let nextHostStreamId = 1
    const decoder = new ClientFrameDecoder({ maxPayload: this.maxMessageBytes })
    const connection = {
      ready: false,
      closed: false,
      sessionId: session.sessionId,
      deviceId: session.deviceId,
      connectedAt: Date.now(),
      appVersion,
      effectiveScopes,
      capabilities,
      operationStates,
      backendStates,
      capabilityVersion,
      shutdown,
      request,
      openStream,
    }

    const failPending = (code, message) => {
      for (const entry of pending.values()) {
        clearTimeout(entry.timer)
        entry.reject(new DeviceChannelError(code, message))
      }
      pending.clear()
    }

    const sendRaw = (frame) => {
      if (closed || socket.destroyed) return false
      try {
        socket.write(frame)
        return true
      } catch {
        return false
      }
    }

    const sendJson = (message) => {
      if (closed || socket.destroyed) return false
      let text
      try {
        text = JSON.stringify(message)
      } catch {
        return false
      }
      if (Buffer.byteLength(text, 'utf8') > hub.maxMessageBytes) {
        logger?.warn?.('[android-control] device message exceeds frame bound; closing')
        shutdown(4008, 'message too large')
        return false
      }
      return sendRaw(websocketFrame(0x1, text))
    }

    const sendError = (code, message) => {
      sendJson({ type: 'error', code, message: String(message ?? code).slice(0, 300) })
    }

    const sendStreamChunk = (streamId, chunk) => {
      if (closed || socket.destroyed || !hostStreams.has(streamId)) return false
      for (let offset = 0; offset < chunk.length; offset += STREAM_CHUNK_BYTES) {
        const piece = chunk.subarray(offset, Math.min(chunk.length, offset + STREAM_CHUNK_BYTES))
        const frame = Buffer.allocUnsafe(STREAM_HEADER_BYTES + piece.length)
        frame.write(STREAM_MAGIC, 0, 'latin1')
        frame.writeUInt32BE(streamId, 4)
        piece.copy(frame, STREAM_HEADER_BYTES)
        if (!sendRaw(websocketFrame(0x2, frame))) return false
      }
      return true
    }

    const closeHostStream = (streamId) => {
      if (!hostStreams.delete(streamId)) return
      sendJson({ type: 'stream-close', streamId })
    }

    const handleStreamOpened = (message) => {
      const streamId = message.streamId
      if (!Number.isInteger(streamId) || streamId <= 0) {
        sendError('invalid-message', 'stream-opened streamId is invalid')
        return
      }
      const entry = pendingStreamOpens.get(streamId)
      if (entry === undefined) return
      pendingStreamOpens.delete(streamId)
      clearTimeout(entry.timer)
      entry.resolve()
    }

    const handleStreamFailure = (streamId, message) => {
      if (!Number.isInteger(streamId) || streamId <= 0) return
      const entry = pendingStreamOpens.get(streamId)
      if (entry !== undefined) {
        pendingStreamOpens.delete(streamId)
        clearTimeout(entry.timer)
        hostStreams.delete(streamId)
        entry.reject(new DeviceChannelError('stream-failed', message))
        return
      }
      const stream = hostStreams.get(streamId)
      if (stream === undefined) return
      hostStreams.delete(streamId)
      stream.remoteClose(new Error(message))
    }

    const handleStreamClosed = (streamId, message) => {
      if (!Number.isInteger(streamId) || streamId <= 0) return
      const entry = pendingStreamOpens.get(streamId)
      if (entry !== undefined) {
        pendingStreamOpens.delete(streamId)
        clearTimeout(entry.timer)
        hostStreams.delete(streamId)
        entry.reject(new DeviceChannelError('stream-failed', message || 'device stream closed'))
        return
      }
      const stream = hostStreams.get(streamId)
      if (stream === undefined) return
      hostStreams.delete(streamId)
      stream.remoteClose(message === '' ? null : new Error(message))
    }

    /**
     * @param {{ scid: string, kind: 'video'|'control'|'audio' }} options
     * @param {{ timeoutMs?: number }} requestOptions
     */
    function openStream(options, requestOptions = {}) {
      if (!ready || closed) {
        return Promise.reject(new DeviceChannelError('device-offline', 'device is offline'))
      }
      if (!isPlainObject(options) || typeof options.scid !== 'string'
        || !/^[0-9a-f]{8}$/.test(options.scid) || !STREAM_KINDS.has(options.kind)) {
        return Promise.reject(new DeviceChannelError('invalid-stream', 'invalid device stream request'))
      }
      if (hostStreams.size >= MAX_HOST_STREAMS) {
        return Promise.reject(new DeviceChannelError('busy', 'too many open device streams'))
      }
      const streamId = nextHostStreamId
      nextHostStreamId = nextHostStreamId >= 0xffffffff ? 1 : nextHostStreamId + 1
      const timeoutMs = Number.isFinite(requestOptions.timeoutMs)
        ? Math.min(Math.max(requestOptions.timeoutMs, 100), 30_000)
        : 10_000
      const stream = new DeviceByteStream(
        streamId,
        chunk => sendStreamChunk(streamId, chunk),
        () => closeHostStream(streamId),
      )
      hostStreams.set(streamId, stream)
      const opened = new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          if (!pendingStreamOpens.delete(streamId)) return
          hostStreams.delete(streamId)
          stream.remoteClose(null)
          reject(new DeviceChannelError('timeout', 'device stream open timed out'))
        }, timeoutMs)
        timer.unref?.()
        pendingStreamOpens.set(streamId, { resolve, reject, timer })
      })
      if (!sendJson({ type: 'stream-open', streamId, scid: options.scid, kind: options.kind })) {
        const entry = pendingStreamOpens.get(streamId)
        if (entry !== undefined) {
          pendingStreamOpens.delete(streamId)
          clearTimeout(entry.timer)
          entry.reject(new DeviceChannelError('device-offline', 'device is offline'))
        }
        hostStreams.delete(streamId)
        return Promise.reject(new DeviceChannelError('device-offline', 'device is offline'))
      }
      return opened.then(() => stream)
    }

    let helloTimeout = null
    let heartbeat = null

    function stopTimers() {
      if (helloTimeout !== null) {
        clearTimeout(helloTimeout)
        helloTimeout = null
      }
      if (heartbeat !== null) {
        clearInterval(heartbeat)
        heartbeat = null
      }
    }

    function cleanup() {
      if (closed) return
      closed = true
      connection.closed = true
      connection.ready = false
      stopTimers()
      failPending('device-offline', 'device connection closed')
      for (const entry of pendingStreamOpens.values()) {
        clearTimeout(entry.timer)
        entry.reject(new DeviceChannelError('device-offline', 'device connection closed'))
      }
      pendingStreamOpens.clear()
      for (const stream of hostStreams.values()) {
        stream.remoteClose(new Error('device connection closed'))
      }
      hostStreams.clear()
      binaryStreams.clear()
      binaryBytes = 0
      if (hub.connections.get(session.deviceId) === connection) hub.connections.delete(session.deviceId)
      logger?.info?.(`[android-control] app device disconnected: ${session.deviceId}`)
    }

    function shutdown(code, reason) {
      if (closed) return
      try {
        if (!socket.destroyed) socket.write(closeFrame(code, reason))
      } catch {
        // The transport is going away.
      }
      cleanup()
      try {
        socket.end()
      } catch {
        // Already ended.
      }
      const timer = setTimeout(() => {
        if (!socket.destroyed) socket.destroy()
      }, 1_000)
      timer.unref?.()
    }

    function request(method, params = {}, options = {}) {
      if (!ready || closed) return Promise.reject(new DeviceChannelError('device-offline', 'device is offline'))
      if (typeof method !== 'string' || !METHOD_PATTERN.test(method)) {
        return Promise.reject(new DeviceChannelError('invalid-method', 'invalid device method'))
      }
      if (!isPlainObject(params)) {
        return Promise.reject(new DeviceChannelError('invalid-params', 'device params must be an object'))
      }
      let required
      try {
        required = normalizeScopes(options.scopes ?? [], { allowEmpty: true })
      } catch {
        return Promise.reject(new DeviceChannelError('invalid-scopes', 'invalid required scopes'))
      }
      if (required.some(scope => !effectiveScopes.includes(scope))) {
        return Promise.reject(new DeviceChannelError('missing-scope', 'device grant does not include the required scope'))
      }
      if (pending.size >= MAX_PENDING_REQUESTS) {
        return Promise.reject(new DeviceChannelError('busy', 'too many pending device requests'))
      }
      const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
        ? Math.min(Math.max(options.timeoutMs, 100), 120_000)
        : 30_000
      sequence += 1
      const id = `${session.sessionId}:${sequence}`
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          if (!pending.delete(id)) return
          reject(new DeviceChannelError('timeout', `device request timed out after ${timeoutMs} ms`))
        }, timeoutMs)
        timer.unref?.()
        pending.set(id, { resolve, reject, timer })
        const sent = sendJson({ type: 'rpc', id, method, params, timeoutMs })
        if (!sent) {
          clearTimeout(timer)
          pending.delete(id)
          reject(new DeviceChannelError('device-offline', 'device is offline'))
        }
      })
    }

    const handleHello = (message) => {
      if (ready) {
        sendError('protocol-error', 'hello was already received')
        shutdown(4008, 'duplicate hello')
        return
      }
      if (message.protocolVersion !== DEVICE_PROTOCOL_VERSION) {
        sendError('protocol-version', 'unsupported protocol version')
        shutdown(4002, 'unsupported protocol version')
        return
      }
      if (typeof message.appVersion !== 'string' || message.appVersion.length > 40) {
        sendError('invalid-hello', 'appVersion is required')
        shutdown(4008, 'invalid hello')
        return
      }
      let localScopes
      try {
        localScopes = normalizeScopes(message.scopes, { allowEmpty: true })
      } catch {
        sendError('invalid-hello', 'scopes are invalid')
        shutdown(4008, 'invalid hello')
        return
      }
      const normalizedCapabilities = message.capabilities === undefined
        ? [] : normalizeCapabilities(message.capabilities)
      if (normalizedCapabilities === null) {
        sendError('invalid-hello', 'capabilities are invalid')
        shutdown(4008, 'invalid hello')
        return
      }
      let normalizedOperationStates = null
      if (message.operationStates !== undefined) {
        normalizedOperationStates = normalizeOperationStates(message.operationStates)
        if (normalizedOperationStates === null) {
          sendError('invalid-hello', 'operationStates are invalid')
          shutdown(4008, 'invalid hello')
          return
        }
      }
      let normalizedBackendStates = null
      if (message.backendStates !== undefined) {
        normalizedBackendStates = normalizeBackendStates(message.backendStates)
        if (normalizedBackendStates === null) {
          sendError('invalid-hello', 'backendStates are invalid')
          shutdown(4008, 'invalid hello')
          return
        }
      }
      if ((normalizedOperationStates === null) !== (normalizedBackendStates === null)) {
        sendError('invalid-hello', 'capability status fields must be sent together')
        shutdown(4008, 'invalid hello')
        return
      }
      const intersection = intersectScopes(session.scopes, localScopes)
      if (intersection.length === 0) {
        sendError('no-scopes', 'no scopes were accepted locally')
        shutdown(4003, 'no accepted scopes')
        return
      }
      appVersion = message.appVersion
      effectiveScopes = intersection
      capabilities = normalizedCapabilities
      operationStates = normalizedOperationStates
      backendStates = normalizedBackendStates
      capabilityVersion = operationStates === null ? 0 : ++capabilityVersion
      connection.appVersion = appVersion
      connection.effectiveScopes = effectiveScopes
      connection.capabilities = capabilities
      connection.operationStates = operationStates
      connection.backendStates = backendStates
      connection.capabilityVersion = capabilityVersion
      ready = true
      connection.ready = true
      try {
        pairing.recordConnectedAppVersion(session.deviceId, appVersion)
      } catch (error) {
        logger?.warn?.(`[android-control] could not refresh device app version: ${error?.message ?? error}`)
      }
      if (helloTimeout !== null) {
        clearTimeout(helloTimeout)
        helloTimeout = null
      }
      sendJson({
        type: 'hello-ack',
        protocolVersion: DEVICE_PROTOCOL_VERSION,
        hostId: pairing.hostInfo.hostId,
        sessionId: session.sessionId,
        deviceId: session.deviceId,
        scopes: effectiveScopes,
        hostScopes: [...session.scopes],
        heartbeatMs: hub.heartbeatMs,
        serverTime: Date.now(),
        features: HOST_FEATURES,
      })
      startHeartbeat()
      logger?.info?.(`[android-control] app device connected: ${session.deviceId} (${effectiveScopes.join(',')})`)
    }

    /**
     * Replace the device's advertised capability snapshot after a local
     * permission/Shizuku change. This is advisory metadata only; scopes and
     * device authorization are unchanged.
     */
    const handleCapabilityUpdate = (message) => {
      const nextCapabilities = normalizeCapabilities(message.capabilities)
      const nextStates = normalizeOperationStates(message.operationStates)
      const nextBackends = normalizeBackendStates(message.backendStates)
      if (nextCapabilities === null || nextStates === null || nextBackends === null) {
        sendError('invalid-capability-update', 'capability update is invalid')
        shutdown(4008, 'invalid capability update')
        return
      }
      capabilities = nextCapabilities
      operationStates = nextStates
      backendStates = nextBackends
      capabilityVersion += 1
      connection.capabilities = capabilities
      connection.operationStates = operationStates
      connection.backendStates = backendStates
      connection.capabilityVersion = capabilityVersion
    }

    function startHeartbeat() {
      if (hub.heartbeatMs <= 0 || heartbeat !== null) return
      heartbeat = setInterval(() => {
        if (closed || socket.destroyed) return
        if (!alive) {
          logger?.warn?.(`[android-control] app device heartbeat lost: ${session.deviceId}`)
          socket.destroy()
          return
        }
        alive = false
        sendRaw(websocketFrame(0x9, Buffer.alloc(0)))
      }, hub.heartbeatMs)
      heartbeat.unref?.()
    }

    /**
     * Ingest one chunk of a bounded binary result. Returns an error string
     * for a protocol violation; the caller closes the connection fail-closed.
     */
    const ingestBinary = (payload) => {
      if (payload.length >= STREAM_HEADER_BYTES
        && payload.subarray(0, 4).toString('latin1') === STREAM_MAGIC) {
        if (payload.length <= STREAM_HEADER_BYTES) return 'empty stream chunk'
        const streamId = payload.readUInt32BE(4)
        if (streamId === 0) return 'invalid stream id'
        if (payload.length - STREAM_HEADER_BYTES > 256 * 1024) return 'stream chunk too large'
        const stream = hostStreams.get(streamId)
        if (stream !== undefined && !stream.destroyed) {
          stream.remoteData(Buffer.from(payload.subarray(STREAM_HEADER_BYTES)))
        }
        return null
      }
      if (payload.length <= BINARY_HEADER_BYTES) return 'empty or short binary frame'
      if (payload.subarray(0, 4).toString('latin1') !== BINARY_MAGIC) return 'invalid binary magic'
      const streamId = payload.readUInt32BE(4)
      const sequence = payload.readUInt32BE(8)
      const flags = payload[12]
      if (streamId === 0) return 'invalid binary stream id'
      if ((flags & ~1) !== 0) return 'invalid binary flags'
      const chunk = payload.subarray(BINARY_HEADER_BYTES)
      if (chunk.length === 0) return 'empty binary chunk'
      let state = binaryStreams.get(streamId)
      if (state === undefined) {
        if (binaryStreams.size >= MAX_BINARY_STREAMS) return 'too many binary streams'
        state = { nextSeq: 0, chunks: [], total: 0, final: false }
        binaryStreams.set(streamId, state)
      }
      if (state.final) return 'binary data after final chunk'
      if (sequence !== state.nextSeq) return 'out-of-order binary chunk'
      if (state.total + chunk.length > MAX_BINARY_BYTES) return 'binary result too large'
      if (binaryBytes + chunk.length > MAX_BINARY_TOTAL_BYTES) return 'too many buffered binary bytes'
      state.chunks.push(Buffer.from(chunk))
      state.total += chunk.length
      binaryBytes += chunk.length
      state.nextSeq += 1
      if ((flags & 1) !== 0) state.final = true
      return null
    }

    /** Validate and remove a completed binary result referenced by an RPC result. */
    const consumeBinary = (descriptor) => {
      if (!isPlainObject(descriptor)) throw new Error('binary descriptor is missing')
      const { streamId, length, mediaType, sha256 } = descriptor
      if (!Number.isInteger(streamId) || streamId <= 0 || streamId > 0xffffffff) {
        throw new Error('binary streamId is invalid')
      }
      if (!Number.isInteger(length) || length <= 0 || length > MAX_BINARY_BYTES) {
        throw new Error('binary length is invalid')
      }
      if (typeof mediaType !== 'string' || !MEDIA_TYPE_PATTERN.test(mediaType)) {
        throw new Error('binary mediaType is invalid')
      }
      if (typeof sha256 !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(sha256)) {
        throw new Error('binary digest is invalid')
      }
      const state = binaryStreams.get(streamId)
      if (state === undefined) throw new Error('binary frames are missing')
      binaryStreams.delete(streamId)
      binaryBytes = Math.max(0, binaryBytes - state.total)
      if (!state.final) throw new Error('binary stream is incomplete')
      const data = Buffer.concat(state.chunks, state.total)
      if (data.length !== length) throw new Error('binary length does not match')
      const digest = createHash('sha256').update(data).digest('base64url')
      if (digest !== sha256) throw new Error('binary digest does not match')
      return data
    }

    const handleResult = (message) => {
      if (typeof message.id !== 'string') {
        sendError('invalid-message', 'result id must be a string')
        return
      }
      const entry = pending.get(message.id)
      if (entry === undefined) return
      pending.delete(message.id)
      clearTimeout(entry.timer)
      if (message.ok === true) {
        let result = message.result === undefined ? null : message.result
        if (isPlainObject(result) && result.binary !== undefined) {
          try {
            const data = consumeBinary(result.binary)
            const { binary: ignored, ...metadata } = result
            result = { ...metadata, binaryData: data }
          } catch (error) {
            entry.reject(new DeviceChannelError('invalid-binary', String(error?.message ?? error)))
            return
          }
        }
        entry.resolve(result)
        return
      }
      const code = typeof message.error?.code === 'string' && message.error.code.length <= 64
        ? message.error.code
        : 'device-error'
      const text = typeof message.error?.message === 'string' && message.error.message.length <= 500
        ? message.error.message
        : 'device request failed'
      entry.reject(new DeviceChannelError(code, text))
    }

    const handleJson = (message) => {
      if (!isPlainObject(message) || typeof message.type !== 'string') {
        sendError('invalid-message', 'message must be an object with a string type')
        return
      }
      if (message.type === 'hello') {
        handleHello(message)
        return
      }
      if (!ready) {
        sendError('hello-required', 'send hello before other messages')
        shutdown(4008, 'hello required')
        return
      }
      if (message.type === 'result') {
        handleResult(message)
        return
      }
      if (message.type === 'capability-update') {
        handleCapabilityUpdate(message)
        return
      }
      if (message.type === 'stream-opened') {
        handleStreamOpened(message)
        return
      }
      if (message.type === 'stream-error') {
        const text = typeof message.error === 'string' && message.error.length <= 500
          ? message.error
          : 'device stream failed'
        handleStreamFailure(message.streamId, text)
        return
      }
      if (message.type === 'stream-close') {
        const text = typeof message.error === 'string' && message.error.length > 0
          ? message.error.slice(0, 500)
          : ''
        handleStreamClosed(message.streamId, text)
        return
      }
      if (message.type === 'ping') {
        const reply = { type: 'pong', serverTime: Date.now() }
        if (typeof message.id === 'string' && message.id.length <= 64) reply.id = message.id
        sendJson(reply)
        return
      }
      if (message.type === 'event') {
        if (typeof message.name !== 'string' || !CAPABILITY_PATTERN.test(message.name)
          || (message.data !== undefined && !isPlainObject(message.data))) {
          sendError('invalid-message', 'event is invalid')
          return
        }
        for (const listener of hub.eventListeners) {
          try {
            listener({ deviceId: session.deviceId, name: message.name, data: message.data ?? {} })
          } catch (error) {
            logger?.warn?.(`[android-control] device event listener failed: ${error?.message ?? error}`)
          }
        }
        return
      }
      sendError('unsupported-message', `unsupported message type: ${message.type.slice(0, 64)}`)
    }

    // Replace an older socket before installing the new map entry. The old
    // cleanup compares object identity, so it cannot remove the new one.
    const previous = this.connections.get(session.deviceId)
    this.connections.set(session.deviceId, connection)
    if (previous !== undefined) previous.shutdown(4001, 'superseded by a newer connection')

    helloTimeout = setTimeout(() => {
      if (!ready) shutdown(4008, 'hello timeout')
    }, this.helloTimeoutMs)
    helloTimeout.unref?.()

    socket.on('data', (chunk) => {
      if (closed) return
      alive = true
      let frames
      try {
        frames = decoder.push(chunk)
      } catch (error) {
        logger?.warn?.(`[android-control] device ws protocol error: ${error?.message ?? error}`)
        shutdown(4008, 'invalid websocket frame')
        return
      }
      for (const frame of frames) {
        if (closed) return
        if (frame.opcode === 0x8) {
          sendRaw(websocketFrame(0x8, frame.payload))
          cleanup()
          try {
            socket.end()
          } catch {
            // Already closed.
          }
          return
        }
        if (frame.opcode === 0x9) {
          alive = true
          sendRaw(websocketFrame(0xA, frame.payload))
          continue
        }
        if (frame.opcode === 0xA) {
          alive = true
          continue
        }
        if (frame.opcode === 0x2) {
          const error = ingestBinary(frame.payload)
          if (error !== null) {
            logger?.warn?.(`[android-control] device binary protocol error: ${error}`)
            shutdown(4008, 'invalid binary stream')
            return
          }
          continue
        }
        if (frame.opcode === 0x1) {
          let message
          try {
            message = JSON.parse(frame.payload.toString('utf8'))
          } catch {
            sendError('invalid-json', 'message is not valid JSON')
            continue
          }
          handleJson(message)
        }
      }
    })
    socket.on('close', cleanup)
    socket.on('error', cleanup)
    socket.on('end', () => {
      cleanup()
      if (!socket.destroyed) {
        try {
          socket.end()
        } catch {
          // The peer closed first.
        }
      }
    })
  }

  /** Close every connection and release the pairing subscription. */
  dispose() {
    this.unsubscribeInvalidation()
    for (const connection of [...this.connections.values()]) connection.shutdown(1001, 'Host plugin unloading')
    this.connections.clear()
    this.eventListeners.clear()
  }
}

/**
 * Validate and extract the single-use ticket from an upgrade request. Tickets
 * are accepted only in an Authorization header, never in a URL.
 * @param {import('node:http').IncomingMessage} req
 * @returns {string | null}
 */
export function deviceTicketFromRequest(req) {
  const header = req.headers?.authorization
  if (typeof header !== 'string') return null
  const match = /^DSH-Device\s+([A-Za-z0-9_-]{20,128})$/.exec(header.trim())
  return match === null ? null : match[1]
}

/**
 * Complete the device upgrade after authentication. Kept separate from the
 * DSH route adapter so tests can start the same handler on a plain HTTP server.
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:stream').Duplex} socket
 * @param {string} ticket
 * @param {DeviceConnectionHub} hub
 * @param {import('./device-pairing.js').DevicePairingService} pairing
 */
export function upgradeDeviceSocket(req, socket, ticket, hub, pairing) {
  if (typeof req.headers?.['sec-websocket-key'] !== 'string') {
    socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
    return
  }
  let session
  try {
    session = pairing.consumeSessionTicket(ticket)
  } catch (error) {
    if (!(error instanceof DeviceAuthError)) {
      hub.logger?.warn?.(`[android-control] device upgrade failed: ${error?.message ?? error}`)
    }
    socket.end('HTTP/1.1 401 Unauthorized\r\nCache-Control: no-store\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
    return
  }
  if (!acceptWebSocket(req, socket)) return
  hub.attach(req, socket, session)
}

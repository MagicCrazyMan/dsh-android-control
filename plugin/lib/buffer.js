/**
 * Headless video frame buffer for fast agent screenshots.
 *
 * A synthetic viewer keeps the shared scrcpy H.264 stream alive without a
 * browser. The listener retains only the newest key frame plus its following
 * delta packets (the current GOP) and the SPS/PPS config packet. A screenshot
 * decodes that GOP on demand with ffmpeg, so a static screen costs no repeated
 * phone capture and no persistent software decoder process.
 * @module dsh-android-control/buffer
 */

import { spawn } from 'node:child_process'
import { normalizeExecutablePath } from './executables.js'
import { PACKET_FLAG_CONFIG, PACKET_FLAG_KEY } from './scrcpy.js'

export const DEFAULT_TTL_SECONDS = 120
const MIN_TTL_SECONDS = 10
const MAX_TTL_SECONDS = 600
const READY_TIMEOUT_MS = 15_000
const DECODE_TIMEOUT_MS = 10_000
const MAX_GOP_BYTES = 6 * 1024 * 1024
const MAX_GOP_FRAMES = 600
const MAX_JPEG_BYTES = 32 * 1024 * 1024

/** @param {number} ms */
function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/** @param {unknown} value @param {string} name */
function abortError(name) {
  const error = new Error(`${name} aborted`)
  error.name = 'AbortError'
  return error
}

/** @param {number} value @param {number} fallback */
export function normalizeTtlSeconds(value, fallback = DEFAULT_TTL_SECONDS) {
  if (!Number.isFinite(value)) return fallback
  return Math.min(MAX_TTL_SECONDS, Math.max(MIN_TTL_SECONDS, Math.round(value)))
}

/**
 * Read the frame size from a JPEG's SOF marker.
 * @param {Buffer} buffer
 * @returns {{ width: number, height: number }|null}
 */
export function jpegDimensions(buffer) {
  if (buffer.length < 4 || buffer[0] !== 0xff || buffer[1] !== 0xd8) return null
  let offset = 2
  while (offset + 9 < buffer.length) {
    if (buffer[offset] !== 0xff) {
      offset += 1
      continue
    }
    const marker = buffer[offset + 1]
    if (marker === 0xd8 || marker === 0xd9) {
      offset += 2
      continue
    }
    const length = buffer.readUInt16BE(offset + 2)
    const isStartOfFrame = marker >= 0xc0 && marker <= 0xcf
      && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc
    if (isStartOfFrame) {
      return { height: buffer.readUInt16BE(offset + 5), width: buffer.readUInt16BE(offset + 7) }
    }
    offset += 2 + length
  }
  return null
}

/**
 * Decode the current H.264 GOP to the last frame as JPEG with one ffmpeg run.
 * @param {{ config: Buffer, frames: readonly Buffer[], width: number, height: number, signal?: AbortSignal, ffmpegPath?: string }} input
 * @returns {Promise<{ data: Buffer, mediaType: 'image/jpeg', width: number, height: number }>}
 */
export function decodeGopWithFfmpeg(input) {
  const { config, frames, width, height, signal } = input
  if (!config || config.length === 0) return Promise.reject(new Error('missing H.264 config packet'))
  if (!Array.isArray(frames) || frames.length === 0) return Promise.reject(new Error('no video frames are buffered'))
  if (signal?.aborted) return Promise.reject(abortError('video frame decode'))
  const ffmpegPath = normalizeExecutablePath(input.ffmpegPath)
    || normalizeExecutablePath(process.env.DSH_FFMPEG)
    || 'ffmpeg'
  const lastIndex = frames.length - 1
  const args = [
    '-hide_banner', '-loglevel', 'error',
    '-f', 'h264', '-i', 'pipe:0',
    '-an',
    '-vf', `select=eq(n\\,${lastIndex})`,
    '-fps_mode', 'passthrough',
    '-frames:v', '1',
    '-f', 'image2pipe', '-vcodec', 'mjpeg', '-q:v', '3',
    'pipe:1',
  ]
  return new Promise((resolve, reject) => {
    let settled = false
    let timedOut = false
    let aborted = false
    let stderr = ''
    let timer = null
    const stdout = []
    let stdoutBytes = 0
    let child
    const finish = (error, value) => {
      if (settled) return
      settled = true
      if (timer !== null) clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      if (error) reject(error)
      else resolve(value)
    }
    const onAbort = () => {
      aborted = true
      child?.kill('SIGKILL')
    }
    try {
      child = spawn(ffmpegPath, args, { stdio: ['pipe', 'pipe', 'pipe'] })
    } catch (error) {
      finish(new Error(`ffmpeg spawn failed: ${String(error?.message ?? error)}`))
      return
    }
    timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGKILL')
    }, DECODE_TIMEOUT_MS)
    timer.unref?.()
    signal?.addEventListener('abort', onAbort, { once: true })
    if (signal?.aborted) onAbort()
    child.on('error', (error) => {
      finish(new Error(`ffmpeg unavailable: ${String(error?.message ?? error)}`))
    })
    child.stdout.on('data', (chunk) => {
      stdoutBytes += chunk.length
      if (stdoutBytes > MAX_JPEG_BYTES) {
        child.kill('SIGKILL')
        finish(new Error('ffmpeg output is larger than expected'))
        return
      }
      stdout.push(chunk)
    })
    child.stderr.on('data', (chunk) => {
      if (stderr.length < 4096) stderr += chunk.toString('utf8')
    })
    child.on('close', (code) => {
      if (timedOut) {
        finish(new Error('ffmpeg decode timed out'))
        return
      }
      if (aborted || signal?.aborted) {
        finish(abortError('video frame decode'))
        return
      }
      if (code !== 0) {
        finish(new Error(`ffmpeg decode failed (exit ${code}): ${stderr.trim().slice(0, 300)}`))
        return
      }
      const data = Buffer.concat(stdout)
      const size = jpegDimensions(data)
      if (!size) {
        finish(new Error(`ffmpeg returned no JPEG frame${stderr.trim() ? `: ${stderr.trim().slice(0, 300)}` : ''}`))
        return
      }
      finish(null, { data, mediaType: 'image/jpeg', width: size.width, height: size.height })
    })
    child.stdin.on('error', () => {})
    child.stdin.end(Buffer.concat([config, ...frames]))
  })
}

/**
 * One headless scrcpy subscriber plus its latest-GOP decode path.
 */
export class StreamBuffer {
  /**
   * @param {{
   *   controller: import('./device.js').AndroidController,
   *   scrcpy: import('./scrcpy.js').ScrcpyStream,
   *   logger?: object,
   *   decodeFrame?: typeof decodeGopWithFfmpeg,
   *   defaultTtlSeconds?: number,
   * }} options
   */
  constructor(options) {
    this.controller = options.controller
    this.scrcpy = options.scrcpy
    this.logger = options.logger
    this.decodeFrame = options.decodeFrame ?? decodeGopWithFfmpeg
    this.defaultTtlSeconds = normalizeTtlSeconds(
      options.defaultTtlSeconds ?? options.controller?.config?.streamTtlSeconds,
      DEFAULT_TTL_SECONDS,
    )
    this.active = false
    this.starting = null
    this.unsubscribe = null
    this.timer = null
    this.ttlMs = this.defaultTtlSeconds * 1000
    this.expiresAt = 0
    this.startedAt = 0
    this.readyAt = 0
    this.serial = null
    this.transport = null
    this.deviceWidth = null
    this.deviceHeight = null
    this.meta = null
    this.configPayload = null
    /** @type {Buffer[]} */
    this.gop = []
    this.gopBytes = 0
    this.lastPacketAt = 0
    this.error = null
  }

  /**
   * Start keeping the stream alive (or refresh an active one).
   * @param {{ ttlSeconds?: number, signal?: AbortSignal }} [options]
   */
  async start(options = {}) {
    if (options.signal?.aborted) throw abortError('video buffer start')
    if (this.starting) return this.starting
    const ttl = Number.isFinite(options.ttlSeconds)
      ? Math.max(0.001, options.ttlSeconds)
      : this.defaultTtlSeconds
    this.starting = this.#start(ttl, options.signal)
    try {
      return await this.starting
    } finally {
      this.starting = null
    }
  }

  async #start(ttlSeconds, signal) {
    if (this.active && this.isReady()) {
      this.#arm(ttlSeconds * 1000)
      return this.info()
    }
    if (this.active) this.stop()
    this.#reset()
    this.active = true
    this.startedAt = Date.now()
    try {
      const device = await this.controller.resolve()
      this.serial = device.serial
      this.transport = device.transport ?? null
      const size = await this.controller.deviceSize(device.serial)
      this.deviceWidth = size.width
      this.deviceHeight = size.height
      if (signal?.aborted) throw abortError('video buffer start')
      this.unsubscribe = this.scrcpy.subscribe(
        event => this.#onEvent(event),
        'h264',
        { audio: false },
      )
      await this.#waitReady(signal)
      this.readyAt = Date.now()
      this.#arm(ttlSeconds * 1000)
      return this.info()
    } catch (error) {
      this.stop()
      throw error
    }
  }

  /** @param {AbortSignal|undefined} signal */
  async #waitReady(signal) {
    const deadline = Date.now() + READY_TIMEOUT_MS
    for (;;) {
      if (signal?.aborted) throw abortError('video buffer start')
      if (!this.active) throw new Error('video buffer stopped while starting')
      if (this.error) throw new Error(`scrcpy stream failed: ${this.error}`)
      if (this.scrcpy?.state === 'error') {
        throw new Error(this.scrcpy.lastError ?? 'scrcpy stream failed')
      }
      const meta = this.#currentMeta()
      if (meta && meta.width > 0 && meta.height > 0 && this.configPayload && this.gop.length > 0) {
        if (!/^avc1\./i.test(meta.codec ?? '')) {
          throw new Error(`unsupported video codec "${meta.codec ?? 'unknown'}" for buffered screenshots; need H.264`)
        }
        return
      }
      if (Date.now() > deadline) throw new Error('timed out waiting for the scrcpy video buffer')
      await sleep(25)
    }
  }

  /** @param {object} event */
  #onEvent(event) {
    if (!this.active) return
    if (event.type === 'meta') {
      this.meta = {
        codec: event.codec ?? '',
        width: event.width ?? 0,
        height: event.height ?? 0,
        description: event.description ?? null,
      }
      this.configPayload = null
      this.gop = []
      this.gopBytes = 0
      this.lastPacketAt = 0
      this.error = null
      return
    }
    if (event.type === 'error') {
      this.error = String(event.message ?? 'scrcpy stream error')
      return
    }
    if (event.type !== 'packet' || !event.payload) return
    let config = event.config === true
    let key = event.key === true
    if (event.header?.length >= 12) {
      const flags = event.header.readBigUInt64BE(0)
      config = config || (flags & PACKET_FLAG_CONFIG) !== 0n
      key = key || (flags & PACKET_FLAG_KEY) !== 0n
    }
    if (config) {
      this.configPayload = Buffer.from(event.payload)
      return
    }
    if (event.payload.length === 0) return
    const payload = Buffer.from(event.payload)
    this.lastPacketAt = Date.now()
    if (key) {
      this.gop = [payload]
      this.gopBytes = payload.length
      return
    }
    if (this.gop.length === 0) return
    if (this.gop.length >= MAX_GOP_FRAMES || this.gopBytes + payload.length > MAX_GOP_BYTES) {
      // The cached GOP can no longer be decoded to the current frame; wait
      // for the next key frame instead of returning an old picture.
      this.gop = []
      this.gopBytes = 0
      return
    }
    this.gop.push(payload)
    this.gopBytes += payload.length
  }

  /** @returns {{ width: number, height: number, codec: string }|null} */
  #currentMeta() {
    const live = this.scrcpy?.meta
    if (live && typeof live.width === 'number' && live.width > 0 && typeof live.height === 'number' && live.height > 0) {
      return live
    }
    return this.meta
  }

  isReady() {
    const meta = this.#currentMeta()
    const streamState = this.scrcpy?.state
    return Boolean(
      this.active
      && !this.error
      && (streamState === undefined || streamState === 'streaming')
      && meta
      && meta.width > 0
      && meta.height > 0
      && /^avc1\./i.test(meta.codec ?? '')
      && this.configPayload
      && this.gop.length > 0,
    )
  }

  /**
   * Decode the current GOP into one JPEG frame.
   * @param {{ signal?: AbortSignal }} [options]
   */
  async capture(options = {}) {
    const { signal } = options
    if (signal?.aborted) throw abortError('video frame capture')
    if (!this.active) throw new Error('video buffer is not active')
    if (this.error) throw new Error(`video stream error: ${this.error}`)
    const streamState = this.scrcpy?.state
    if (streamState !== undefined && streamState !== 'streaming') {
      throw new Error(`video stream is ${streamState}`)
    }
    const state = this.controller?.state
    const hostSerial = state?.appDeviceId ? `app:${state.appDeviceId}` : state?.serial
    if (this.serial && hostSerial && hostSerial !== this.serial) {
      throw new Error('active device changed since the video buffer started')
    }
    const meta = this.#currentMeta()
    if (!meta || meta.width <= 0 || meta.height <= 0) throw new Error('video metadata is unavailable')
    if (!/^avc1\./i.test(meta.codec ?? '')) {
      throw new Error(`unsupported video codec "${meta.codec ?? 'unknown'}" for buffered screenshots`)
    }
    if (!this.configPayload) throw new Error('video codec configuration is unavailable')
    if (this.gop.length === 0) throw new Error('no decodable video frame is buffered')
    const frames = this.gop.slice()
    const frameAgeMs = this.lastPacketAt > 0 ? Math.max(0, Date.now() - this.lastPacketAt) : null
    const frame = await this.decodeFrame({
      config: this.configPayload,
      frames,
      width: meta.width,
      height: meta.height,
      signal,
      ffmpegPath: this.controller?.config?.ffmpegPath,
    })
    if (!frame?.data || frame.data.length === 0) throw new Error('video frame decoder returned no image')
    this.touch()
    return {
      data: frame.data,
      mediaType: frame.mediaType ?? 'image/jpeg',
      width: frame.width ?? meta.width,
      height: frame.height ?? meta.height,
      deviceWidth: this.deviceWidth ?? meta.width,
      deviceHeight: this.deviceHeight ?? meta.height,
      serial: this.serial,
      transport: this.transport,
      frameAgeMs,
      gopFrames: frames.length,
    }
  }

  touch() {
    if (this.active) this.#arm(this.ttlMs)
  }

  /** @param {number} ttlMs */
  #arm(ttlMs) {
    if (this.timer) clearTimeout(this.timer)
    this.ttlMs = ttlMs
    this.expiresAt = Date.now() + ttlMs
    this.timer = setTimeout(() => {
      this.timer = null
      this.stop()
    }, ttlMs)
    this.timer.unref?.()
  }

  stop() {
    this.active = false
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    this.expiresAt = 0
    const unsubscribe = this.unsubscribe
    this.unsubscribe = null
    if (unsubscribe) {
      try {
        unsubscribe()
      } catch {
        // The stream may already be stopping.
      }
    }
    this.#reset()
    return this.info()
  }

  dispose() {
    this.stop()
  }

  #reset() {
    this.serial = null
    this.transport = null
    this.deviceWidth = null
    this.deviceHeight = null
    this.meta = null
    this.configPayload = null
    this.gop = []
    this.gopBytes = 0
    this.lastPacketAt = 0
    this.error = null
    this.startedAt = 0
    this.readyAt = 0
  }

  info() {
    const meta = this.active ? this.#currentMeta() : null
    return {
      active: this.active,
      ready: this.isReady(),
      serial: this.serial,
      transport: this.transport,
      codec: meta?.codec ?? null,
      width: meta?.width ?? null,
      height: meta?.height ?? null,
      deviceWidth: this.deviceWidth,
      deviceHeight: this.deviceHeight,
      gopFrames: this.gop.length,
      gopBytes: this.gopBytes,
      configReady: this.configPayload !== null,
      ttlSeconds: this.active ? Math.round(this.ttlMs / 100) / 10 : null,
      expiresAt: this.active && this.expiresAt ? new Date(this.expiresAt).toISOString() : null,
      lastPacketAgeMs: this.active && this.lastPacketAt > 0 ? Date.now() - this.lastPacketAt : null,
      startupMs: this.startedAt && this.readyAt ? this.readyAt - this.startedAt : null,
      streamState: this.active ? (this.scrcpy?.state ?? 'unknown') : 'inactive',
      lastError: this.error ?? (this.active ? this.scrcpy?.lastError ?? null : null),
    }
  }
}

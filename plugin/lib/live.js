/**
 * In-browser phone mirror: a shared capture loop that turns `screencap` frames
 * into a JPEG stream for the Web UI, plus the coordinate metadata the optional
 * tap endpoint needs.
 *
 * One loop serves every viewer. Encoding prefers the `sharp` binary already
 * installed for the attachment pipeline (in-process, ~15 ms); when it cannot be
 * resolved it falls back to one short ffmpeg process per frame, and finally to
 * raw PNG frames.
 * @module dsh-android-control/live
 */

import { spawn, spawnSync } from 'node:child_process'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** Target cadence of the mirror loop. */
const FRAME_INTERVAL_MS = 400
/** Awake/keyguard check cadence inside the capture loop. */
const AWAKE_CHECK_MS = 4_000
/** JPEG quality for the mirror. */
const JPEG_QUALITY = 60

/** @param {number} ms */
function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/**
 * @param {string} ffmpegPath
 * @returns {boolean} whether an ffmpeg binary can be spawned.
 */
function ffmpegAvailable(ffmpegPath) {
  try {
    return spawnSync(ffmpegPath, ['-version'], { stdio: 'ignore' }).status === 0
  } catch {
    return false
  }
}

/**
 * Read the frame size out of a JPEG's SOF marker.
 * @param {Buffer} buffer
 * @returns {{ width: number, height: number }|null}
 */
function jpegDimensions(buffer) {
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
 * Encode one PNG frame to a smaller JPEG with a short-lived ffmpeg process.
 * @param {Buffer} png
 * @param {number} maxWidth
 * @param {string} ffmpegPath
 * @returns {Promise<{ data: Buffer, mediaType: string }|null>}
 */
function encodeWithFfmpeg(png, maxWidth, ffmpegPath) {
  return new Promise((resolve) => {
    const child = spawn(ffmpegPath, [
      '-hide_banner', '-loglevel', 'error',
      '-f', 'image2pipe', '-i', 'pipe:0',
      '-vf', `scale=${maxWidth}:-2`,
      '-frames:v', '1',
      '-f', 'image2pipe', '-q:v', '5', 'pipe:1',
    ], { stdio: ['pipe', 'pipe', 'ignore'] })
    const chunks = []
    const timer = setTimeout(() => child.kill('SIGKILL'), 4_000)
    child.stdout.on('data', chunk => chunks.push(chunk))
    child.on('error', () => { clearTimeout(timer); resolve(null) })
    child.on('close', (code) => {
      clearTimeout(timer)
      const data = Buffer.concat(chunks)
      if (code !== 0 || data.length === 0) {
        resolve(null)
        return
      }
      const size = jpegDimensions(data)
      resolve({ data, mediaType: 'image/jpeg', width: size?.width ?? 0, height: size?.height ?? 0 })
    })
    child.stdin.on('error', () => {})
    child.stdin.end(png)
  })
}

/** Lazily loaded image encoder shared by every mirror stream. */
class FrameEncoder {
  /**
   * @param {number} maxWidth
   * @param {object} [logger]
   * @param {(() => string)|string} [resolveFfmpegPath]
   */
  constructor(maxWidth, logger, resolveFfmpegPath) {
    this.maxWidth = maxWidth
    this.logger = logger
    this.resolveFfmpegPath = typeof resolveFfmpegPath === 'function'
      ? resolveFfmpegPath
      : () => resolveFfmpegPath || 'ffmpeg'
    this.sharp = null
    this.ffmpeg = false
    this.ffmpegBinary = null
    this.loaded = false
    /** @type {'sharp'|'ffmpeg'|'png'|null} */
    this.mode = null
  }

  /** @returns {string} */
  #currentFfmpegPath() {
    const path = this.resolveFfmpegPath()
    return typeof path === 'string' && path.trim() !== '' ? path.trim() : 'ffmpeg'
  }

  /**
   * Resolve `sharp` through the profile that installs the attachment packages.
   * The host process does not necessarily expose DSH_PROFILE_DIR, so the
   * profiles directory is also discovered from the home directory.
   */
  async #load() {
    if (this.loaded) return
    this.loaded = true
    const { createRequire } = await import('node:module')
    const { readdirSync } = await import('node:fs')
    const anchors = []
    const profileDir = process.env.DSH_PROFILE_DIR?.trim()
    if (profileDir) anchors.push(join(profileDir, 'package.json'))
    const stateHome = process.env.DSH_HOME?.trim() || join(homedir(), '.dsh')
    try {
      for (const name of readdirSync(join(stateHome, 'profiles'))) {
        anchors.push(join(stateHome, 'profiles', name, 'package.json'))
      }
    } catch {
      // No profiles directory: the remaining anchors still apply.
    }
    anchors.push(join(process.cwd(), 'package.json'))
    let lastError
    for (const anchor of anchors) {
      try {
        this.sharp = createRequire(anchor)('sharp')
        break
      } catch (error) {
        lastError = error
      }
      try {
        const attachmentLocal = createRequire(anchor).resolve('@deepseek-ai/dsh-attachment-local')
        this.sharp = createRequire(attachmentLocal)('sharp')
        break
      } catch (error) {
        lastError = error
      }
    }
    if (this.sharp === null) {
      try {
        this.sharp = (await import('sharp')).default
      } catch (error) {
        this.sharp = null
        lastError = error
      }
    }
    if (this.sharp === null) {
      this.ffmpegBinary = this.#currentFfmpegPath()
      this.ffmpeg = ffmpegAvailable(this.ffmpegBinary)
      this.sharpError = String(lastError?.message ?? lastError ?? 'unknown')
      this.logger?.warn?.(this.ffmpeg
        ? `[android-control] sharp unavailable (${this.sharpError}): the mirror encodes JPEG with one ffmpeg process per frame`
        : '[android-control] sharp and ffmpeg unavailable: the mirror streams full-size PNG frames')
    }
    this.mode = this.sharp !== null ? 'sharp' : this.ffmpeg ? 'ffmpeg' : 'png'
  }
  /**
   * @param {Buffer} png
   * @returns {Promise<{ data: Buffer, mediaType: string, width: number, height: number }|null>}
   */
  async encode(png) {
    await this.#load()
    if (this.sharp === null) {
      const ffmpegPath = this.#currentFfmpegPath()
      if (ffmpegPath !== this.ffmpegBinary) {
        this.ffmpegBinary = ffmpegPath
        this.ffmpeg = ffmpegAvailable(ffmpegPath)
        this.mode = this.ffmpeg ? 'ffmpeg' : 'png'
      }
    }
    if (this.sharp !== null) {
      try {
        const result = await this.sharp(png)
          .resize({ width: this.maxWidth, withoutEnlargement: true })
          .jpeg({ quality: JPEG_QUALITY })
          .toBuffer({ resolveWithObject: true })
        return { data: result.data, mediaType: 'image/jpeg', width: result.info.width, height: result.info.height }
      } catch (error) {
        this.logger?.warn?.(`[android-control] mirror encode failed: ${String(error?.message ?? error)}`)
        return null
      }
    }
    if (this.ffmpeg) return encodeWithFfmpeg(png, this.maxWidth, this.ffmpegBinary)
    return { data: png, mediaType: 'image/png', width: 0, height: 0 }
  }
}

/** Shared capture loop and frame broadcaster for the mirror endpoint. */
export class MirrorHub {
  /**
   * @param {import('./device.js').AndroidController} controller
   * @param {{
   *   maxWidth?: number,
   *   intervalMs?: number,
   *   logger?: object,
   *   onFrameMeta?: (meta: object) => void,
   *   onActivityChange?: (serial: string, active: boolean) => void,
   * }} [options]
   */
  constructor(controller, options = {}) {
    this.controller = controller
    this.maxWidth = options.maxWidth ?? 540
    this.intervalMs = options.intervalMs ?? FRAME_INTERVAL_MS
    this.logger = options.logger
    this.encoder = new FrameEncoder(
      this.maxWidth,
      options.logger,
      () => controller?.config?.ffmpegPath || 'ffmpeg',
    )
    /** @type {Set<(frame: object) => void>} */
    this.listeners = new Set()
    /** @type {{ data: Buffer, mediaType: string, width: number, height: number, deviceWidth: number, deviceHeight: number, at: number }|null} */
    this.lastFrame = null
    this.running = false
    this.lastAwakeAt = 0
    this.deviceSerial = null
    this.reportedMeta = false
    this.onFrameMeta = options.onFrameMeta
    this.onActivityChange = typeof options.onActivityChange === 'function'
      ? options.onActivityChange
      : null
    this.activitySerial = null
  }

  /**
   * Add one viewer and make sure the loop runs.
   * @param {(frame: object) => void} listener
   * @returns {() => void} unsubscribe
   */
  subscribe(listener) {
    this.listeners.add(listener)
    if (this.lastFrame) listener(this.lastFrame)
    if (!this.running) {
      this.running = true
      void this.#loop()
    }
    return () => {
      if (!this.listeners.delete(listener)) return
      if (this.listeners.size === 0) this.#reportActivity(null)
    }
  }

  /** @returns {{ width: number, height: number }|null} physical display size of the last frame. */
  deviceSize() {
    return this.lastFrame ? { width: this.lastFrame.deviceWidth, height: this.lastFrame.deviceHeight } : null
  }

  async #loop() {
    try {
      while (this.listeners.size > 0) {
        const started = Date.now()
        try {
          const shot = await this.#capture()
          const encoded = await this.encoder.encode(shot.png)
          if (encoded !== null && this.listeners.size > 0) {
            const frame = {
              ...encoded,
              width: encoded.width || shot.width,
              height: encoded.height || shot.height,
              deviceWidth: shot.width,
              deviceHeight: shot.height,
            }
            this.#broadcast(frame)
            if (!this.reportedMeta) {
              this.reportedMeta = true
              try {
                this.onFrameMeta?.({
                  encoder: this.encoder.mode,
                  ...this.encoder.sharpError ? { sharpError: this.encoder.sharpError } : {},
                  mediaType: frame.mediaType,
                  width: frame.width,
                  height: frame.height,
                  deviceWidth: frame.deviceWidth,
                  deviceHeight: frame.deviceHeight,
                  at: new Date().toISOString(),
                })
              } catch {
                // Diagnostics must never break the stream.
              }
            }
          }
        } catch (error) {
          this.logger?.warn?.(`[android-control] mirror frame failed: ${String(error?.message ?? error)}`)
          await sleep(1_000)
        }
        const wait = this.intervalMs - (Date.now() - started)
        if (wait > 0) await sleep(wait)
      }
    } finally {
      this.running = false
      this.#reportActivity(null)
    }
  }

  /** @returns {Promise<{ png: Buffer, width: number, height: number }>} */
  async #capture() {
    return this.controller.exclusive(async () => {
      const device = await this.controller.resolve()
      this.deviceSerial = device.serial
      // Signal before the first screen.capture RPC so the helper can suppress
      // per-capture screenshot toasts while the image stream is active.
      if (this.listeners.size > 0) this.#reportActivity(device.serial)
      if (Date.now() - this.lastAwakeAt > AWAKE_CHECK_MS) {
        await this.controller.ensureAwake(device.serial)
        this.lastAwakeAt = Date.now()
      }
      return this.controller.capture(device.serial)
    })
  }

  /**
   * Report which device currently owns the image stream to the optional
   * listener. A device switch reports the old serial inactive before the new
   * serial active; null clears the reminder.
   * @param {string|null} serial
   */
  #reportActivity(serial) {
    const next = typeof serial === 'string' && serial !== '' ? serial : null
    const previous = this.activitySerial
    if (previous === next) return
    this.activitySerial = next
    if (this.onActivityChange === null) return
    const notify = (target, active) => {
      try {
        const result = this.onActivityChange(target, active)
        if (result && typeof result.catch === 'function') result.catch(() => {})
      } catch {
        // Activity reminders are advisory and must never break the stream.
      }
    }
    if (previous !== null) notify(previous, false)
    if (next !== null) notify(next, true)
  }

  /** @param {{ data: Buffer, mediaType: string, width: number, height: number, deviceWidth: number, deviceHeight: number }} frame */
  #broadcast(frame) {
    this.lastFrame = { ...frame, at: Date.now() }
    for (const listener of [...this.listeners]) {
      try {
        listener(this.lastFrame)
      } catch {
        this.listeners.delete(listener)
      }
    }
  }

  /** Stop every viewer and clear the device's image-stream reminder. */
  dispose() {
    this.listeners.clear()
    this.#reportActivity(null)
  }
}

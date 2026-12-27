/**
 * scrcpy-server integration: one low-latency H.264 stream from the phone,
 * shared by every browser viewer.
 *
 * The server jar is pushed to the device and started through `app_process` with
 * `tunnel_forward=true`; a local abstract socket is exposed with
 * `adb forward tcp:0 localabstract:scrcpy_<id>`. The wire format (scrcpy
 * v5.0.1) is: one dummy byte, a 64-byte device name, a 4-byte codec id, then
 * 12-byte headers — a session packet (width/height) or a media packet (u64
 * PTS/flags + u32 size + payload).
 * @module dsh-android-control/scrcpy
 */

import { spawn, execFile } from 'node:child_process'
import { appendFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import net from 'node:net'
import { ScrcpyControl } from './control.js'

/** Version of the bundled server jar; must match the asset file name. */
export const SCRCPY_VERSION = '5.0.1'
/** Prefix for the per-session CLASSPATH symlink (the server unlinks it on start). */
const DEVICE_JAR_PREFIX = '/data/local/tmp/dsh-android-control-scrcpy'
/** Symlink used by the one-shot encoder probe (the server unlinks it on exit). */
const DEVICE_JAR_PROBE = '/data/local/tmp/dsh-android-control-scrcpy-probe.jar'
/** Stable copy the symlink points at, so every run does not re-push 700 KB. */
const DEVICE_JAR_CACHE = '/data/local/tmp/dsh-android-control-scrcpy-cache.jar'
/** Serialize jar cache checks/pushes across every ScrcpyStream instance in this process. */
/** @type {Map<string, Promise<void>>} */
const jarCacheLocks = new Map()
/** 1 dummy byte + 64-byte device name + 4-byte codec id. */
const DEVICE_NAME_LENGTH = 64
export const PACKET_FLAG_CONFIG = 1n << 62n
export const PACKET_FLAG_KEY = 1n << 61n
const PTS_MASK = PACKET_FLAG_KEY - 1n
/** Audio codec ids advertised by the scrcpy server (big-endian FourCC). */
const AUDIO_CODEC_IDS = new Map([[0x6f707573, 'opus']])
/** Default audio parameters when the encoder does not send an OpusHead config. */
const DEFAULT_AUDIO_META = { codec: 'opus', sampleRate: 48_000, channels: 2, description: null }

/**
 * Map a scrcpy audio codec id to its name, or null when it is not supported
 * (including the 4-byte disabled marker written by the server).
 * @param {number} id
 * @returns {string|null}
 */
export function audioCodecName(id) {
  return AUDIO_CODEC_IDS.get(id) ?? null
}

/**
 * Build the browser-facing audio metadata from an Opus codec config packet.
 * The server's config packet is a standard OpusHead (verified on Android 14),
 * which WebCodecs accepts as the AudioDecoder `description`.
 * @param {Buffer} payload
 * @returns {{ codec: string, sampleRate: number, channels: number, description: Buffer }}
 */
export function audioMetaFromConfig(payload) {
  const meta = { ...DEFAULT_AUDIO_META, description: Buffer.from(payload) }
  if (payload.length >= 19 && payload.subarray(0, 8).toString('latin1') === 'OpusHead') {
    const channels = payload[9]
    if (Number.isInteger(channels) && channels >= 1 && channels <= 8) meta.channels = channels
  }
  return meta
}

/**
 * Incremental parser for the audio socket of scrcpy-server v5.0.1.
 *
 * Unlike the video socket, the audio socket has no dummy byte and no device
 * name: the server writes the 4-byte audio codec id directly (the dummy byte
 * is only sent on the first stream socket, which is video), followed by the
 * usual 12-byte framed packets. Config packets become `meta` events; media
 * packets are emitted as `packet` events.
 */
export class AudioStreamParser {
  constructor() {
    /** @type {'codec'|'packets'|'disabled'} */
    this.stage = 'codec'
    this.buffer = Buffer.alloc(0)
    this.meta = null
  }

  /**
   * Feed a chunk and return all events completed by it.
   * @param {Buffer} chunk
   * @returns {object[]}
   */
  push(chunk) {
    const events = []
    if (this.stage === 'disabled') return events
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk])
    for (;;) {
      if (this.stage === 'codec') {
        if (this.buffer.length < 4) break
        const id = this.buffer.readUInt32BE(0)
        this.buffer = this.buffer.subarray(4)
        const codec = audioCodecName(id)
        if (codec === null) {
          events.push({ type: 'disabled', codecId: id })
          this.stage = 'disabled'
          this.buffer = Buffer.alloc(0)
          break
        }
        events.push({ type: 'codec', codec })
        this.stage = 'packets'
        continue
      }
      if (this.stage !== 'packets') break
      if (this.buffer.length < 12) break
      const header = this.buffer.subarray(0, 12)
      if ((header[0] & 0x80) !== 0) {
        // Session meta (or a resize announcement) has no payload.
        this.buffer = this.buffer.subarray(12)
        continue
      }
      const flags = header.readBigUInt64BE(0)
      const size = header.readUInt32BE(8)
      if (size > 4 * 1024 * 1024) {
        events.push({ type: 'error', message: `audio packet too large (${size})` })
        this.stage = 'disabled'
        this.buffer = Buffer.alloc(0)
        break
      }
      if (this.buffer.length < 12 + size) break
      const payload = Buffer.from(this.buffer.subarray(12, 12 + size))
      const headerCopy = Buffer.from(header)
      this.buffer = this.buffer.subarray(12 + size)
      const config = (flags & PACKET_FLAG_CONFIG) !== 0n
      const key = (flags & PACKET_FLAG_KEY) !== 0n
      const pts = flags & PTS_MASK
      if (config) {
        this.meta = audioMetaFromConfig(payload)
        events.push({ type: 'meta', meta: this.meta })
      } else {
        events.push({ type: 'packet', header: headerCopy, payload, config: false, key, pts })
      }
    }
    return events
  }

  /** Default metadata used when no codec config packet arrived in time. */
  defaultMeta() {
    if (this.meta === null) this.meta = { ...DEFAULT_AUDIO_META }
    return this.meta
  }
}

/** @param {number} ms */
function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/**
 * Run one adb command and resolve with its stdout.
 * @param {string} adbPath
 * @param {string[]} args
 * @param {NodeJS.ProcessEnv} env
 * @param {number} [timeoutMs]
 * @returns {Promise<{ code: number, stdout: string, stderr: string }>}
 */
function exec(adbPath, args, env, timeoutMs = 20_000) {
  return new Promise((resolve) => {
    execFile(adbPath, args, { env, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
      resolve({ code: error === null ? 0 : (typeof error.code === 'number' ? error.code : 1), stdout, stderr })
    })
  })
}

/**
 * Parse the profile/constraint/level triple of the SPS in a config packet.
 * @param {Buffer} payload Annex-B H.264 config (SPS/PPS).
 * @returns {{ codec: string }|null}
 */
export function codecStringFromConfig(payload) {
  // Find a start code followed by NAL type 7 (SPS).
  for (let index = 0; index + 8 < payload.length; index += 1) {
    const longStart = payload[index] === 0 && payload[index + 1] === 0 && payload[index + 2] === 0 && payload[index + 3] === 1
    const shortStart = payload[index] === 0 && payload[index + 1] === 0 && payload[index + 2] === 1
    const headerAt = longStart ? index + 4 : shortStart ? index + 3 : -1
    if (headerAt < 0 || headerAt + 3 >= payload.length) continue
    if ((payload[headerAt] & 0x1f) !== 7) continue
    const profile = payload[headerAt + 1]
    const constraints = payload[headerAt + 2]
    const level = payload[headerAt + 3]
    const hex = (value) => value.toString(16).padStart(2, '0')
    return { codec: `avc1.${hex(profile)}${hex(constraints)}${hex(level)}` }
  }
  return null
}

/**
 * Remove H.264/H.265 emulation prevention bytes (`00 00 03` -> `00 00`).
 * @param {Uint8Array} bytes
 * @returns {Uint8Array}
 */
export function unescapeRbsp(bytes) {
  const output = new Uint8Array(bytes.length)
  let length = 0
  let zeros = 0
  for (let index = 0; index < bytes.length; index += 1) {
    const byte = bytes[index]
    if (zeros >= 2 && byte === 3) {
      zeros = 0
      continue
    }
    output[length] = byte
    length += 1
    zeros = byte === 0 ? zeros + 1 : 0
  }
  return output.subarray(0, length)
}

/**
 * Parse the stdout of `scrcpy-server ... list_encoders=true`.
 * Every video encoder is printed as
 * `--video-codec=h265 --video-encoder=NAME (hw|sw)`, so the `(hw)` marker tells
 * hardware encoders from MediaCodec's software fallbacks.
 * @param {string} output
 * @returns {{ ok: boolean, h264: { hardware: boolean, software: boolean }, h265: { hardware: boolean, software: boolean } }}
 */
export function parseEncoderList(output) {
  const result = {
    ok: false,
    h264: { hardware: false, software: false },
    h265: { hardware: false, software: false },
  }
  for (const line of String(output ?? '').split(/\r?\n/)) {
    if (/List of video encoders/i.test(line)) result.ok = true
    const match = /--video-codec=([a-z0-9]+)\s+--video-encoder=(\S+)\s+\((hw|sw)\)/i.exec(line)
    if (match === null) continue
    const codec = match[1].toLowerCase() === 'h265' ? 'h265' : match[1].toLowerCase() === 'h264' ? 'h264' : null
    if (codec === null) continue
    if (match[3].toLowerCase() === 'hw') result[codec].hardware = true
    else result[codec].software = true
  }
  return result
}

/**
 * Build the ISO 14496-15 HEVC codec string (`hev1.PPCCLL...`) from the SPS in
 * an Annex-B config packet. WebCodecs uses it to select a decoder.
 * @param {Buffer} payload
 * @returns {string|null}
 */
export function hevcCodecString(payload) {
  for (let index = 0; index + 8 < payload.length; index += 1) {
    const longStart = payload[index] === 0 && payload[index + 1] === 0 && payload[index + 2] === 0 && payload[index + 3] === 1
    const shortStart = payload[index] === 0 && payload[index + 1] === 0 && payload[index + 2] === 1
    const headerAt = longStart ? index + 4 : shortStart ? index + 3 : -1
    if (headerAt < 0 || headerAt + 2 >= payload.length) continue
    const type = (payload[headerAt] >> 1) & 0x3f
    if (type !== 33) continue // SPS_NUT
    // Unescape before reading: the profile_tier_level may contain `00 00 03`.
    const body = unescapeRbsp(payload.subarray(headerAt + 2, Math.min(payload.length, headerAt + 2 + 64)))
    if (body.length < 13) continue
    const profileByte = body[1]
    const profileSpace = ['', 'A', 'B', 'C'][(profileByte >> 6) & 0x03]
    const tier = ((profileByte >> 5) & 0x01) === 1 ? 'H' : 'L'
    const profileIdc = profileByte & 0x1f
    const compatibility = (body[2] << 24 | body[3] << 16 | body[4] << 8 | body[5]) >>> 0
    const levelIdc = body[12]
    const constraints = body.subarray(6, 12)
    let lastByte = constraints.length - 1
    while (lastByte >= 0 && constraints[lastByte] === 0) lastByte -= 1
    const constraintHex = lastByte < 0
      ? ''
      : Array.from(constraints.subarray(0, lastByte + 1), value => value.toString(16).padStart(2, '0')).join('').toUpperCase()
    const compatibilityHex = compatibility.toString(16).toUpperCase().replace(/0+$/, '') || '0'
    return `hev1.${profileSpace}${profileIdc}.${compatibilityHex}.${tier}${levelIdc}${constraintHex === '' ? '' : `.${constraintHex}`}`
  }
  return null
}

/**
 * Build an HEVCDecoderConfigurationRecord (hvcC) from an Annex-B VPS/SPS/PPS
 * config packet, for platforms whose HEVC decoder wants out-of-band parameter
 * sets (the same reason AVC needs avcC).
 * @param {Uint8Array} payload
 * @returns {Buffer|null}
 */
export function hvcCFromConfig(payload) {
  const units = splitAnnexB(payload)
  const vps = units.find(unit => ((unit[0] >> 1) & 0x3f) === 32)
  const sps = units.find(unit => ((unit[0] >> 1) & 0x3f) === 33)
  const pps = units.find(unit => ((unit[0] >> 1) & 0x3f) === 34)
  if (vps === undefined || sps === undefined || pps === undefined) return null
  const body = unescapeRbsp(sps.subarray(2))
  if (body.length < 13) return null
  const profileByte = body[1]
  const compatibility = (body[2] << 24 | body[3] << 16 | body[4] << 8 | body[5]) >>> 0
  const levelIdc = body[12]
  const parts = [
    Buffer.from([
      1,
      profileByte,
      (compatibility >>> 24) & 0xff,
      (compatibility >>> 16) & 0xff,
      (compatibility >>> 8) & 0xff,
      compatibility & 0xff,
    ]),
    Buffer.from(body.subarray(6, 12)), // general_constraint_indicator_flags (6 bytes)
    Buffer.from([
      levelIdc,
      0xf0, 0x00, // min_spatial_segmentation_idc = 0
      0xfc, // parallelismType = 0
      0xfd, // chromaFormat = 1 (4:2:0)
      0xf8, // bitDepthLumaMinus8 = 0
      0xf8, // bitDepthChromaMinus8 = 0
      0x00, 0x00, // avgFrameRate
      0x0b, // numTemporalLayers=1, lengthSizeMinusOne=3
      3, // numOfArrays
    ]),
  ]
  for (const [type, unit] of [[32, vps], [33, sps], [34, pps]]) {
    parts.push(Buffer.from([0x80 | type, 0x00, 0x01, (unit.length >> 8) & 0xff, unit.length & 0xff]))
    parts.push(Buffer.from(unit))
  }
  return Buffer.concat(parts)
}

/**
 * Split an Annex-B byte stream into NAL units (without start codes).
 * @param {Uint8Array} payload
 * @returns {Uint8Array[]}
 */
export function splitAnnexB(payload) {
  const units = []
  let start = -1
  for (let index = 0; index + 2 < payload.length; index += 1) {
    let next = -1
    if (payload[index] === 0 && payload[index + 1] === 0) {
      if (payload[index + 2] === 1) next = index + 3
      else if (payload[index + 2] === 0 && payload[index + 3] === 1) next = index + 4
    }
    if (next < 0) continue
    if (start >= 0) units.push(payload.subarray(start, index))
    start = next
    index = next - 1
  }
  if (start >= 0 && start < payload.length) units.push(payload.subarray(start))
  return units.filter(unit => unit.length > 0)
}

/**
 * Build an AVCDecoderConfigurationRecord (avcC) from an Annex-B SPS/PPS config
 * packet, so browsers whose AVC decoder is hardware-backed can be configured
 * without relying on in-band parameter sets.
 * @param {Uint8Array} payload
 * @returns {Buffer|null}
 */
export function avcCFromConfig(payload) {
  const units = splitAnnexB(payload)
  const sps = units.find(unit => (unit[0] & 0x1f) === 7)
  const pps = units.find(unit => (unit[0] & 0x1f) === 8)
  if (sps === undefined || pps === undefined || sps.length < 4) return null
  return Buffer.concat([
    Buffer.from([1, sps[1], sps[2], sps[3], 0xff, 0xe1, (sps.length >> 8) & 0xff, sps.length & 0xff]),
    Buffer.from(sps),
    Buffer.from([1, (pps.length >> 8) & 0xff, pps.length & 0xff]),
    Buffer.from(pps),
  ])
}

/**
 * One shared scrcpy video stream.
 *
 * Lifecycle is serialized through `#enqueue` so that stopping a stream and
 * starting the next one never interleave: `adb forward`, the socket and the
 * server process all belong to a per-run `session` object, and a late cleanup
 * can only touch its own session.
 */
export class ScrcpyStream {
  /**
   * @param {import('./device.js').AndroidController} controller
   * @param {{ jarPath: string, logger?: object, maxSize?: number, bitRate?: number, maxFps?: number, codec?: 'h264'|'h265' }} options
   */
  constructor(controller, options) {
    this.controller = controller
    this.jarPath = options.jarPath
    this.logger = options.logger
    /** @type {() => boolean} */
    this.isDebug = options.isDebug ?? (() => false)
    this.maxSize = options.maxSize ?? 1080
    this.bitRate = options.bitRate ?? 8_000_000
    this.maxFps = options.maxFps ?? 60
    /** @type {'h264'|'h265'} */
    this.codec = options.codec === 'h265' ? 'h265' : 'h264'
    /** Whether the next/current scrcpy session requests the audio stream. */
    this.audio = options.audio === true
    /** @type {'idle'|'starting'|'streaming'|'error'} */
    this.state = 'idle'
    /** @type {{ codec: string, width: number, height: number, config: Buffer|null }|null} */
    this.meta = null
    /** @type {Set<{ listener: Function, metaSent: boolean, configSent: boolean, awaitingKey: boolean, helloDone: boolean, audio: boolean, audioMetaSent: boolean, audioErrorSent: boolean }>} */
    this.viewers = new Set()
    this.starting = null
    /** @type {null|object} resources of the current run */
    this.session = null
    this.lifecycle = Promise.resolve()
    this.lastError = null
    /** @type {Map<string, Promise<{ ok: boolean, h264: { hardware: boolean, software: boolean }, h265: { hardware: boolean, software: boolean } }|null>>} */
    this.encoderProbes = new Map()
  }

  /** @returns {ScrcpyControl|null} control channel of the current session */
  get control() {
    return this.session?.control ?? null
  }

  /**
   * List the device's video encoders once per serial and report whether it
   * has a hardware H.265 encoder. Returns null when the probe fails.
   * @returns {Promise<{ ok: boolean, h264: { hardware: boolean, software: boolean }, h265: { hardware: boolean, software: boolean } }|null>}
   */
  async probeEncoders() {
    const device = await this.controller.resolve()
    const serial = device.serial
    if (device.transport === 'app') return null
    const cached = this.encoderProbes.get(serial)
    if (cached !== undefined) return cached
    const probe = this.#runEncoderProbe(serial).then((result) => {
      if (result === null) this.encoderProbes.delete(serial)
      return result
    }, (error) => {
      this.encoderProbes.delete(serial)
      const message = String(error?.message ?? error)
      this.logger?.debug?.(`[android-control] encoder probe failed: ${message}`)
      this.#diag({ event: 'encoder-probe-error', message })
      return null
    })
    this.encoderProbes.set(serial, probe)
    return probe
  }

  /** @param {string} serial */
  async #runEncoderProbe(serial) {
    const adbPath = this.controller.config.adbPath
    const env = process.env
    await this.#ensureJarCache(adbPath, env, serial)
    const link = await exec(adbPath, ['-s', serial, 'shell', `ln -sf ${DEVICE_JAR_CACHE} ${DEVICE_JAR_PROBE}`], env)
    if (link.code !== 0) throw new Error(`could not link scrcpy probe jar: ${link.stderr || link.stdout}`)
    try {
      // list_encoders prints the MediaCodec list and exits before opening any
      // socket; the server still unlinks its CLASSPATH jar on startup.
      const result = await exec(adbPath, [
        '-s', serial, 'shell',
        `CLASSPATH=${DEVICE_JAR_PROBE} app_process / com.genymobile.scrcpy.Server ${SCRCPY_VERSION} list_encoders=true 2>&1`,
      ], env, 15_000)
      const parsed = parseEncoderList(`${result.stdout}\n${result.stderr}`)
      this.#diag({
        event: 'encoder-probe',
        code: result.code,
        ok: parsed.ok,
        h264Hardware: parsed.h264.hardware,
        h265Hardware: parsed.h265.hardware,
      })
      if (!parsed.ok) return null
      return parsed
    } finally {
      await exec(adbPath, ['-s', serial, 'shell', `rm -f ${DEVICE_JAR_PROBE}`], env, 5_000)
    }
  }

  /**
   * Wait until the codec string, dimensions and config packet are all known.
   * @param {number} [timeoutMs]
   * @returns {Promise<{ codec: string, width: number, height: number }>}
   */
  async waitForMeta(timeoutMs = 12_000) {
    const deadline = Date.now() + timeoutMs
    while (this.meta === null || this.meta.config === null) {
      if (this.state === 'error') throw new Error(this.lastError ?? 'scrcpy stream failed')
      if (Date.now() > deadline) throw new Error('timed out waiting for the scrcpy stream')
      await sleep(50)
    }
    return { codec: this.meta.codec, width: this.meta.width, height: this.meta.height }
  }

  /**
   * Add one viewer; starts the stream when the first one arrives.
   * The listener receives `{ type: 'meta', codec, width, height }` once and
   * then `{ type: 'packet', header, payload }` for every video packet
   * (the cached config packet is replayed to late viewers, and media packets
   * only start at the next key frame).
   * @param {(event: object) => void} listener
   * @param {'h264'|'h265'} [codec] desired codec; a single viewer may restart the stream
   * @param {{ audio?: boolean }} [options] request the audio stream; when it is
   *   enabled, listeners also receive `audio-meta`, `audio-packet` and
   *   `audio-error` events.
   * @returns {() => void} unsubscribe
   */
  subscribe(listener, codec = this.codec, options = {}) {
    const requested = codec === 'h265' ? 'h265' : 'h264'
    const requestedAudio = options.audio === true
    this.#diag({ event: 'subscribe', requested, requestedAudio, state: this.state, codec: this.codec, viewers: this.viewers.size + 1 })
    const viewer = {
      listener,
      metaSent: false,
      configSent: false,
      awaitingKey: true,
      helloDone: false,
      audio: requestedAudio,
      audioMetaSent: false,
      audioErrorSent: false,
    }
    this.viewers.add(viewer)
    const sessionAudio = this.session?.audio === true

    if (this.state === 'idle' || this.state === 'error') {
      this.codec = requested
      this.audio = requestedAudio
      void this.#start()
    } else if (this.state === 'streaming' && this.viewers.size === 1 && (this.codec !== requested || sessionAudio !== requestedAudio)) {
      // A single viewer asked for the other codec or to toggle audio: restart
      // instead of serving a stream it cannot decode/does not want to capture.
      this.codec = requested
      this.audio = requestedAudio
      void this.#start()
    } else if (this.state === 'streaming' && this.meta !== null) {
      this.#hello(viewer)
    } else if (this.state === 'starting' && this.viewers.size === 1) {
      if (this.codec !== requested) this.codec = requested
      if (this.audio !== requestedAudio) this.audio = requestedAudio
    }

    return () => {
      this.viewers.delete(viewer)
      if (this.viewers.size === 0) void this.#stop()
    }
  }

  /** @param {{ listener: Function, metaSent: boolean, configSent: boolean }} viewer */
  #hello(viewer) {
    if (this.meta === null || viewer.metaSent) return
    viewer.metaSent = true
    try {
      viewer.listener({
        type: 'meta',
        codec: this.meta.codec,
        width: this.meta.width,
        height: this.meta.height,
        description: this.meta.description ?? null,
      })
      if (this.meta.config !== null && !viewer.configSent) {
        viewer.configSent = true
        const payload = this.meta.config
        const header = Buffer.alloc(12)
        header.writeBigUInt64BE(PACKET_FLAG_CONFIG, 0)
        header.writeUInt32BE(payload.length, 8)
        viewer.listener({ type: 'packet', header, payload })
      }
      // Replay the current GOP: the decoder gets a key frame plus everything
      // needed to reach the live frame instead of waiting for the next IDR.
      const gop = this.session?.gop
      if (viewer.awaitingKey && gop !== null && gop !== undefined && gop.length > 0) {
        for (const packet of gop) viewer.listener(packet)
        viewer.awaitingKey = false
      }
      viewer.helloDone = true
      this.#diag({ event: 'hello', codec: this.meta.codec, description: this.meta.description !== null && this.meta.description !== undefined, gop: gop?.length ?? 0, awaitingKey: viewer.awaitingKey })
      if (viewer.audio) this.#helloAudio(viewer, this.session)
    } catch {
      this.viewers.delete(viewer)
    }
  }

  /**
   * Send or replay audio metadata for one viewer. Called after hello, when
   * audio metadata becomes available, and when audio errors are reported.
   * @param {object} viewer
   * @param {object|null} session
   */
  #helloAudio(viewer, session) {
    if (!viewer.audio || viewer.audioErrorSent || session === null || session === undefined) return
    if (session.audio !== true) {
      this.#emitAudioError(viewer, '当前共享视频流未启用声音')
      return
    }
    if (session.audioError !== null && session.audioError !== undefined) {
      this.#emitAudioError(viewer, session.audioError)
      return
    }
    if (session.audioMeta !== null && session.audioMeta !== undefined && !viewer.audioMetaSent) {
      viewer.audioMetaSent = true
      try {
        viewer.listener({
          type: 'audio-meta',
          codec: session.audioMeta.codec,
          sampleRate: session.audioMeta.sampleRate,
          channels: session.audioMeta.channels,
          description: session.audioMeta.description ?? null,
        })
      } catch {
        this.viewers.delete(viewer)
      }
    }
  }

  /** @param {object} viewer @param {string} message */
  #emitAudioError(viewer, message) {
    if (viewer.audioErrorSent) return
    viewer.audioErrorSent = true
    try {
      viewer.listener({ type: 'audio-error', message })
    } catch {
      this.viewers.delete(viewer)
    }
  }

  /**
   * Publish audio metadata (from the Opus config packet or the fallback
   * timeout) and flush packets held while waiting for it.
   * @param {object} session
   * @param {{ codec: string, sampleRate: number, channels: number, description: Buffer|null }} meta
   */
  #publishAudioMeta(session, meta) {
    if (this.session !== session || session.audioFailed) return
    if (session.audioMetaTimer !== null) {
      clearTimeout(session.audioMetaTimer)
      session.audioMetaTimer = null
    }
    session.audioMeta = meta
    session.audioParser.meta = meta
    this.#diag({ event: 'audio-meta', codec: meta.codec, sampleRate: meta.sampleRate, channels: meta.channels, description: meta.description !== null && meta.description !== undefined })
    for (const viewer of [...this.viewers]) {
      if (viewer.helloDone && viewer.audio) this.#helloAudio(viewer, session)
    }
    const held = session.audioHeld
    session.audioHeld = []
    for (const event of held) this.#publishAudio(session, event)
  }

  /**
   * Forward one audio media packet to every audio-enabled viewer.
   * @param {object} session
   * @param {object} event
   */
  #publishAudio(session, event) {
    if (this.session !== session || session.audioFailed) return
    if (session.audioMeta === null) {
      if (session.audioHeld.length < 32) session.audioHeld.push(event)
      return
    }
    if (!session.audioFirstLogged) {
      session.audioFirstLogged = true
      this.#diag({ event: 'audio-first-packet', pts: String(event.pts), bytes: event.payload.length, key: event.key })
    }
    for (const viewer of [...this.viewers]) {
      if (!viewer.helloDone || !viewer.audio || !viewer.audioMetaSent || viewer.audioErrorSent) continue
      try {
        viewer.listener({ type: 'audio-packet', header: event.header, payload: event.payload, config: false, key: event.key, pts: event.pts })
      } catch {
        this.viewers.delete(viewer)
      }
    }
  }

  /**
   * Mark audio as failed for the current session and inform audio viewers.
   * Video continues normally.
   * @param {object} session
   * @param {string} message
   */
  #failAudio(session, message) {
    if (this.session !== session || session.audioFailed) return
    session.audioFailed = true
    session.audioError = message
    session.audioHeld = []
    if (session.audioMetaTimer !== null) {
      clearTimeout(session.audioMetaTimer)
      session.audioMetaTimer = null
    }
    this.#diag({ event: 'audio-error', message })
    this.logger?.warn?.(`[android-control] scrcpy audio unavailable: ${message}`)
    for (const viewer of [...this.viewers]) {
      if (viewer.audio && viewer.helloDone) this.#emitAudioError(viewer, message)
    }
  }

  /**
   * Serialize lifecycle work (stop/start) so resources never overlap.
   * @param {() => Promise<void>} task
   */
  #enqueue(task) {
    const run = this.lifecycle.then(task, task)
    this.lifecycle = run.then(() => undefined, () => undefined)
    return run
  }

  #start() {
    if (this.starting !== null) return this.starting
    this.state = 'starting'
    this.lastError = null
    const run = this.#enqueue(async () => {
      await this.#stopSession()
      await this.#runSession()
    })
    this.starting = run
      .catch((error) => {
        this.lastError = String(error?.message ?? error)
        this.state = 'error'
        this.logger?.warn?.(`[android-control] scrcpy stream failed: ${this.lastError}`)
        for (const viewer of [...this.viewers]) {
          try {
            viewer.listener({ type: 'error', message: this.lastError })
          } catch {
            this.viewers.delete(viewer)
          }
        }
      })
      .finally(() => {
        this.starting = null
      })
    return this.starting
  }

  #stop() {
    void this.#enqueue(async () => {
      // A viewer may have re-subscribed while this stop was queued.
      if (this.viewers.size > 0) return
      this.state = 'idle'
      await this.#stopSession()
    })
  }

  /** Close the current session (if any) and reset the published state. */
  async #stopSession() {
    const session = this.session
    this.session = null
    this.meta = null
    this.state = 'idle'
    for (const viewer of this.viewers) {
      viewer.metaSent = false
      viewer.configSent = false
      viewer.awaitingKey = true
      viewer.helloDone = false
      viewer.audioMetaSent = false
      viewer.audioErrorSent = false
    }
    if (session === null) return
    await this.#closeSession(session)
  }

  async #runSession() {
    const adbPath = this.controller.config.adbPath
    const env = process.env
    const startedAt = Date.now()
    const phase = () => Date.now() - startedAt
    const device = await this.controller.resolve()
    const serial = device.serial
    const timings = { resolve: phase() }
    this.state = 'starting'
    try {
      await this.controller.ensureAwake(serial)
    } catch {
      // A locked or dozing device still streams; the panel just shows it.
    }
    timings.wake = phase() - timings.resolve
    // The server parses `scid` as hexadecimal and names the abstract socket
    // `scrcpy_%08x`, so the option value must already be hex text.
    const scid = Math.floor(Math.random() * 0x7fffffff).toString(16)
    const socketName = `scrcpy_${scid.padStart(8, '0')}`
    const appMode = device.transport === 'app'
    // Each run gets its own CLASSPATH symlink: scrcpy-server unlinks that path
    // on startup, so two concurrent streams (browser + screenshot buffer) must
    // never share it.
    const jarLink = appMode ? null : `${DEVICE_JAR_PREFIX}-${scid}.jar`
    if (!appMode) {
      await this.#pushJar(adbPath, env, serial, jarLink)
      timings.push = phase() - timings.resolve - timings.wake
    }

    const session = {
      serial,
      scid,
      socketName,
      jarLink,
      appMode,
      appScid: scid.padStart(8, '0'),
      appStarted: false,
      codec: this.codec,
      audio: this.audio === true,
      socket: null,
      audioSocket: null,
      audioParser: null,
      audioCodec: null,
      audioMeta: null,
      audioMetaTimer: null,
      audioHeld: [],
      audioFailed: false,
      audioError: null,
      audioFirstLogged: false,
      server: null,
      port: null,
      buffer: Buffer.alloc(0),
      stage: 'dummy',
      meta: null,
      deviceName: null,
      // The last key frame plus the deltas after it, so a viewer that joins
      // mid-GOP can start decoding immediately instead of waiting for the next
      // key frame (the encoder may not produce one for many seconds).
      gop: null,
      gopBytes: 0,
      mediaFrames: 0,
      keySeen: false,
      nudgeTimers: [],
      controlSocket: null,
      control: null,
    }
    if (session.audio) session.audioParser = new AudioStreamParser()
    this.session = session
    try {
      if (appMode) {
        this.logger?.info?.(`[android-control] starting APP scrcpy bridge (scid=${session.appScid}, ${session.codec}${session.audio ? ', audio=opus' : ''})`)
        if (this.session !== session) throw new Error('stream superseded')
        await this.controller.scrcpyStart(serial, {
          scid: session.appScid,
          codec: session.codec,
          maxSize: this.maxSize,
          maxFps: this.maxFps,
          videoBitRate: this.bitRate,
          audio: session.audio,
        })
        session.appStarted = true
        timings.start = phase()
        await this.#connectApp(session, serial)
        timings.connect = phase() - timings.start
        await this.#handshake(session)
        timings.handshake = phase() - timings.connect - timings.start
      } else {
      this.logger?.info?.(`[android-control] starting scrcpy-server ${SCRCPY_VERSION} (scid=${scid}, ${this.codec}${session.audio ? ', audio=opus' : ''})`)
      session.server = spawn(adbPath, [
        '-s', serial, 'shell',
        `CLASSPATH=${session.jarLink} app_process / com.genymobile.scrcpy.Server ${SCRCPY_VERSION} `
        + `scid=${scid} log_level=info control=true audio=${session.audio ? 'true' : 'false'} `
        // Clipboard text is fetched only by explicit requests. The server
        // does not answer GET_CLIPBOARD while autosync is enabled, and we do
        // not want unsolicited phone clipboard contents on this channel.
        + `clipboard_autosync=false `
        + (session.audio ? 'audio_codec=opus audio_source=output audio_bit_rate=128000 ' : '')
        + `video_codec=${this.codec} `
        + `max_size=${this.maxSize} max_fps=${this.maxFps} video_bit_rate=${this.bitRate} `
        // A short I-frame interval bounds how long a late viewer (or a client
        // that just reconnected) can wait for a decodable key frame.
        // Do not pass `stay_awake=true`: scrcpy implements it by changing
        // Settings.Global.STAY_ON_WHILE_PLUGGED_IN (Developer options → Stay
        // awake while charging) for the lifetime of the stream. The user
        // controls that switch manually from the panel's details view.
        + `tunnel_forward=true send_device_meta=true send_frame_meta=true send_stream_meta=true `
        + `video_codec_options=i-frame-interval=1`,
      ], { env, stdio: ['ignore', 'pipe', 'pipe'] })
      timings.spawn = phase()
      for (const stream of [session.server.stdout, session.server.stderr]) {
        stream.on('data', (chunk) => {
          const text = chunk.toString().trim()
          if (text === '') return
          this.logger?.debug?.(`[scrcpy] ${text}`)
          this.#diag({ event: 'server-log', text: text.slice(0, 300) })
        })
      }

      // Wait until the server has actually bound its abstract socket: adb
      // forward accepts the TCP connection immediately and closes it when the
      // target does not exist yet, which looks like a silent stream.
      let bound = false
      for (let attempt = 0; attempt < 60 && !bound; attempt += 1) {
        if (this.session !== session) throw new Error('stream superseded')
        const probe = await exec(adbPath, ['-s', serial, 'shell', `cat /proc/net/unix | grep -c '@${socketName}'`], env, 5_000)
        bound = Number(probe.stdout.trim()) > 0
        if (!bound) await sleep(100)
      }
      if (!bound) throw new Error(`scrcpy server did not bind @${socketName}`)
      timings.bind = phase() - timings.spawn

      const forward = await exec(adbPath, ['-s', serial, 'forward', 'tcp:0', `localabstract:${socketName}`], env)
      const port = Number(forward.stdout.trim())
      if (!Number.isInteger(port) || port <= 0) {
        throw new Error(`adb forward failed: ${forward.stderr || forward.stdout}`)
      }
      session.port = port
      await this.#connect(session, port)
      timings.connect = phase() - timings.spawn - timings.bind
      // The server accepts video, then audio (when enabled), then control, and
      // does not send the video header until all accepts return, so every
      // connection has to be opened before waiting for the handshake.
      if (session.audio) {
        session.audioSocket = await this.#connectAudio(session, port)
        this.#diag({ event: 'audio-open' })
      }
      session.controlSocket = await this.#connectControl(port)
      await this.#handshake(session)
      timings.handshake = phase() - timings.spawn - timings.bind - timings.connect
      }
      if (this.session !== session) throw new Error('stream superseded')

      // Some encoders (or their first frame after a restart) only produce a key
      // frame once the display changes. If no key frame has arrived shortly
      // after the handshake, nudge the screen with a tiny swipe, up to twice.
      for (const delay of [1500, 4000]) {
        const timer = setTimeout(() => {
          if (this.session !== session || session.keySeen) return
          this.logger?.info?.(`[android-control] no key frame after ${delay}ms, nudging the display`)
          this.#diag({ event: 'nudge', delay })
          if (session.appMode) {
            void this.controller.inputSwipe(serial, 540, 1320, 540, 1248, 60).catch((error) => {
              this.logger?.debug?.(`[android-control] APP nudge failed: ${String(error?.message ?? error)}`)
            })
          } else {
            void exec(adbPath, ['-s', serial, 'shell', 'input swipe 540 1320 540 1248 60'], env, 10_000)
          }
        }, delay)
        timer.unref?.()
        session.nudgeTimers.push(timer)
      }
      session.control = new ScrcpyControl({
        logger: this.logger,
        diag: record => this.#diag(record),
      })
      session.control.attach(session.controlSocket, { width: session.meta.width, height: session.meta.height })
      this.logger?.info?.('[android-control] scrcpy control channel ready')
      this.#diag({ event: 'control-ready', width: session.meta.width, height: session.meta.height })
      this.meta = session.meta
      this.state = 'streaming'
      this.#diag({ event: 'ready', codec: this.codec, audio: session.audio, timings, viewers: this.viewers.size })
      this.logger?.info?.(`[android-control] scrcpy stream ready in ${Date.now() - startedAt}ms ${JSON.stringify(timings)} (${session.meta?.codec} ${session.meta?.width}x${session.meta?.height})`)
      for (const viewer of [...this.viewers]) this.#hello(viewer)
    } catch (error) {
      if (this.session === session) {
        this.session = null
        this.meta = null
      }
      await this.#closeSession(session)
      throw error
    }
  }

  async #ensureJarCache(adbPath, env, serial) {
    let localSize = 0
    try {
      localSize = statSync(this.jarPath).size
    } catch {
      throw new Error(`scrcpy server jar not found at ${this.jarPath}`)
    }
    const key = `${serial}\0${DEVICE_JAR_CACHE}`
    const previous = jarCacheLocks.get(key) ?? Promise.resolve()
    const task = previous.then(async () => {
      // scrcpy-server unlinks its CLASSPATH entry on start, so keep a pristine
      // copy and hand each run a symlink: deleting the link leaves the copy.
      const stat = await exec(adbPath, ['-s', serial, 'shell', `stat -c %s ${DEVICE_JAR_CACHE} 2>/dev/null || echo 0`], env)
      const remoteSize = Number(stat.stdout.trim()) || 0
      if (remoteSize !== localSize) {
        this.logger?.info?.('[android-control] pushing scrcpy-server jar')
        const push = await exec(adbPath, ['-s', serial, 'push', this.jarPath, DEVICE_JAR_CACHE], env, 120_000)
        if (push.code !== 0) throw new Error(`adb push failed: ${push.stderr || push.stdout}`)
      }
    })
    const settled = task.then(() => undefined, () => undefined)
    jarCacheLocks.set(key, settled)
    try {
      await task
    } finally {
      if (jarCacheLocks.get(key) === settled) jarCacheLocks.delete(key)
    }
  }

  async #pushJar(adbPath, env, serial, jarLink) {
    await this.#ensureJarCache(adbPath, env, serial)
    const link = await exec(adbPath, ['-s', serial, 'shell', `ln -sf ${DEVICE_JAR_CACHE} ${jarLink}`], env)
    if (link.code !== 0) throw new Error(`could not link scrcpy jar: ${link.stderr || link.stdout}`)
  }

  /**
   * Open the control socket (second connection to the same forwarded port).
   * @param {number} port
   * @returns {Promise<import('node:net').Socket>}
   */
  async #connectControl(port) {
    let lastError = null
    for (let attempt = 0; attempt < 30; attempt += 1) {
      try {
        return await new Promise((resolve, reject) => {
          const socket = net.connect(port, '127.0.0.1')
          const onError = (error) => { socket.destroy(); reject(error) }
          socket.once('error', onError)
          socket.once('connect', () => {
            socket.off('error', onError)
            resolve(socket)
          })
        })
      } catch (error) {
        lastError = error
        await sleep(100)
      }
    }
    throw new Error(`cannot open scrcpy control socket: ${String(lastError?.message ?? lastError)}`)
  }

  /**
   * Open the audio socket (second connection to the same forwarded port).
   * The server only accepts the control socket after the audio socket, so
   * this must happen before waiting for the video handshake.
   * @param {object} session
   * @param {number} port
   * @returns {Promise<import('node:net').Socket>}
   */
  async #connectAudio(session, port) {
    let lastError = null
    for (let attempt = 0; attempt < 30; attempt += 1) {
      try {
        return await new Promise((resolve, reject) => {
          const socket = net.connect(port, '127.0.0.1')
          const onError = (error) => { socket.destroy(); reject(error) }
          socket.once('error', onError)
          socket.once('connect', () => {
            socket.off('error', onError)
            socket.setNoDelay(true)
            socket.on('data', (chunk) => {
              if (this.session === session) this.#onAudioData(session, chunk)
            })
            socket.on('close', () => {
              if (this.session === session) this.#onAudioClose(session)
            })
            socket.on('error', error => this.logger?.warn?.(`[android-control] scrcpy audio socket: ${String(error?.message ?? error)}`))
            resolve(socket)
          })
        })
      } catch (error) {
        lastError = error
        await sleep(100)
      }
    }
    throw new Error(`cannot open scrcpy audio socket: ${String(lastError?.message ?? lastError)}`)
  }

  async #connect(session, port) {
    let lastError = null
    for (let attempt = 0; attempt < 50; attempt += 1) {
      try {
        await new Promise((resolve, reject) => {
          const socket = net.connect(port, '127.0.0.1')
          const onError = (error) => { socket.destroy(); reject(error) }
          socket.once('error', onError)
          socket.once('connect', () => {
            socket.off('error', onError)
            socket.setNoDelay(true)
            session.socket = socket
            socket.on('data', (chunk) => {
              if (this.session === session) this.#onData(session, chunk)
            })
            socket.on('close', () => {
              if (this.session === session) this.#onClose(session)
            })
            socket.on('error', error => this.logger?.warn?.(`[android-control] scrcpy socket: ${String(error?.message ?? error)}`))
            resolve()
          })
        })
        return
      } catch (error) {
        lastError = error
        await sleep(100)
      }
    }
    throw new Error(`cannot connect to scrcpy server: ${String(lastError?.message ?? lastError)}`)
  }

  /**
   * Open the video then control sockets through the paired APP WebSocket.
   * The server expects video first and does not send its header until the
   * control connection has also been accepted.
   * @param {object} session
   * @param {string} serial
   */
  async #connectApp(session, serial) {
    let video
    let lastError = null
    for (let attempt = 0; attempt < 30; attempt += 1) {
      try {
        if (this.session !== session) throw new Error('stream superseded')
        video = await this.controller.openScrcpyStream(serial, { scid: session.appScid, kind: 'video' })
        break
      } catch (error) {
        lastError = error
        await sleep(100)
      }
    }
    if (video === undefined) {
      throw new Error(`cannot connect APP scrcpy video stream: ${String(lastError?.message ?? lastError)}`)
    }
    video.setNoDelay?.()
    session.socket = video
    video.on('data', (chunk) => {
      if (this.session === session) this.#onData(session, chunk)
    })
    video.on('close', () => {
      if (this.session === session) this.#onClose(session)
    })
    video.on('error', error => this.logger?.warn?.(`[android-control] scrcpy APP video stream: ${String(error?.message ?? error)}`))

    if (session.audio) {
      lastError = null
      let audio
      for (let attempt = 0; attempt < 30; attempt += 1) {
        try {
          if (this.session !== session) throw new Error('stream superseded')
          audio = await this.controller.openScrcpyStream(serial, { scid: session.appScid, kind: 'audio' })
          break
        } catch (error) {
          lastError = error
          await sleep(100)
        }
      }
      if (audio === undefined) {
        throw new Error(`cannot connect APP scrcpy audio stream: ${String(lastError?.message ?? lastError)}`)
      }
      audio.setNoDelay?.()
      session.audioSocket = audio
      audio.on('data', (chunk) => {
        if (this.session === session) this.#onAudioData(session, chunk)
      })
      audio.on('close', () => {
        if (this.session === session) this.#onAudioClose(session)
      })
      audio.on('error', error => this.logger?.warn?.(`[android-control] scrcpy APP audio stream: ${String(error?.message ?? error)}`))
      this.#diag({ event: 'audio-open', transport: 'app' })
    }

    lastError = null
    for (let attempt = 0; attempt < 30; attempt += 1) {
      try {
        if (this.session !== session) throw new Error('stream superseded')
        session.controlSocket = await this.controller.openScrcpyStream(serial, { scid: session.appScid, kind: 'control' })
        return
      } catch (error) {
        lastError = error
        await sleep(100)
      }
    }
    throw new Error(`cannot connect APP scrcpy control stream: ${String(lastError?.message ?? lastError)}`)
  }

  async #handshake(session) {
    const deadline = Date.now() + 10_000
    while (session.meta === null || session.meta.width <= 0 || session.meta.config === null) {
      if (Date.now() > deadline) throw new Error('timed out waiting for the scrcpy video header')
      if (this.session !== session) throw new Error('stream superseded')
      await sleep(50)
    }
  }

  /**
   * Append one diagnostic line to `${stateDir}/stream.log` (best effort).
   * @param {object} record
   */
  #diag(record) {
    if (this.isDebug() !== true) return
    try {
      const stateDir = this.controller.stateDir
      if (typeof stateDir !== 'string') return
      appendFileSync(join(stateDir, 'stream.log'), `${new Date().toISOString()} ${JSON.stringify(record)}\n`)
    } catch {
      // Diagnostics must never affect the stream.
    }
  }

  /** @param {object} session @param {Buffer} chunk */
  #onData(session, chunk) {
    session.buffer = session.buffer.length === 0 ? chunk : Buffer.concat([session.buffer, chunk])
    for (;;) {
      if (session.stage === 'dummy') {
        if (session.buffer.length < 1) return
        session.buffer = session.buffer.subarray(1)
        session.stage = 'name'
        continue
      }
      if (session.stage === 'name') {
        if (session.buffer.length < DEVICE_NAME_LENGTH) return
        session.deviceName = session.buffer.subarray(0, DEVICE_NAME_LENGTH).toString('utf8').replace(/\0+$/, '')
        session.buffer = session.buffer.subarray(DEVICE_NAME_LENGTH)
        session.stage = 'codec'
        continue
      }
      if (session.stage === 'codec') {
        if (session.buffer.length < 4) return
        session.buffer = session.buffer.subarray(4)
        session.stage = 'headers'
        continue
      }
      if (session.buffer.length < 12) return
      const header = session.buffer.subarray(0, 12)
      if ((header[0] & 0x80) !== 0) {
        const width = header.readUInt32BE(4)
        const height = header.readUInt32BE(8)
        session.meta ??= { codec: session.codec === 'h265' ? 'hev1.1.6.L93.B0' : 'avc1.42E01E', width, height, config: null }
        session.meta.width = width
        session.meta.height = height
        session.buffer = session.buffer.subarray(12)
        continue
      }
      const size = header.readUInt32BE(8)
      if (session.buffer.length < 12 + size) return
      const payload = session.buffer.subarray(12, 12 + size)
      const headerCopy = Buffer.from(header)
      session.buffer = session.buffer.subarray(12 + size)
      const flags = headerCopy.readBigUInt64BE(0)
      const event = {
        type: 'packet',
        header: headerCopy,
        payload,
        config: (flags & PACKET_FLAG_CONFIG) !== 0n,
        key: (flags & PACKET_FLAG_KEY) !== 0n,
        pts: flags & PTS_MASK,
      }
      if (!event.config) {
        session.mediaFrames += 1
        if (event.key) session.keySeen = true
        if (event.key) {
          session.gop = []
          session.gopBytes = 0
        }
        if (session.gop !== null && session.gopBytes < 6 * 1024 * 1024) {
          session.gop.push(event)
          session.gopBytes += size
        }
      }
      if (event.config) {
        session.meta ??= { codec: session.codec === 'h265' ? 'hev1.1.6.L93.B0' : 'avc1.42E01E', width: 0, height: 0, config: null }
        session.meta.config = Buffer.from(payload)
        if (session.codec === 'h265') {
          const codec = hevcCodecString(payload)
          if (codec !== null) session.meta.codec = codec
          session.meta.description = hvcCFromConfig(payload)
          if (session.meta.description !== null) {
            // Out-of-band parameter sets are carried by the hvcC record.
            session.meta.codec = session.meta.codec.replace(/^hev1\./, 'hvc1.')
          }
        } else {
          const parsed = codecStringFromConfig(payload)
          if (parsed !== null) session.meta.codec = parsed.codec
          session.meta.description = avcCFromConfig(payload)
        }
      }
      this.#publish(session, event)
    }
  }

  /**
   * @param {object} session
   * @param {Buffer} header 12-byte scrcpy header.
   * @param {Buffer} payload encoded frame.
   */
  #publish(session, event) {
    if (this.session !== session) return
    for (const viewer of [...this.viewers]) {
      // Meta and parameter sets must reach the viewer before any media packet,
      // otherwise a decoder receives a key frame it cannot parse yet.
      if (!viewer.helloDone) continue
      // A decoder configured from a cached SPS/PPS still needs a key frame
      // before any delta: drop everything until the next IDR.
      if (viewer.awaitingKey) {
        if (!event.key) continue
        viewer.awaitingKey = false
        this.#diag({ event: 'first-key', viewers: this.viewers.size, bytes: event.payload.length })
      }
      try {
        viewer.listener(event)
        viewer.receivedPackets = true
        if (event.config) viewer.configSent = true
      } catch {
        this.viewers.delete(viewer)
      }
    }
  }

  /**
   * Consume events from the scrcpy audio socket.
   * @param {object} session
   * @param {Buffer} chunk
   */
  #onAudioData(session, chunk) {
    if (session.audioParser === null || session.audioFailed) return
    for (const event of session.audioParser.push(chunk)) {
      if (session.audioFailed) return
      if (event.type === 'codec') {
        session.audioCodec = event.codec
        this.#diag({ event: 'audio-codec', codec: event.codec })
        if (session.audioMeta === null && session.audioMetaTimer === null) {
          // Normally the OpusHead config packet arrives first; if an encoder
          // never sends one, fall back to 48 kHz stereo Opus after 500 ms.
          const timer = setTimeout(() => {
            if (this.session !== session || session.audioFailed || session.audioMeta !== null) return
            this.#publishAudioMeta(session, session.audioParser.defaultMeta())
          }, 500)
          timer.unref?.()
          session.audioMetaTimer = timer
        }
      } else if (event.type === 'meta') {
        this.#publishAudioMeta(session, event.meta)
      } else if (event.type === 'packet') {
        this.#publishAudio(session, event)
      } else if (event.type === 'disabled') {
        const message = event.codecId <= 1
          ? '手机不支持音频采集或系统已禁用音频'
          : `不支持的音频编码（0x${event.codecId.toString(16).padStart(8, '0')}）`
        this.#failAudio(session, message)
      } else if (event.type === 'error') {
        this.#failAudio(session, event.message)
      }
    }
  }

  /** @param {object} session */
  #onAudioClose(session) {
    if (this.session !== session) return
    this.#failAudio(session, '音频流已断开')
  }

  /** @param {object} session */
  #onClose(session) {
    if (this.session !== session) return
    this.logger?.warn?.('[android-control] scrcpy stream closed')
    this.session = null
    this.meta = null
    void this.#closeSession(session)
    if (this.viewers.size > 0) {
      // The server died while somebody was watching: restart instead of
      // leaving the panel on a dead stream.
      this.state = 'idle'
      this.logger?.info?.('[android-control] restarting scrcpy stream for connected viewers')
      void this.#start()
      return
    }
    this.state = 'error'
  }

  /** @param {object} session */
  async #closeSession(session) {
    for (const timer of session.nudgeTimers ?? []) clearTimeout(timer)
    session.nudgeTimers = []
    if (session.audioMetaTimer !== null && session.audioMetaTimer !== undefined) clearTimeout(session.audioMetaTimer)
    session.audioMetaTimer = null
    session.audioHeld = []
    if (session.audioSocket !== null && session.audioSocket !== undefined) {
      session.audioSocket.removeAllListeners('data')
      session.audioSocket.removeAllListeners('close')
      session.audioSocket.destroy()
      session.audioSocket = null
    }
    if (session.control !== null && session.control !== undefined) session.control.detach()
    session.control = null
    if (session.controlSocket !== null && session.controlSocket !== undefined) {
      session.controlSocket.destroy()
      session.controlSocket = null
    }
    const adbPath = this.controller.config.adbPath
    const serial = session.serial ?? this.controller.state.serial
    if (session.socket !== null) {
      session.socket.removeAllListeners('data')
      session.socket.removeAllListeners('close')
      session.socket.destroy()
      session.socket = null
    }
    if (session.appMode === true && session.appStarted === true && serial) {
      session.appStarted = false
      try {
        await this.controller.scrcpyStop(serial, session.appScid)
      } catch (error) {
        this.logger?.debug?.(`[android-control] APP scrcpy stop failed: ${String(error?.message ?? error)}`)
      }
    }
    if (session.port !== null) {
      if (serial) await exec(adbPath, ['-s', serial, 'forward', '--remove', `tcp:${session.port}`], process.env, 10_000)
      session.port = null
    }
    if (session.server !== null) {
      session.server.kill('SIGKILL')
      session.server = null
      // The remote process exits when the video socket closes; target this
      // run's scid only so a successor stream is never killed.
      if (serial) {
        await exec(adbPath, ['-s', serial, 'shell', `pkill -f 'scid=${session.scid}' 2>/dev/null || true`], process.env, 10_000)
      }
    }
    if (serial && session.jarLink) {
      await exec(adbPath, ['-s', serial, 'shell', `rm -f ${session.jarLink}`], process.env, 5_000)
    }
  }

  /** Stop the stream and remove every viewer (used when the Host plugin unloads). */
  async dispose() {
    this.viewers.clear()
    await this.#enqueue(async () => {
      this.state = 'idle'
      await this.#stopSession()
    })
  }
}

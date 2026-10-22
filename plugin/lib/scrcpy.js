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
import { statSync } from 'node:fs'
import net from 'node:net'

/** Version of the bundled server jar; must match the asset file name. */
export const SCRCPY_VERSION = '5.0.1'
/** Where the jar lives on the device. */
const DEVICE_JAR = '/data/local/tmp/dsh-android-control-scrcpy.jar'
/** 1 dummy byte + 64-byte device name + 4-byte codec id. */
const DEVICE_NAME_LENGTH = 64
const PACKET_FLAG_CONFIG = 1n << 62n
const PACKET_FLAG_KEY = 1n << 61n
const PTS_MASK = PACKET_FLAG_KEY - 1n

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

/** One shared scrcpy video stream. */
export class ScrcpyStream {
  /**
   * @param {import('./device.js').AndroidController} controller
   * @param {{ jarPath: string, logger?: object, maxSize?: number, bitRate?: number, maxFps?: number, serialOverride?: string }} options
   */
  constructor(controller, options) {
    this.controller = controller
    this.jarPath = options.jarPath
    this.logger = options.logger
    this.maxSize = options.maxSize ?? 1080
    this.bitRate = options.bitRate ?? 8_000_000
    this.maxFps = options.maxFps ?? 60
    /** @type {'h264'|'h265'} */
    this.codec = options.codec === 'h265' ? 'h265' : 'h264'
    /** @type {'idle'|'starting'|'streaming'|'error'} */
    this.state = 'idle'
    /** @type {{ codec: string, width: number, height: number, config: Buffer|null }|null} */
    this.meta = null
    /** @type {Set<{ listener: Function, metaSent: boolean, configSent: boolean }>} */
    this.viewers = new Set()
    this.starting = null
    this.socket = null
    this.server = null
    this.port = null
    this.scid = null
    this.buffer = Buffer.alloc(0)
    this.stage = 'dummy'
    this.lastError = null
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
   * (the cached config packet is replayed to late viewers).
   * @param {(event: object) => void} listener
   * @returns {() => void} unsubscribe
   */
  subscribe(listener, codec = this.codec) {
    const requested = codec === 'h265' ? 'h265' : 'h264'
    const viewer = { listener, metaSent: false, configSent: false, awaitingKey: true }
    this.viewers.add(viewer)
    if (this.state === 'idle' || this.state === 'error') {
      this.codec = requested
      void this.#start()
    } else if (this.codec !== requested && this.viewers.size === 1) {
      // The single viewer asked for the other codec: restart instead of serving
      // a stream it cannot decode.
      this.codec = requested
      void (async () => {
        await this.#cleanup()
        this.state = 'idle'
        if (this.viewers.size > 0) await this.#start()
      })()
    } else if (this.state === 'streaming' && this.meta !== null) {
      this.#hello(viewer)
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
      viewer.listener({ type: 'meta', codec: this.meta.codec, width: this.meta.width, height: this.meta.height })
      if (this.meta.config !== null && !viewer.configSent) {
        viewer.configSent = true
        const payload = this.meta.config
        const header = Buffer.alloc(12)
        header.writeBigUInt64BE(PACKET_FLAG_CONFIG, 0)
        header.writeUInt32BE(payload.length, 8)
        viewer.listener({ type: 'packet', header, payload })
      }
    } catch {
      this.viewers.delete(viewer)
    }
  }

  async #start() {
    if (this.starting !== null) return this.starting
    this.state = 'starting'
    this.lastError = null
    this.starting = this.#run()
      .catch(async (error) => {
        this.lastError = String(error?.message ?? error)
        this.state = 'error'
        this.logger?.warn?.(`[android-control] scrcpy stream failed: ${this.lastError}`)
        for (const viewer of [...this.viewers]) {
          try {
            viewer.listener({ type: 'error', message: this.lastError })
          } catch {
            // The viewer's transport already failed.
          }
        }
        await this.#cleanup()
      })
      .finally(() => {
        this.starting = null
      })
    return this.starting
  }

  async #run() {
    const adbPath = this.controller.config.adbPath
    const env = process.env
    const device = await this.controller.resolve()
    const serial = device.serial
    try {
      await this.controller.ensureAwake(serial)
    } catch {
      // A locked or dozing device still streams; the panel just shows it.
    }
    await this.#pushJar(adbPath, env, serial)
    // The server parses `scid` as hexadecimal and names the abstract socket
    // `scrcpy_%08x`, so the option value must already be hex text.
    this.scid = Math.floor(Math.random() * 0x7fffffff).toString(16)
    const socketName = `scrcpy_${this.scid.padStart(8, '0')}`
    this.logger?.info?.(`[android-control] starting scrcpy-server ${SCRCPY_VERSION} (scid=${this.scid})`)
    this.server = spawn(adbPath, [
      '-s', serial, 'shell',
      `CLASSPATH=${DEVICE_JAR} app_process / com.genymobile.scrcpy.Server ${SCRCPY_VERSION} `
      + `scid=${this.scid} log_level=info audio=false control=false video_codec=${this.codec} `
      + `max_size=${this.maxSize} max_fps=${this.maxFps} video_bit_rate=${this.bitRate} `
      + `tunnel_forward=true send_device_meta=true send_frame_meta=true send_stream_meta=true stay_awake=true`,
    ], { env, stdio: ['ignore', 'pipe', 'pipe'] })
    this.server.stdout.on('data', chunk => this.logger?.debug?.(`[scrcpy] ${chunk.toString().trim()}`))
    this.server.stderr.on('data', chunk => this.logger?.debug?.(`[scrcpy] ${chunk.toString().trim()}`))
    this.server.on('exit', () => { this.server = null })

    // Wait until the server has actually bound its abstract socket: adb forward
    // accepts the TCP connection immediately and closes it when the target does
    // not exist yet, which looks like a silent stream.
    let bound = false
    for (let attempt = 0; attempt < 60 && !bound; attempt += 1) {
      const probe = await exec(adbPath, ['-s', serial, 'shell', `cat /proc/net/unix | grep -c '@${socketName}'`], env, 5_000)
      bound = Number(probe.stdout.trim()) > 0
      if (!bound) await sleep(100)
    }
    if (!bound) throw new Error(`scrcpy server did not bind @${socketName}`)
    const forward = await exec(adbPath, ['-s', serial, 'forward', 'tcp:0', `localabstract:${socketName}`], env)
    const port = Number(forward.stdout.trim())
    if (!Number.isInteger(port) || port <= 0) {
      throw new Error(`adb forward failed: ${forward.stderr || forward.stdout}`)
    }
    this.port = port
    this.logger?.info?.(`[android-control] connecting to forward port ${port}`)
    await this.#connect(port)
    await this.#handshake()
    this.state = 'streaming'
    this.logger?.info?.(`[android-control] scrcpy stream ready: ${this.meta?.codec} ${this.meta?.width}x${this.meta?.height}`)
    for (const viewer of [...this.viewers]) this.#hello(viewer)
  }

  async #pushJar(adbPath, env, serial) {
    try {
      statSync(this.jarPath)
    } catch {
      throw new Error(`scrcpy server jar not found at ${this.jarPath}`)
    }
    // scrcpy-server unlinks its own jar on start (a CleanUp child process does
    // it by design), so every start needs a fresh copy.
    const push = await exec(adbPath, ['-s', serial, 'push', this.jarPath, DEVICE_JAR], env, 120_000)
    if (push.code !== 0) throw new Error(`adb push failed: ${push.stderr || push.stdout}`)
  }

  async #connect(port) {
    let lastError = null
    for (let attempt = 0; attempt < 50; attempt += 1) {
      try {
        await new Promise((resolve, reject) => {
          const socket = net.connect(port, '127.0.0.1')
          const onError = (error) => { socket.destroy(); reject(error) }
          socket.once('error', onError)
          socket.once('connect', () => {
            socket.off('error', onError)
            this.socket = socket
            socket.on('data', chunk => this.#onData(chunk))
            socket.on('close', () => this.#onClose())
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

  async #handshake() {
    // The handshake bytes arrive asynchronously; wait until meta is known.
    const deadline = Date.now() + 10_000
    while (this.meta === null || this.meta.width <= 0 || this.meta.config === null) {
      if (Date.now() > deadline) throw new Error('timed out waiting for the scrcpy video header')
      if (this.state === 'error') throw new Error(this.lastError ?? 'scrcpy handshake failed')
      await sleep(50)
    }
  }

  /** @param {Buffer} chunk */
  #onData(chunk) {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk])
    for (;;) {
      if (this.stage === 'dummy') {
        if (this.buffer.length < 1) return
        this.buffer = this.buffer.subarray(1)
        this.stage = 'name'
        continue
      }
      if (this.stage === 'name') {
        if (this.buffer.length < DEVICE_NAME_LENGTH) return
        this.deviceName = this.buffer.subarray(0, DEVICE_NAME_LENGTH).toString('utf8').replace(/\0+$/, '')
        this.buffer = this.buffer.subarray(DEVICE_NAME_LENGTH)
        this.stage = 'codec'
        continue
      }
      if (this.stage === 'codec') {
        if (this.buffer.length < 4) return
        this.codecId = this.buffer.readUInt32BE(0)
        this.buffer = this.buffer.subarray(4)
        this.stage = 'headers'
        continue
      }
      if (this.buffer.length < 12) return
      const header = this.buffer.subarray(0, 12)
      if ((header[0] & 0x80) !== 0) {
        const width = header.readUInt32BE(4)
        const height = header.readUInt32BE(8)
        this.meta ??= { codec: this.codec === 'h265' ? 'hev1.1.6.L93.B0' : 'avc1.42E01E', width, height, config: null }
        this.meta.width = width
        this.meta.height = height
        this.buffer = this.buffer.subarray(12)
        continue
      }
      const size = header.readUInt32BE(8)
      if (this.buffer.length < 12 + size) return
      const payload = this.buffer.subarray(12, 12 + size)
      const headerCopy = Buffer.from(header)
      this.buffer = this.buffer.subarray(12 + size)
      const flags = headerCopy.readBigUInt64BE(0)
      if ((flags & PACKET_FLAG_CONFIG) !== 0n) {
        this.meta ??= { codec: this.codec === 'h265' ? 'hev1.1.6.L93.B0' : 'avc1.42E01E', width: 0, height: 0, config: null }
        this.meta.config = Buffer.from(payload)
        if (this.codec === 'h265') {
          const codec = hevcCodecString(payload)
          if (codec !== null) this.meta.codec = codec
        } else {
          const parsed = codecStringFromConfig(payload)
          if (parsed !== null) this.meta.codec = parsed.codec
        }
        this.stage = 'headers'
      }
      this.#publish(headerCopy, payload)
    }
  }

  /**
   * @param {Buffer} header 12-byte scrcpy header.
   * @param {Buffer} payload encoded frame.
   */
  #publish(header, payload) {
    const flags = header.readBigUInt64BE(0)
    const event = {
      type: 'packet',
      header,
      payload,
      config: (flags & PACKET_FLAG_CONFIG) !== 0n,
      key: (flags & PACKET_FLAG_KEY) !== 0n,
      pts: flags & PTS_MASK,
    }
    for (const viewer of [...this.viewers]) {
      // A decoder configured from a cached SPS/PPS still needs a key frame
      // before any delta: drop everything until the next IDR.
      if (viewer.awaitingKey) {
        if (!event.key) continue
        viewer.awaitingKey = false
      }
      try {
        viewer.listener(event)
        if (event.config) viewer.configSent = true
      } catch {
        this.viewers.delete(viewer)
      }
    }
  }

  #onClose() {
    if (this.state === 'streaming') {
      this.logger?.warn?.('[android-control] scrcpy stream closed')
      this.state = 'error'
      for (const viewer of [...this.viewers]) {
        try {
          viewer.listener({ type: 'error', message: 'scrcpy stream closed' })
        } catch {
          // Ignore broken viewers.
        }
      }
    }
    void this.#cleanup()
  }

  async #stop() {
    this.state = 'idle'
    await this.#cleanup()
  }

  async #cleanup() {
    const serial = this.controller.state.serial
    if (this.socket !== null) {
      this.socket.removeAllListeners('data')
      this.socket.destroy()
      this.socket = null
    }
    if (this.port !== null) {
      if (serial) await exec(this.controller.config.adbPath, ['-s', serial, 'forward', '--remove', `tcp:${this.port}`], process.env, 10_000)
      this.port = null
    }
    if (this.server !== null) {
      this.server.kill('SIGKILL')
      this.server = null
      // The remote process dies with the adb shell; force it anyway.
      if (serial) {
        await exec(this.controller.config.adbPath, ['-s', serial, 'shell', 'pkill -f com.genymobile.scrcpy.Server 2>/dev/null || true'], process.env, 10_000)
      }
    }
    this.meta = null
    this.buffer = Buffer.alloc(0)
    this.stage = 'dummy'
    this.deviceName = null
    this.codecId = null
  }
}

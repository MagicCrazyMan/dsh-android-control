import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PACKET_FLAG_CONFIG, PACKET_FLAG_KEY } from '../plugin/lib/scrcpy.js'
import { StreamBuffer, normalizeTtlSeconds } from '../plugin/lib/buffer.js'
import { createAndroidTools } from '../plugin/lib/tools.js'

function header(flags, size) {
  const buffer = Buffer.alloc(12)
  buffer.writeBigUInt64BE(flags, 0)
  buffer.writeUInt32BE(size, 8)
  return buffer
}

class FakeScrcpy {
  constructor() {
    this.state = 'streaming'
    this.meta = { codec: 'avc1.42E01E', width: 486, height: 1080, config: null }
    this.lastError = null
    this.listeners = new Set()
    this.unsubscribed = 0
    this.subscribeArgs = null
  }

  subscribe(listener, codec, options) {
    this.subscribeArgs = { codec, options }
    this.listeners.add(listener)
    listener({ type: 'meta', codec: this.meta.codec, width: this.meta.width, height: this.meta.height, description: null })
    // The replayed config packet has the config flag only in its header, like ScrcpyStream.#hello.
    const config = Buffer.from('config')
    listener({ type: 'packet', header: header(PACKET_FLAG_CONFIG, config.length), payload: config })
    this.pushFrame({ key: true, payload: Buffer.from('key-1') })
    return () => {
      this.listeners.delete(listener)
      this.unsubscribed += 1
    }
  }

  emit(event) {
    for (const listener of [...this.listeners]) listener(event)
  }

  pushFrame({ key = false, payload, pts = 0n }) {
    this.emit({
      type: 'packet',
      header: header(key ? PACKET_FLAG_KEY : 0n, payload.length),
      payload,
      config: false,
      key,
      pts,
    })
  }
}

function fakeController() {
  return {
    state: { serial: 'FAKE-SERIAL' },
    config: { streamTtlSeconds: 120, ffmpegPath: '/custom/ffmpeg' },
    async resolve() { return { serial: 'FAKE-SERIAL', transport: 'usb' } },
    async deviceSize() { return { width: 1080, height: 2400 } },
  }
}

assert.equal(normalizeTtlSeconds(5), 10)
assert.equal(normalizeTtlSeconds(999), 600)
assert.equal(normalizeTtlSeconds(undefined, 77), 77)

const controller = fakeController()
const scrcpy = new FakeScrcpy()
const decodeCalls = []
const buffer = new StreamBuffer({
  controller,
  scrcpy,
  decodeFrame: async (input) => {
    decodeCalls.push({
      config: Buffer.from(input.config).toString(),
      frames: input.frames.map(frame => Buffer.from(frame).toString()),
      width: input.width,
      height: input.height,
      ffmpegPath: input.ffmpegPath,
    })
    return {
      data: Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
      mediaType: 'image/jpeg',
      width: 486,
      height: 1080,
    }
  },
})

const started = await buffer.start({ ttlSeconds: 60 })
assert.equal(started.active, true)
assert.equal(started.ready, true)
assert.equal(started.codec, 'avc1.42E01E')
assert.equal(started.width, 486)
assert.equal(started.height, 1080)
assert.equal(started.deviceWidth, 1080)
assert.equal(started.deviceHeight, 2400)
assert.equal(started.gopFrames, 1)
assert.equal(started.ttlSeconds, 60)
assert.deepEqual(scrcpy.subscribeArgs, { codec: 'h264', options: { audio: false } })

let frame = await buffer.capture()
assert.equal(frame.mediaType, 'image/jpeg')
assert.equal(frame.width, 486)
assert.equal(frame.height, 1080)
assert.equal(frame.deviceWidth, 1080)
assert.equal(frame.deviceHeight, 2400)
assert.equal(frame.serial, 'FAKE-SERIAL')
assert.equal(frame.transport, 'usb')
assert.equal(frame.gopFrames, 1)
assert.ok(frame.frameAgeMs >= 0)
assert.deepEqual(decodeCalls.at(-1), {
  config: 'config',
  frames: ['key-1'],
  width: 486,
  height: 1080,
  ffmpegPath: '/custom/ffmpeg',
})

scrcpy.pushFrame({ payload: Buffer.from('delta-1') })
frame = await buffer.capture()
assert.deepEqual(decodeCalls.at(-1).frames, ['key-1', 'delta-1'])

scrcpy.pushFrame({ key: true, payload: Buffer.from('key-2') })
frame = await buffer.capture()
assert.deepEqual(decodeCalls.at(-1).frames, ['key-2'])

controller.state.serial = 'OTHER'
await assert.rejects(buffer.capture(), /active device changed/)
controller.state.serial = 'FAKE-SERIAL'

scrcpy.emit({ type: 'error', message: 'stream boom' })
assert.equal(buffer.info().lastError, 'stream boom')
await assert.rejects(buffer.capture(), /stream boom/)
const stopped = buffer.stop()
assert.equal(stopped.active, false)
assert.equal(scrcpy.unsubscribed, 1)
await assert.rejects(buffer.capture(), /not active/)

// A short TTL stops the synthetic viewer automatically.
const ttlScrcpy = new FakeScrcpy()
const ttlBuffer = new StreamBuffer({
  controller: fakeController(),
  scrcpy: ttlScrcpy,
  defaultTtlSeconds: 0.05,
  decodeFrame: async () => ({ data: Buffer.from('x'), mediaType: 'image/jpeg' }),
})
await ttlBuffer.start({ ttlSeconds: 0.05 })
assert.equal(ttlBuffer.info().active, true)
await new Promise(resolve => setTimeout(resolve, 120))
assert.equal(ttlBuffer.info().active, false)
assert.equal(ttlScrcpy.unsubscribed, 1)

// Unsupported codec is rejected instead of decoding garbage.
const hevcScrcpy = new FakeScrcpy()
hevcScrcpy.meta.codec = 'hev1.1.6.L93.B0'
const hevcBuffer = new StreamBuffer({ controller: fakeController(), scrcpy: hevcScrcpy })
await assert.rejects(hevcBuffer.start(), /unsupported video codec/)
assert.equal(hevcScrcpy.unsubscribed, 1)

const tools = createAndroidTools({ get: () => undefined }, fakeController(), {
  visionHint: 'test',
  transfers: undefined,
  streamBuffer: buffer,
})
const names = tools.map(tool => tool.name)
assert.ok(names.includes('android_stream'))
assert.ok(names.includes('android_screenshot'))
const screenshot = tools.find(tool => tool.name === 'android_screenshot')
assert.deepEqual(screenshot.parameters.properties.source.enum, ['auto', 'adb'])

// Tool-level buffer path: zero adb calls, and adb fallback on capture failure.
const adbCalls = []
let failBuffer = false
const tempStateDir = mkdtempSync(join(tmpdir(), 'dsh-buffer-test-'))
const toolController = {
  state: { serial: 'FAKE-SERIAL' },
  stateDir: tempStateDir,
  shotSpaces: new Map(),
  exclusive: task => task(),
  async resolve() {
    adbCalls.push('resolve')
    return { serial: 'FAKE-SERIAL', transport: 'usb' }
  },
  async ensureAwake() {
    adbCalls.push('ensureAwake')
    return { locked: false }
  },
  async capture() {
    adbCalls.push('capture')
    return { png: Buffer.from([0x89, 0x50, 0x4e, 0x47]), width: 1080, height: 2400 }
  },
  async windowInfo() {
    adbCalls.push('windowInfo')
    return { foreground: 'com.example/com.example.MainActivity', secure: false, window: 'com.example/com.example.MainActivity' }
  },
}
const toolBuffer = {
  info: () => ({ active: true }),
  async capture() {
    if (failBuffer) throw new Error('decode failed')
    return {
      data: Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
      mediaType: 'image/jpeg',
      width: 486,
      height: 1080,
      deviceWidth: 1080,
      deviceHeight: 2400,
      serial: 'FAKE-SERIAL',
      transport: 'usb',
      frameAgeMs: 12,
    }
  },
}
const realTools = createAndroidTools({ get: () => undefined }, toolController, {
  visionHint: 'test',
  streamBuffer: toolBuffer,
})
const realScreenshot = realTools.find(tool => tool.name === 'android_screenshot')
const exec = { agent: { id: 'buffer-agent' }, signal: new AbortController().signal }
const buffered = await realScreenshot.execute({}, exec)
assert.equal(buffered.source, 'buffer')
assert.equal(buffered.imageWidth, 486)
assert.equal(buffered.imageHeight, 1080)
assert.equal(buffered.deviceWidth, 1080)
assert.equal(buffered.deviceHeight, 2400)
assert.equal(buffered.frameAgeMs, 12)
assert.equal(buffered.foreground, undefined)
assert.equal(adbCalls.length, 0)
assert.equal(toolController.shotSpaces.get('buffer-agent').imageWidth, 486)
assert.equal(toolController.shotSpaces.get('buffer-agent').deviceWidth, 1080)

const forcedAdb = await realScreenshot.execute({ source: 'adb' }, exec)
assert.equal(forcedAdb.source, 'adb')
assert.equal(forcedAdb.imageWidth, 1080)
assert.equal(forcedAdb.foreground, 'com.example/com.example.MainActivity')
assert.equal(forcedAdb.locked, false)
assert.deepEqual(adbCalls, ['resolve', 'ensureAwake', 'capture', 'windowInfo'])

adbCalls.length = 0
failBuffer = true
const fallback = await realScreenshot.execute({}, exec)
assert.equal(fallback.source, 'adb')
assert.equal(fallback.fallbackReason, 'decode failed')
assert.equal(fallback.imageWidth, 1080)
assert.deepEqual(adbCalls, ['resolve', 'ensureAwake', 'capture', 'windowInfo'])
rmSync(tempStateDir, { recursive: true, force: true })

console.log('buffer tests passed')

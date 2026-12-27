import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import net from 'node:net'
import { fileURLToPath } from 'node:url'
import { AudioStreamParser, audioCodecName, audioMetaFromConfig, ScrcpyStream } from '../plugin/lib/scrcpy.js'
import { encodeLiveWsEvent } from '../plugin/lib/live-ws.js'

const OPUS_HEAD = Buffer.from('4f707573486561640102380180bb0000000000', 'hex')
const JAR_PATH = fileURLToPath(new URL('../plugin/assets/scrcpy-server-v5.0.1.jar', import.meta.url))

// ---- pure helpers ---------------------------------------------------------

assert.equal(audioCodecName(0x6f707573), 'opus')
assert.equal(audioCodecName(0), null)
assert.equal(audioCodecName(1), null)

const meta = audioMetaFromConfig(OPUS_HEAD)
assert.equal(meta.codec, 'opus')
assert.equal(meta.sampleRate, 48000)
assert.equal(meta.channels, 2)
assert.deepEqual(meta.description, OPUS_HEAD)

assert.deepEqual(new AudioStreamParser().defaultMeta(), { codec: 'opus', sampleRate: 48000, channels: 2, description: null })

function packetHeader(flags, size) {
  const header = Buffer.alloc(12)
  header.writeBigUInt64BE(flags, 0)
  header.writeUInt32BE(size, 8)
  return header
}

// Audio socket starts directly with the 4-byte codec id (no dummy byte) and
// may split packets across arbitrary chunks.
{
  const parser = new AudioStreamParser()
  const codec = Buffer.from('opus')
  const events = []
  for (const byte of codec.subarray(0, 3)) events.push(...parser.push(Buffer.from([byte])))
  events.push(...parser.push(Buffer.from([codec[3]])))
  assert.deepEqual(events, [{ type: 'codec', codec: 'opus' }])

  const config = Buffer.concat([packetHeader(1n << 62n, OPUS_HEAD.length), OPUS_HEAD])
  const media = Buffer.concat([packetHeader(2_000_000n, 3), Buffer.from([0xfc, 0xff, 0xfe])])
  const stream = Buffer.concat([config, media])
  for (let index = 0; index < stream.length; index += 1) {
    const chunkEvents = parser.push(stream.subarray(index, index + 1))
    events.push(...chunkEvents)
  }
  const metaEvent = events.find(event => event.type === 'meta')
  assert.ok(metaEvent !== undefined)
  assert.deepEqual(metaEvent.meta.description, OPUS_HEAD)
  assert.equal(metaEvent.meta.channels, 2)
  const packet = events.find(event => event.type === 'packet')
  assert.ok(packet !== undefined)
  assert.equal(packet.config, false)
  assert.equal(packet.pts, 2_000_000n)
  assert.deepEqual(packet.payload, Buffer.from([0xfc, 0xff, 0xfe]))
  assert.equal(packet.header.length, 12)
  // The codec config packet is represented as meta, never as a media packet.
  assert.equal(events.filter(event => event.type === 'packet').length, 1)
}

// A disabled/unsupported 4-byte codec id stops the parser without throwing.
{
  const parser = new AudioStreamParser()
  assert.deepEqual(parser.push(Buffer.from([0, 0, 0, 1])), [{ type: 'disabled', codecId: 1 }])
assert.deepEqual(parser.push(Buffer.from([1, 2, 3, 4])), [])

// ---- live WebSocket framing ------------------------------------------------

{
  const videoHeader = packetHeader((1n << 61n) | 1_000_000n, 3)
  const videoPacket = { type: 'packet', header: videoHeader, payload: Buffer.from([1, 2, 3]), config: false, key: true, pts: 1_000_000n }
  const legacy = encodeLiveWsEvent(videoPacket, false)
  assert.equal(legacy.kind, 'binary')
  assert.deepEqual(legacy.data, Buffer.concat([videoHeader, Buffer.from([1, 2, 3])]))
  const withAudio = encodeLiveWsEvent(videoPacket, true)
  assert.equal(withAudio.kind, 'binary')
  assert.equal(withAudio.data[0], 0)
  assert.deepEqual(withAudio.data.subarray(1), legacy.data)

  const videoMeta = { type: 'meta', codec: 'avc1.42E01E', width: 720, height: 1280, description: null }
  assert.deepEqual(JSON.parse(encodeLiveWsEvent(videoMeta, true).data), {
    v: 1, codec: 'avc1.42E01E', width: 720, height: 1280, description: null,
  })

  const audioMeta = { type: 'audio-meta', codec: 'opus', sampleRate: 48000, channels: 2, description: OPUS_HEAD }
  const encodedAudioMeta = encodeLiveWsEvent(audioMeta, true)
  assert.equal(encodedAudioMeta.kind, 'text')
  assert.deepEqual(JSON.parse(encodedAudioMeta.data), {
    type: 'audio-meta',
    codec: 'opus',
    sampleRate: 48000,
    channels: 2,
    description: OPUS_HEAD.toString('base64'),
  })

  const audioHeader = packetHeader(2_000_000n, 3)
  const audioPacket = { type: 'audio-packet', header: audioHeader, payload: Buffer.from([0xfc, 0xff, 0xfe]), config: false, key: false, pts: 2_000_000n }
  const encodedAudioPacket = encodeLiveWsEvent(audioPacket, true)
  assert.equal(encodedAudioPacket.kind, 'binary')
  assert.equal(encodedAudioPacket.data[0], 1)
  assert.deepEqual(encodedAudioPacket.data.subarray(1), Buffer.concat([audioHeader, Buffer.from([0xfc, 0xff, 0xfe])]))

  const audioError = encodeLiveWsEvent({ type: 'audio-error', message: '手机不支持音频采集' }, true)
  assert.equal(audioError.kind, 'text')
  assert.deepEqual(JSON.parse(audioError.data), { type: 'audio-error', message: '手机不支持音频采集' })
  assert.equal(encodeLiveWsEvent({ type: 'unknown' }, true), null)
}
}

// ---- ScrcpyStream integration with a fake adb + fake scrcpy server --------

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
async function waitFor(predicate, timeoutMs = 8000, label = 'condition') {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await sleep(20)
  }
  throw new Error(`timed out waiting for ${label}`)
}

function makeController(adbPath) {
  return {
    config: { adbPath },
    state: { serial: 'test-serial' },
    stateDir: '',
    async resolve() { return { serial: 'test-serial' } },
    async ensureAwake() {},
  }
}

function createFakeAdb(dir) {
  const logPath = join(dir, 'adb.log')
  const portFile = join(dir, 'port.txt')
  const adbPath = join(dir, 'adb')
  writeFileSync(logPath, '')
  writeFileSync(portFile, '')
  writeFileSync(adbPath, `#!/bin/sh
printf '%s\\n' "$*" >> "${logPath}"
case "$*" in
  *"forward tcp:0 localabstract:"*) cat "${portFile}"; exit 0 ;;
  *"cat /proc/net/unix"*) echo 1; exit 0 ;;
  *"stat -c %s"*) echo 0; exit 0 ;;
  *"app_process / com.genymobile.scrcpy.Server"*) exec sleep 30 ;;
  *) exit 0 ;;
esac
`)
  chmodSync(adbPath, 0o755)
  return { adbPath, logPath, portFile }
}

function videoHandshake() {
  const name = Buffer.alloc(64)
  name.write('KB2000')
  const sessionMeta = Buffer.alloc(12)
  sessionMeta.writeUInt32BE(0x80000000, 0)
  sessionMeta.writeUInt32BE(720, 4)
  sessionMeta.writeUInt32BE(1280, 8)
  const configPayload = Buffer.from([0, 0, 0, 1, 0x67, 0x42, 0xE0, 0x1E])
  const mediaPayload = Buffer.from([0, 0, 0, 1, 0x65, 0x88, 0x84, 0x00])
  return Buffer.concat([
    Buffer.from([0]),
    name,
    Buffer.from('h264'),
    sessionMeta,
    packetHeader(1n << 62n, configPayload.length), configPayload,
    packetHeader((1n << 61n) | 1_000_000n, mediaPayload.length), mediaPayload,
  ])
}

const OPUS_MEDIA = Buffer.from([0xfc, 0xff, 0xfe])
const OPUS_CONFIG_PACKET = Buffer.concat([packetHeader(1n << 62n, OPUS_HEAD.length), OPUS_HEAD])

function startFakeServer() {
  const sockets = []
  const server = net.createServer((socket) => {
    sockets.push(socket)
    socket.on('error', () => {})
    if (sockets.length === 1) socket.write(videoHandshake())
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        server,
        sockets,
        port: server.address().port,
        close: () => new Promise((done) => {
          for (const socket of sockets) socket.destroy()
          server.close(() => done())
        }),
      })
    })
  })
}

async function runCase({ audio, action }) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-audio-test-'))
  const fake = createFakeAdb(dir)
  const fakeServer = await startFakeServer()
  writeFileSync(fake.portFile, String(fakeServer.port))
  const oldLog = process.env.FAKE_ADB_LOG
  const oldPort = process.env.FAKE_ADB_PORT
  process.env.FAKE_ADB_LOG = fake.logPath
  process.env.FAKE_ADB_PORT = fake.portFile
  const stream = new ScrcpyStream(makeController(fake.adbPath), { jarPath: JAR_PATH })
  const events = []
  let unsubscribe = null
  try {
    await action({ stream, events, fakeServer, subscribe: (options) => {
      unsubscribe = options === undefined
        ? stream.subscribe(event => events.push(event), 'h264')
        : stream.subscribe(event => events.push(event), 'h264', options)
    }, readLog: () => readFileSync(fake.logPath, 'utf8') })
  } finally {
    if (unsubscribe !== null) unsubscribe()
    await sleep(150)
    await fakeServer.close()
    if (oldLog === undefined) delete process.env.FAKE_ADB_LOG
    else process.env.FAKE_ADB_LOG = oldLog
    if (oldPort === undefined) delete process.env.FAKE_ADB_PORT
    else process.env.FAKE_ADB_PORT = oldPort
    rmSync(dir, { recursive: true, force: true })
  }
}

console.log('protocol tests passed')
console.log('running fake scrcpy server cases...')

// Audio enabled: three sockets (video, audio, control), metadata + packet forwarding.
await runCase({
  audio: true,
  async action({ stream, events, fakeServer, subscribe, readLog }) {
    subscribe({ audio: true })
    await waitFor(() => events.some(event => event.type === 'meta'), 8000, 'video meta')
    assert.equal(stream.state, 'streaming')
    await waitFor(() => fakeServer.sockets.length === 3, 3000, 'three sockets')
    const log = readLog()
    const spawnLine = log.split('\n').find(line => line.includes('app_process / com.genymobile.scrcpy.Server'))
    assert.ok(spawnLine !== undefined)
    assert.match(spawnLine, /audio=true/)
    assert.match(spawnLine, /audio_codec=opus/)
    assert.match(spawnLine, /audio_source=output/)
    assert.match(spawnLine, /audio_bit_rate=128000/)
    assert.match(spawnLine, /control=true/)

    // The audio socket is the second accept and starts with the codec id.
    fakeServer.sockets[1].write(Buffer.concat([Buffer.from('opus'), OPUS_CONFIG_PACKET]))
    await waitFor(() => events.some(event => event.type === 'audio-meta'), 3000, 'audio meta')
    const audioMeta = events.find(event => event.type === 'audio-meta')
    assert.equal(audioMeta.codec, 'opus')
    assert.equal(audioMeta.sampleRate, 48000)
    assert.equal(audioMeta.channels, 2)
    assert.deepEqual(audioMeta.description, OPUS_HEAD)

    const media = Buffer.concat([packetHeader(2_000_000n, OPUS_MEDIA.length), OPUS_MEDIA])
    fakeServer.sockets[1].write(media)
    await waitFor(() => events.some(event => event.type === 'audio-packet'), 3000, 'audio packet')
    const audioIndex = events.findIndex(event => event.type === 'audio-packet')
    const metaIndex = events.findIndex(event => event.type === 'audio-meta')
    assert.ok(metaIndex < audioIndex)
    const audioPacket = events[audioIndex]
    assert.equal(audioPacket.pts, 2_000_000n)
    assert.deepEqual(audioPacket.payload, OPUS_MEDIA)
    assert.equal(audioPacket.config, false)

    // A late audio viewer receives the cached meta and subsequent audio packets.
    const lateEvents = []
    const unsubscribeLate = stream.subscribe(event => lateEvents.push(event), 'h264', { audio: true })
    await waitFor(() => lateEvents.some(event => event.type === 'audio-meta'), 3000, 'late audio meta')
    const nextMedia = Buffer.concat([packetHeader(2_020_000n, OPUS_MEDIA.length), OPUS_MEDIA])
    fakeServer.sockets[1].write(nextMedia)
    await waitFor(() => lateEvents.some(event => event.type === 'audio-packet'), 3000, 'late audio packet')
    assert.equal(lateEvents.find(event => event.type === 'audio-packet').pts, 2_020_000n)
    unsubscribeLate()
  },
})

// Audio disabled by the server: video keeps streaming, viewer gets audio-error.
await runCase({
  audio: true,
  async action({ stream, events, fakeServer, subscribe }) {
    subscribe({ audio: true })
    await waitFor(() => events.some(event => event.type === 'meta'), 8000, 'video meta')
    await waitFor(() => fakeServer.sockets.length === 3, 3000, 'three sockets')
    fakeServer.sockets[1].write(Buffer.from([0, 0, 0, 1]))
    await waitFor(() => events.some(event => event.type === 'audio-error'), 3000, 'audio error')
    assert.match(events.find(event => event.type === 'audio-error').message, /不支持|禁用/)
    assert.equal(stream.state, 'streaming')
    assert.ok(events.some(event => event.type === 'packet'))
  },
})

// Default subscribe (no audio option): only two sockets and audio=false.
await runCase({
  audio: false,
  async action({ stream, events, fakeServer, subscribe, readLog }) {
    subscribe()
    await waitFor(() => events.some(event => event.type === 'meta'), 8000, 'video meta')
    await waitFor(() => fakeServer.sockets.length === 2, 3000, 'two sockets')
    const log = readLog()
    const spawnLine = log.split('\n').find(line => line.includes('app_process / com.genymobile.scrcpy.Server'))
    assert.ok(spawnLine !== undefined)
    assert.match(spawnLine, /audio=false/)
    assert.doesNotMatch(spawnLine, /audio_codec=/)
    await sleep(100)
    await waitFor(() => fakeServer.sockets.length === 2, 3000, 'still two sockets')
    assert.ok(events.every(event => !['audio-meta', 'audio-packet', 'audio-error'].includes(event.type)))
  },
})

console.log('audio stream tests passed')
process.exit(0)

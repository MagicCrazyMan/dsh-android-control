/**
 * Real-device probe for the scrcpy-server audio stream.
 *
 * Starts scrcpy-server with audio enabled and connects the three sockets in
 * the order the server accepts them (video, audio, control), then prints the
 * audio codec id, codec config packet and a few packet headers from both
 * streams so the wire format and PTS timebase can be checked against the
 * browser decoder path.
 *
 * Usage: node tools/audio-probe.mjs [adb-serial]
 */
import { spawn, execFileSync } from 'node:child_process'
import net from 'node:net'
import { fileURLToPath } from 'node:url'

const JAR = fileURLToPath(new URL('../plugin/assets/scrcpy-server-v5.0.1.jar', import.meta.url))
const DEVICE_JAR = '/data/local/tmp/dsh-audio-probe.jar'
const SCID = (Math.floor(Math.random() * 0x7fffffff)).toString(16)
const SOCKET = `scrcpy_${SCID.padStart(8, '0')}`
const env = process.env

function pickSerial() {
  if (process.argv[2]) return process.argv[2]
  if (env.ANDROID_SERIAL) return env.ANDROID_SERIAL
  const out = execFileSync('adb', ['devices'], { env }).toString()
  for (const line of out.split(/\r?\n/)) {
    const match = /^(\S+)\s+device\b/.exec(line)
    if (match !== null) return match[1]
  }
  throw new Error('no adb device in state "device"')
}

const serial = pickSerial()
const adb = (args, input) => execFileSync('adb', ['-s', serial, ...args], { env, input, maxBuffer: 32 * 1024 * 1024 })

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

const AUDIO_CODEC_IDS = {
  0x6f707573: 'opus',
  0x00616163: 'aac',
  0x666c6163: 'flac',
  0x00726177: 'raw',
}

console.log(`serial=${serial} scid=${SCID} socket=@${SOCKET}`)
adb(['push', JAR, DEVICE_JAR])

const server = spawn('adb', ['-s', serial, 'shell',
  `CLASSPATH=${DEVICE_JAR} app_process / com.genymobile.scrcpy.Server 5.0.1 `
  + `scid=${SCID} log_level=info audio=true audio_codec=opus audio_source=output audio_bit_rate=128000 `
  + `control=true video_codec=h264 max_size=1080 max_fps=60 video_bit_rate=6000000 `
  + `tunnel_forward=true send_device_meta=true send_frame_meta=true send_stream_meta=true video_codec_options=i-frame-interval=1`,
], { env, stdio: ['ignore', 'pipe', 'pipe'] })
server.stdout.on('data', chunk => process.stderr.write(`[server] ${chunk}`))
server.stderr.on('data', chunk => process.stderr.write(`[server!] ${chunk}`))

let finished = false
const sockets = []
let port = null
let audioPackets = 0
let videoPackets = 0
let config = null
let audioFormat = null
let firstAudioPts = null
let firstVideoPts = null
let firstAudioAt = null
let firstVideoAt = null
let lastAudioPts = null
let audioPtsStep = null
const ptsDeltas = []

function finish(code = 0) {
  if (finished) return
  finished = true
  for (const socket of sockets) socket.destroy()
  if (port !== null) {
    try { adb(['forward', '--remove', `tcp:${port}`]) } catch {}
  }
  server.kill('SIGKILL')
  try { adb(['shell', `pkill -f 'scid=${SCID}' 2>/dev/null || true`]) } catch {}
  setTimeout(() => process.exit(code), 150)
}

function connect(portNumber) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(portNumber, '127.0.0.1')
    const onError = (error) => { socket.destroy(); reject(error) }
    socket.once('error', onError)
    socket.once('connect', () => {
      socket.off('error', onError)
      socket.setNoDelay(true)
      socket.on('error', error => console.error('socket error:', error.message))
      sockets.push(socket)
      resolve(socket)
    })
  })
}

try {
  let bound = false
  for (let attempt = 0; attempt < 60 && !bound; attempt += 1) {
    await sleep(100)
    bound = Number(String(adb(['shell', `cat /proc/net/unix | grep -c '@${SOCKET}' || true`])).trim()) > 0
  }
  if (!bound) throw new Error('server did not bind its socket')
  port = Number(String(adb(['forward', 'tcp:0', `localabstract:${SOCKET}`])).trim())
  console.log('forward port', port)

  // The server accepts sockets in this order; all three must be opened before
  // it sends the video header or starts the streamers.
  const videoSocket = await connect(port)
  const audioSocket = await connect(port)
  await connect(port)
  console.log('connected video, audio, control sockets')

  // Video socket: dummy byte, 64-byte device name, 4-byte codec id, frames.
  let videoStage = 'dummy'
  let videoBuffer = Buffer.alloc(0)
  videoSocket.on('data', (chunk) => {
    if (finished) return
    videoBuffer = Buffer.concat([videoBuffer, chunk])
    for (;;) {
      if (videoStage === 'dummy') {
        if (videoBuffer.length < 1) return
        console.log('video dummy byte', videoBuffer[0])
        videoBuffer = videoBuffer.subarray(1)
        videoStage = 'name'
      } else if (videoStage === 'name') {
        if (videoBuffer.length < 64) return
        const name = videoBuffer.subarray(0, 64).toString('utf8').replace(/\0+$/, '')
        console.log('video device name', JSON.stringify(name))
        videoBuffer = videoBuffer.subarray(64)
        videoStage = 'codec'
      } else if (videoStage === 'codec') {
        if (videoBuffer.length < 4) return
        console.log('video codec id', videoBuffer.subarray(0, 4).toString('latin1'))
        videoBuffer = videoBuffer.subarray(4)
        videoStage = 'packets'
      } else {
        if (videoBuffer.length < 12) return
        const header = videoBuffer.subarray(0, 12)
        if ((header[0] & 0x80) !== 0) {
          console.log('video session meta', { width: header.readUInt32BE(4), height: header.readUInt32BE(8) })
          videoBuffer = videoBuffer.subarray(12)
          continue
        }
        const flags = header.readBigUInt64BE(0)
        const size = header.readUInt32BE(8)
        if (videoBuffer.length < 12 + size) return
        videoBuffer = videoBuffer.subarray(12 + size)
        const isConfig = (flags & (1n << 62n)) !== 0n
        const isKey = (flags & (1n << 61n)) !== 0n
        const pts = Number(flags & ((1n << 61n) - 1n))
        if (!isConfig) {
          videoPackets += 1
          if (firstVideoPts === null) { firstVideoPts = pts; firstVideoAt = Date.now() }
          if (videoPackets <= 3) {
            console.log(`video packet #${videoPackets} ${isKey ? 'key' : 'delta'} size=${size} pts=${pts}`)
          }
        }
      }
    }
  })

  // Audio socket starts directly with the 4-byte audio codec id (the dummy
  // byte is only written on the first stream socket, which is video).
  let audioStage = 'codec'
  let audioBuffer = Buffer.alloc(0)
  audioSocket.on('data', (chunk) => {
    if (finished) return
    audioBuffer = Buffer.concat([audioBuffer, chunk])
    for (;;) {
      if (audioStage === 'codec') {
        if (audioBuffer.length < 4) return
        const id = audioBuffer.readUInt32BE(0)
        audioFormat = AUDIO_CODEC_IDS[id] ?? `unknown(0x${id.toString(16).padStart(8, '0')})`
        console.log('audio codec id', `0x${id.toString(16).padStart(8, '0')}`, audioFormat)
        audioBuffer = audioBuffer.subarray(4)
        audioStage = 'packets'
        if (!(id in AUDIO_CODEC_IDS)) {
          console.log('audio stream disabled/unsupported by the server')
          finish()
          return
        }
      } else {
        if (audioBuffer.length < 12) return
        const header = audioBuffer.subarray(0, 12)
        if ((header[0] & 0x80) !== 0) {
          console.log('audio session meta', header.readUInt32BE(0).toString(16), header.readUInt32BE(4), header.readUInt32BE(8))
          audioBuffer = audioBuffer.subarray(12)
          continue
        }
        const flags = header.readBigUInt64BE(0)
        const size = header.readUInt32BE(8)
        if (audioBuffer.length < 12 + size) return
        const payload = audioBuffer.subarray(12, 12 + size)
        audioBuffer = audioBuffer.subarray(12 + size)
        const isConfig = (flags & (1n << 62n)) !== 0n
        const isKey = (flags & (1n << 61n)) !== 0n
        const pts = Number(flags & ((1n << 61n) - 1n))
        if (isConfig) {
          config = Buffer.from(payload)
          console.log(`audio config packet size=${size} key=${isKey} pts=${pts} hex=${config.toString('hex')}`)
          console.log('audio config ascii', JSON.stringify(config.subarray(0, 32).toString('latin1')))
          continue
        }
        audioPackets += 1
        if (lastAudioPts !== null) audioPtsStep = pts - lastAudioPts
        lastAudioPts = pts
        if (firstAudioPts === null) { firstAudioPts = pts; firstAudioAt = Date.now() }
        if (firstVideoPts !== null) ptsDeltas.push(pts - firstVideoPts)
        if (audioPackets <= 5) {
          console.log(`audio packet #${audioPackets} size=${size} key=${isKey} pts=${pts} head=${payload.subarray(0, 12).toString('hex')}`)
        }
        if (audioPackets >= 20 && videoPackets >= 5) {
          summarize()
          return
        }
      }
    }
  })

  function summarize() {
    console.log('summary:', JSON.stringify({
      audioFormat,
      audioPackets,
      videoPackets,
      configBytes: config?.length ?? 0,
      firstAudioPts,
      firstVideoPts,
      firstAudioMinusVideoUs: firstAudioPts !== null && firstVideoPts !== null ? firstAudioPts - firstVideoPts : null,
      firstAudioDelayMs: firstAudioAt !== null && firstVideoAt !== null ? firstAudioAt - firstVideoAt : null,
      audioPtsRangeUs: ptsDeltas.length > 0 ? [Math.min(...ptsDeltas), Math.max(...ptsDeltas)] : null,
      audioPtsStepUs: audioPtsStep,
    }, null, 2))
    finish()
  }
  setTimeout(() => {
    if (!finished) {
      console.log('timeout waiting for packets')
      summarize()
    }
  }, 8000)
} catch (error) {
  console.error('probe failed:', error?.stack ?? error)
  finish(1)
}

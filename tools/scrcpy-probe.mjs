import { spawn, execFileSync } from 'node:child_process'
import net from 'node:net'
import { fileURLToPath } from 'node:url'

const SERIAL = '4c1c522a'
const JAR = fileURLToPath(new URL('../plugin/assets/scrcpy-server-v5.0.1.jar', import.meta.url))
const DEVICE_JAR = '/data/local/tmp/scrcpy-server.jar'
const SCID = 1
const SOCKET = `scrcpy_${SCID.toString(16).padStart(8, '0')}`
const env = { ...process.env, ADB_SERVER_SOCKET: 'tcp:127.0.0.1:5037' }

execFileSync('adb', ['-s', SERIAL, 'push', JAR, DEVICE_JAR], { env, stdio: 'inherit' })

const server = spawn('adb', ['-s', SERIAL, 'shell',
  `CLASSPATH=${DEVICE_JAR} app_process / com.genymobile.scrcpy.Server 5.0.1 scid=${SCID} log_level=info audio=false control=false max_size=1080 bit_rate=6000000 max_fps=60 tunnel_forward=true`,
], { env })
server.stdout.on('data', d => process.stderr.write(`[server] ${d}`))
server.stderr.on('data', d => process.stderr.write(`[server!] ${d}`))

await new Promise(r => setTimeout(r, 1500))
const out = execFileSync('adb', ['-s', SERIAL, 'forward', 'tcp:0', `localabstract:${SOCKET}`], { env }).toString().trim()
const port = Number(out)
console.log('forward port', port)

import { writeFileSync } from 'node:fs'
const outChunks = []
const socket = net.connect(port, '127.0.0.1')
let buffer = Buffer.alloc(0)
let stage = 'dummy'
let codec = null
let packets = 0
let configSize = 0
let firstKey = null

socket.on('data', (chunk) => {
  buffer = Buffer.concat([buffer, chunk])
  for (;;) {
    if (stage === 'dummy') {
      if (buffer.length < 1) return
      console.log('dummy byte', buffer[0])
      buffer = buffer.subarray(1)
      stage = 'name'
    } else if (stage === 'name') {
      if (buffer.length < 64) return
      console.log('device name', buffer.subarray(0, 64).toString('utf8').replace(/\0+$/, ''))
      buffer = buffer.subarray(64)
      stage = 'codec'
    } else if (stage === 'codec') {
      if (buffer.length < 4) return
      codec = buffer.readUInt32BE(0)
      console.log('codec id', codec.toString(16), Buffer.from([...buffer.subarray(0, 4)]).toString('latin1'))
      buffer = buffer.subarray(4)
      stage = 'packets'
    } else {
      if (buffer.length < 12) return
      const head = buffer.subarray(0, 12)
      if (head[0] & 0x80) {
        console.log('session meta', { width: head.readUInt32BE(4), height: head.readUInt32BE(8), resized: head[3] & 1 })
        buffer = buffer.subarray(12)
        continue
      }
      const ptsFlags = head.readBigUInt64BE(0)
      const size = head.readUInt32BE(8)
      if (buffer.length < 12 + size) return
      const payload = buffer.subarray(12, 12 + size)
      buffer = buffer.subarray(12 + size)
      packets += 1
      const flags = []
      if (ptsFlags & (1n << 62n)) flags.push('config')
      if (ptsFlags & (1n << 61n)) flags.push('key')
      const nal = payload.findIndex((v, i) => v === 0 && payload[i + 1] === 0 && (payload[i + 2] === 1 || (payload[i + 2] === 0 && payload[i + 3] === 1)))
      outChunks.push(payload)
      if (flags.includes('config')) configSize = size
      if (!firstKey && flags.includes('key')) firstKey = { size, head: [...payload.subarray(0, 16)] }
      if (packets <= 6 || packets % 30 === 0) console.log(`packet ${packets} size=${size} ${flags.join(',') || 'media'} pts=${ptsFlags & ((1n << 61n) - 1n)}`)
      if (packets >= 8) finish()
    }
  }
})
let finished = false
function finish() {
  if (finished) return
  finished = true
  console.log('finish: packets', packets, 'configSize', configSize)
  writeFileSync(fileURLToPath(new URL('../.scrcpy/probe.h264', import.meta.url)), Buffer.concat(outChunks))
  socket.destroy()
  server.kill('SIGKILL')
  try { execFileSync('adb', ['-s', SERIAL, 'forward', '--remove', `tcp:${port}`], { env }) } catch {}
  setTimeout(() => process.exit(0), 100)
}
socket.on('error', (e) => { console.error('socket error', e.message); finish() })
setTimeout(finish, 8000)

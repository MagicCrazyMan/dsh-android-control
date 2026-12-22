import { fileURLToPath } from 'node:url'
import { AndroidController } from '../plugin/lib/device.js'
import { ScrcpyStream } from '../plugin/lib/scrcpy.js'

const controller = new AndroidController({ stateDir: fileURLToPath(new URL('./state-scrcpy-stream/', import.meta.url)) })
const jarPath = fileURLToPath(new URL('../plugin/assets/scrcpy-server-v5.0.1.jar', import.meta.url))
const stream = new ScrcpyStream(controller, { jarPath, logger: console, maxSize: 1080, bitRate: 8_000_000, maxFps: 60 })
const sleep = ms => new Promise(r => setTimeout(r, ms))
let packets = 0
let frames = 0
let meta = null
const unsubscribe = stream.subscribe((event) => {
  if (event.type === 'meta') {
    meta = event
    console.log('meta:', JSON.stringify({ codec: event.codec, width: event.width, height: event.height }))
    return
  }
  if (event.type === 'error') {
    console.log('error:', event.message)
    return
  }
  packets += 1
  if (!event.config) frames += 1
  if (packets <= 3 || frames % 15 === 0) {
    console.log(`packet #${packets} ${event.config ? 'config' : event.key ? 'key' : 'delta'} ${event.payload.length}B pts=${event.pts}`)
  }
})
for (let i = 0; i < 16 && packets === 0; i += 1) await sleep(1000)
console.log('summary:', JSON.stringify({ packets, frames, metaCodec: meta?.codec, state: stream.state }))
unsubscribe()
await sleep(2000)
console.log('state after unsubscribe:', stream.state, 'lastError:', stream.lastError)
process.exit(0)

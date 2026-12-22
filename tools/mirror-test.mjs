import { fileURLToPath } from 'node:url'

import { AndroidController } from '../plugin/lib/device.js'
import { MirrorHub } from '../plugin/lib/live.js'

const controller = new AndroidController({ stateDir: fileURLToPath(new URL('./state-mirror-test/', import.meta.url)) })
const hub = new MirrorHub(controller, { logger: console })
const t0 = Date.now()
let n = 0
const unsubscribe = hub.subscribe((frame) => {
  n += 1
  const seconds = ((Date.now() - t0) / 1000).toFixed(2)
  console.log(`${seconds}s frame ${n}: ${frame.mediaType} ${frame.width}x${frame.height} ${frame.data.length}B device=${frame.deviceWidth}x${frame.deviceHeight}`)
  if (n === 1) console.log('encoder:', hub.encoder.mode, 'sharpError:', hub.encoder.sharpError ?? '(none)')
  if (n >= 6) {
    unsubscribe()
    setTimeout(() => process.exit(0), 100)
  }
})
setTimeout(() => { console.log('timeout, frames:', n); process.exit(1) }, 25000)

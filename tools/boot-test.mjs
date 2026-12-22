import { fileURLToPath } from 'node:url'
import { AndroidController } from '../plugin/lib/device.js'

const t0 = Date.now()
const elapsed = () => ((Date.now() - t0) / 1000).toFixed(1)
const c = new AndroidController({ stateDir: fileURLToPath(new URL('./state-boot/', import.meta.url)), logger: console })
const sleep = ms => new Promise(r => setTimeout(r, ms))

let device
for (let i = 0; i < 100; i += 1) {
  try {
    device = await c.resolve()
    break
  } catch (error) {
    if (i % 5 === 0) console.log(`[${elapsed()}s] waiting: ${String(error.message).slice(0, 80)}`)
    await sleep(2000)
  }
}
if (!device) { console.log('device never appeared'); process.exit(1) }
console.log(`[${elapsed()}s] adb device: ${device.serial} (${device.transport})`)

for (let attempt = 0; attempt < 20; attempt += 1) {
  try {
    const state = await c.ensureAwake(device.serial)
    const shot = await c.capture(device.serial)
    const focus = await c.foreground(device.serial)
    console.log(`[${elapsed()}s] first usable screenshot: ${shot.width}x${shot.height} ${shot.png.length} bytes, locked=${state.locked}, focus=${focus}`)
    process.exit(0)
  } catch (error) {
    console.log(`[${elapsed()}s] attempt ${attempt + 1} failed: ${String(error.message).slice(0, 100)}`)
    await sleep(3000)
  }
}
console.log('no usable screenshot within the retry budget')
process.exit(1)

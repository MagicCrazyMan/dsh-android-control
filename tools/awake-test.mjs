import { fileURLToPath } from 'node:url'
import { AndroidController } from '../plugin/lib/device.js'
const c = new AndroidController({ stateDir: fileURLToPath(new URL('./state-awake/', import.meta.url)), logger: console })
const d = await c.resolve()
console.log('awake now:', await c.ensureAwake(d.serial))
await c.shell(d.serial, 'input keyevent KEYCODE_SLEEP')
await new Promise(r => setTimeout(r, 6000))
console.log('after 6s sleep:', await c.ensureAwake(d.serial))
const shot = await c.capture(d.serial)
console.log('capture bytes:', shot.png.length)
console.log('focus:', await c.foreground(d.serial))
process.exit(0)

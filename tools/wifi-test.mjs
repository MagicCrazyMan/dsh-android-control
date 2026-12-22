import { fileURLToPath } from 'node:url'
import { AndroidController } from '../plugin/lib/device.js'
const c = new AndroidController({
  stateDir: fileURLToPath(new URL('./state-test-wifi/', import.meta.url)),
  config: { transport: 'wifi', serial: '4c1c522a' },
  logger: console,
})
const start = Date.now()
const device = await c.resolve()
console.log('resolved over', device.transport, device.serial, 'in', Date.now() - start, 'ms')
const shot = await c.capture(device.serial)
console.log('capture', shot.width, 'x', shot.height, shot.png.length)
process.exit(0)

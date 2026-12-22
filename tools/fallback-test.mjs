import { fileURLToPath } from 'node:url'
import { AndroidController } from '../plugin/lib/device.js'
const c = new AndroidController({
  stateDir: fileURLToPath(new URL('./state-fallback/', import.meta.url)),
  config: { wirelessFallback: 'tcpip', tcpipPort: 5555 },
  logger: console,
})
const sleep = ms => new Promise(r => setTimeout(r, ms))
const before = await c.adb.devices()
console.log('before:', before.map(d => `${d.serial}:${d.state}`).join(', '))
const device = await c.resolve()
console.log('resolved:', device.serial, device.transport)
for (let i = 0; i < 12; i += 1) {
  await sleep(2000)
  const devices = await c.adb.devices()
  const wifi = devices.find(d => d.transport === 'wifi' && d.state === 'device')
  if (wifi) { console.log(`fallback ready after ~${(i + 1) * 2}s:`, wifi.serial); process.exit(0) }
}
console.log('fallback did not produce a wireless transport')
process.exit(1)

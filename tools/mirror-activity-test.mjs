/**
 * MirrorHub activity signalling test: the MJPEG loop must report the active
 * device before the first capture, move the reminder when the device changes,
 * and clear it when the last viewer leaves. No Android device is needed.
 */
import assert from 'node:assert/strict'
import { MirrorHub } from '../plugin/lib/live.js'

/** @param {number} ms */
function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/** @param {() => boolean} predicate @param {string} label */
async function waitFor(predicate, label) {
  const deadline = Date.now() + 2_000
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await sleep(5)
  }
}

let serial = 'app:device-one'
let captures = 0
const events = []
const controller = {
  config: {},
  async exclusive(run) {
    return run()
  },
  async resolve() {
    return { serial, transport: serial.startsWith('app:') ? 'app' : 'usb' }
  },
  async ensureAwake() {},
  async capture() {
    captures += 1
    return { png: Buffer.from('png'), width: 90, height: 180 }
  },
}

const hub = new MirrorHub(controller, {
  intervalMs: 10,
  onActivityChange(activeSerial, active) {
    events.push({ serial: activeSerial, active })
  },
})
hub.encoder.encode = async () => ({
  data: Buffer.from('jpeg'),
  mediaType: 'image/jpeg',
  width: 90,
  height: 180,
})

try {
  const unsubscribe = hub.subscribe(() => {})
  await waitFor(() => captures > 0 && events.some(event => event.active), 'first mirror capture')
  assert.deepEqual(events[0], { serial: 'app:device-one', active: true })
  assert.equal(hub.activitySerial, 'app:device-one')

  serial = 'app:device-two'
  await waitFor(() => events.some(event => event.serial === 'app:device-two' && event.active), 'device switch')
  assert.deepEqual(events.slice(1, 3), [
    { serial: 'app:device-one', active: false },
    { serial: 'app:device-two', active: true },
  ])

  serial = 'usb-serial'
  await waitFor(() => events.some(event => event.serial === 'usb-serial' && event.active), 'adb fallback')
  assert.ok(events.some(event => event.serial === 'app:device-two' && event.active === false))

  unsubscribe()
  await waitFor(() => events[events.length - 1]?.serial === 'usb-serial'
    && events[events.length - 1]?.active === false, 'stream close')
  await waitFor(() => hub.running === false, 'mirror loop shutdown')
  assert.equal(hub.activitySerial, null)
  assert.ok(captures > 0)
  console.log('ok - mirror activity callbacks start, follow device switches and clear on close')
} finally {
  hub.dispose()
}

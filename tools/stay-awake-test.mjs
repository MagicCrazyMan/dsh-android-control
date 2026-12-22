import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { AndroidController } from '../plugin/lib/device.js'

const controller = new AndroidController({ stateDir: fileURLToPath(new URL('./state-stay-awake-test/', import.meta.url)) })
await controller.ready

let setting = '0'
let blockSettingsPut = false
let blockSvc = false
controller.shell = async (serial, command) => {
  assert.equal(serial, 'test-serial')
  if (command === 'settings get global stay_on_while_plugged_in') return setting
  const put = /^settings put global stay_on_while_plugged_in (\d+)$/.exec(command)
  if (put !== null) {
    if (blockSettingsPut) throw new Error('settings put blocked')
    setting = put[1]
    return ''
  }
  const svc = /^svc power stayon (true|false)$/.exec(command)
  if (svc !== null) {
    if (blockSvc) throw new Error('svc power stayon blocked')
    setting = svc[1] === 'true' ? '15' : '0'
    return ''
  }
  throw new Error(`unexpected shell command: ${command}`)
}

assert.deepEqual(await controller.readStayAwake('test-serial'), { on: false, value: '0' })
setting = 'null'
assert.deepEqual(await controller.readStayAwake('test-serial'), { on: false, value: '0' })
setting = '7'
assert.deepEqual(await controller.readStayAwake('test-serial'), { on: true, value: '7' })

const enabled = await controller.setStayAwake('test-serial', true)
assert.equal(enabled.requested, true)
assert.equal(enabled.applied, true)
assert.equal(enabled.on, true)
assert.equal(setting, '7')

const disabled = await controller.setStayAwake('test-serial', false)
assert.equal(disabled.requested, false)
assert.equal(disabled.applied, true)
assert.equal(disabled.on, false)
assert.equal(setting, '0')

// ROMs that reject `settings put` fall back to `svc power stayon`.
blockSettingsPut = true
setting = '0'
const fallbackOn = await controller.setStayAwake('test-serial', true)
assert.equal(fallbackOn.applied, true)
assert.equal(fallbackOn.on, true)
assert.equal(setting, '15')
const fallbackOff = await controller.setStayAwake('test-serial', false)
assert.equal(fallbackOff.applied, true)
assert.equal(fallbackOff.on, false)
assert.equal(setting, '0')
blockSettingsPut = false

// Neither write taking effect reports failure with the verified current state.
controller.shell = async (serial, command) => {
  assert.equal(serial, 'test-serial')
  if (command === 'settings get global stay_on_while_plugged_in') return '0'
  if (command.startsWith('settings put global stay_on_while_plugged_in ')) return ''
  if (command.startsWith('svc power stayon ')) throw new Error('svc blocked')
  throw new Error(`unexpected shell command: ${command}`)
}
const failed = await controller.setStayAwake('test-serial', true)
assert.equal(failed.applied, false)
assert.equal(failed.on, false)
assert.match(failed.detail, /svc blocked|stay_on_while_plugged_in/)

controller.shell = async () => { throw new Error('adb gone') }
await assert.rejects(() => controller.readStayAwake('test-serial'), /adb gone/)

console.log('stay-awake tests passed')

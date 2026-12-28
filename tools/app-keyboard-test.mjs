/**
 * Offline integration tests for APP-mode virtual keyboard field/IME routing.
 * Uses a real AndroidController with a stub device hub; no Android device.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AppDeviceManager } from '../plugin/lib/app-devices.js'
import { AndroidController } from '../plugin/lib/device.js'
import { InputSessionStore } from '../plugin/lib/input.js'
import { createOps } from '../plugin/lib/ops.js'

const deviceId = 'A'.repeat(43)
const appSerial = `app:${deviceId}`
const calls = []
const capabilities = [
  'ime.get', 'ime.set', 'input.key', 'input.key.repeat', 'input.text', 'input.wake',
  'ui.field',
]
const device = {
  deviceId,
  serial: appSerial,
  name: '测试 APP 手机',
  model: 'KB2000',
  manufacturer: 'OnePlus',
  androidVersion: '14',
  appVersion: '0.3.0',
  scopes: ['observe', 'input'],
  capabilities,
  online: true,
  connection: { online: true, scopes: ['observe', 'input'], capabilities: capabilities.slice() },
}
const pairing = { listDevices: () => [device] }
const hub = {
  describe(id) {
    return id === deviceId ? device.connection : { online: false, ready: false }
  },
  async request(id, method, params, options) {
    calls.push({ id, method, params, options })
    if (method === 'ui.field') {
      return {
        ok: true,
        found: true,
        editable: true,
        masked: false,
        text: '你好hello',
        hint: '',
        selectionStart: 7,
        selectionEnd: 7,
        packageName: 'com.example.app',
        className: 'EditText',
        resourceId: 'com.example.app:id/search',
        windowId: 1,
        bounds: '0,120,200,180',
        fieldKey: 'com.example.app|com.example.app:id/search|EditText|1',
      }
    }
    if (method === 'ime.get') {
      return {
        shown: true,
        editable: true,
        inputType: 0x1,
        imeOptions: 0x6,
        action: 6,
        confirmable: true,
        multiline: false,
        view: 'com.example.app/.MainActivity',
        ime: 'com.example/.IME',
        fieldId: '0xabc',
        fieldName: 'search',
      }
    }
    if (method === 'ime.set') {
      const use = params.action === 'use-adb-keyboard'
      return {
        ok: true,
        action: params.action,
        installed: true,
        changed: use,
        restored: !use,
        current: use ? 'com.android.adbkeyboard/.AdbIME' : 'com.example/.IME',
      }
    }
    if (method === 'input.wake') return { locked: false, awake: true }
    if (method === 'input.key') return {}
    if (method === 'input.text') {
      return { method: 'input', characters: [...params.text].length, cleared: params.clear === true }
    }
    return {}
  },
}

const dir = mkdtempSync(join(tmpdir(), 'dsh-app-keyboard-'))
const controller = new AndroidController({ stateDir: dir })
controller.adb = { devices: async () => [] }
controller.appDevices = new AppDeviceManager({ pairing, hub })
await controller.ready
await controller.selectDevice(appSerial)
controller.shell = async () => {
  throw new Error('adb shell must not be used for APP keyboard routes')
}

const inputSessions = new InputSessionStore()
const ops = createOps({
  controller,
  scrcpy: { control: null },
  inputSessions,
  hub: { lastFrame: null },
  fieldHelper: {
    async readField() {
      throw new Error('adb field helper must not be used for APP devices')
    },
  },
  logger: { warn() {} },
})

try {
  const prepared = await ops['field.prepare']({ cursorEnd: true })
  assert.equal(prepared.ok, true)
  assert.equal(prepared.found, true)
  assert.equal(prepared.text, '你好hello')
  assert.equal(prepared.reader, 'helper')
  assert.equal(prepared.fieldId, '0xabc')
  assert.equal(prepared.cursorEnded, true)
  assert.equal(typeof prepared.sessionId, 'string')
  assert.deepEqual(calls.find(call => call.method === 'ime.get').options.scopes, [])
  assert.deepEqual(calls.find(call => call.method === 'ui.field').options.scopes, ['observe'])
  const endCall = calls.find(call => call.method === 'input.key' && call.params.keycode === 123)
  assert.ok(endCall)
  assert.equal(endCall.params.repeat, 1)
  assert.ok(endCall.options.scopes.includes('input'))

  const ime = await ops['ime.get']()
  assert.equal(ime.editable, true)
  assert.equal(ime.confirmable, true)
  assert.equal(ime.fieldId, '0xabc')

  const fieldRead = await ops['field.read']()
  assert.equal(fieldRead.found, true)
  assert.equal(fieldRead.text, '你好hello')

  const keyCallsBefore = calls.filter(call => call.method === 'input.key').length
  const textCallsBefore = calls.filter(call => call.method === 'input.text').length
  const synced = await ops.input({
    sessionId: prepared.sessionId,
    revision: 1,
    text: '你好hellox',
  })
  assert.equal(synced.ok, true)
  assert.equal(synced.via, 'app')
  const newKeyCalls = calls.filter(call => call.method === 'input.key').slice(keyCallsBefore)
  assert.ok(newKeyCalls.some(call => call.params.keycode === 123))
  const newTextCalls = calls.filter(call => call.method === 'input.text').slice(textCallsBefore)
  assert.deepEqual(newTextCalls.at(-1).params, { text: 'x', clear: false })

  const submitKeyCallsBefore = calls.filter(call => call.method === 'input.key').length
  const submitted = await ops.input({
    sessionId: prepared.sessionId,
    revision: 2,
    text: '你好hell',
    submit: true,
  })
  assert.equal(submitted.ok, true)
  assert.equal(submitted.via, 'app')
  const submitKeyCalls = calls.filter(call => call.method === 'input.key').slice(submitKeyCallsBefore)
  assert.ok(submitKeyCalls.some(call => call.params.keycode === 67 && call.params.repeat === 2))
  assert.ok(submitKeyCalls.some(call => call.params.keycode === 66 && call.params.repeat === 1))

  const batchCallsBefore = calls.filter(call => call.method === 'input.key').length
  const batched = await ops.text({ backspaces: 150 })
  assert.equal(batched.ok, true)
  assert.equal(batched.via, 'app')
  const batchCalls = calls.filter(call => call.method === 'input.key').slice(batchCallsBefore)
    .filter(call => call.params.keycode === 67 && call.params.repeat > 1)
  assert.deepEqual(batchCalls.map(call => call.params.repeat), [100, 50])

  const imeSet = await ops['ime.set']({ action: 'use-adb-keyboard' })
  assert.equal(imeSet.ok, true)
  assert.equal(imeSet.changed, true)
  assert.ok(calls.find(call => call.method === 'ime.set').options.scopes.includes('input'))

  // Old helpers without the new capabilities get a clear upgrade error and
  // retain single-key fallback behavior instead of touching adb.
  device.capabilities = capabilities.filter(capability => capability === 'input.key'
    || capability === 'input.text' || capability === 'input.wake')
  device.connection.capabilities = device.capabilities.slice()
  const oldFieldRead = await ops['field.read']()
  assert.equal(oldFieldRead.found, false)
  assert.match(oldFieldRead.error, /升级 helper/)
  await assert.rejects(() => ops['field.prepare']({}), /升级 helper/)
  const beforeLegacyKeys = calls.filter(call => call.method === 'input.key').length
  await controller.inputKey(appSerial, 67, 2)
  const legacyKeys = calls.filter(call => call.method === 'input.key').slice(beforeLegacyKeys)
  assert.equal(legacyKeys.length, 2)
  assert.ok(legacyKeys.every(call => call.params.keycode === 67 && !('repeat' in call.params)))

  console.log('ok - APP keyboard field/IME routing and legacy helper fallbacks')
} finally {
  rmSync(dir, { recursive: true, force: true })
}

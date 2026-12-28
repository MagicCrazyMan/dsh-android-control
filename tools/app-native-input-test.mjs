/**
 * Offline tests for native APP-mode input routing: accessibility text edits,
 * native navigation/volume keys and skipping Shizuku-only wake when absent.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AppDeviceManager } from '../plugin/lib/app-devices.js'
import { AndroidController } from '../plugin/lib/device.js'
import { InputSessionStore } from '../plugin/lib/input.js'
import { createOps } from '../plugin/lib/ops.js'

const deviceId = 'B'.repeat(43)
const appSerial = `app:${deviceId}`
const calls = []
const operationStates = {
  'ui.field': { available: true, backend: 'native' },
  'ui.field.setText': { available: true, backend: 'native' },
  'ui.field.imeAction': { available: true, backend: 'native' },
  'ime.get': { available: true, backend: 'native' },
  'input.global': { available: true, backend: 'native' },
  'input.volume': { available: true, backend: 'native' },
  'input.tap': { available: true, backend: 'native' },
  'input.wake': { available: false, reason: 'shizuku-not-authorized' },
  'input.key': { available: false, reason: 'shizuku-not-authorized' },
  'input.text': { available: false, reason: 'shizuku-not-authorized' },
}
const capabilities = Object.entries(operationStates)
  .filter(([, value]) => value.available === true)
  .map(([name]) => name)
const scopes = ['observe', 'input']
const connection = {
  online: true,
  scopes,
  capabilities: capabilities.slice(),
  operationStates,
  backendStates: { shizuku: 'not-authorized' },
}
const device = {
  deviceId,
  serial: appSerial,
  name: '原生测试手机',
  model: 'KB2000',
  manufacturer: 'OnePlus',
  androidVersion: '14',
  appVersion: '0.4.0',
  scopes,
  capabilities: capabilities.slice(),
  operationStates,
  backendStates: { shizuku: 'not-authorized' },
  online: true,
  connection,
}
const field = {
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
const pairing = { listDevices: () => [device] }
const hub = {
  describe(id) {
    return id === deviceId ? connection : { online: false, ready: false }
  },
  async request(id, method, params, options) {
    calls.push({ id, method, params, options })
    if (method === 'ui.field') return { ...field }
    if (method === 'ui.field.setText') {
      return { ...field, text: params.text, selectionStart: params.selectionStart, selectionEnd: params.selectionEnd }
    }
    if (method === 'ui.field.imeAction') return { performed: true }
    if (method === 'ime.get') {
      return {
        shown: true,
        editable: true,
        inputType: 1,
        imeOptions: 0,
        action: 6,
        confirmable: true,
        multiline: false,
        view: 'EditText',
        ime: 'com.example/.IME',
        fieldId: '',
        fieldName: 'search',
      }
    }
    if (method === 'input.global' || method === 'input.volume' || method === 'input.tap') return {}
    if (method === 'input.key' || method === 'input.text' || method === 'input.wake') {
      throw new Error(`Shizuku-only method must not be called: ${method}`)
    }
    return {}
  },
}

const dir = mkdtempSync(join(tmpdir(), 'dsh-app-native-input-'))
const controller = new AndroidController({ stateDir: dir })
controller.adb = { devices: async () => [] }
controller.appDevices = new AppDeviceManager({ pairing, hub })
await controller.ready
await controller.selectDevice(appSerial)
controller.shell = async () => {
  throw new Error('adb shell must not be used for APP native input')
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
  // Native navigation and volume do not inject key events through Shizuku.
  await controller.inputKey(appSerial, 4, 1)
  await controller.inputKey(appSerial, 24, 2)
  assert.equal(calls.filter(call => call.method === 'input.key').length, 0)
  assert.deepEqual(calls.find(call => call.method === 'input.global').params, { action: 'back' })
  assert.equal(calls.filter(call => call.method === 'input.volume').length, 2)
  assert.deepEqual(calls.find(call => call.method === 'input.volume').params, { stream: 'media', direction: 'up' })

  // A pre-action wake is optional; native actions proceed without Shizuku.
  calls.length = 0
  const awake = await controller.ensureAwake(appSerial)
  assert.deepEqual(awake, { locked: false })
  assert.equal(calls.length, 0)

  // Full-field replacement through accessibility (Unicode included).
  calls.length = 0
  const typed = await controller.inputText(appSerial, '新文本', { clear: true })
  assert.equal(typed.method, 'accessibility')
  assert.equal(calls.filter(call => call.method === 'input.text').length, 0)
  const setText = calls.find(call => call.method === 'ui.field.setText')
  assert.equal(setText.params.text, '新文本')
  assert.equal(setText.params.selectionStart, 3)
  assert.equal(setText.params.selectionEnd, 3)

  calls.length = 0
  const appended = await controller.inputText(appSerial, '!', { clear: false })
  assert.equal(appended.method, 'accessibility')
  assert.equal(calls.find(call => call.method === 'ui.field.setText').params.text, '你好hello!')

  // Preparing an input session moves the cursor to the end with setText.
  calls.length = 0
  const prepared = await ops['field.prepare']({ cursorEnd: true })
  assert.equal(prepared.found, true)
  assert.equal(prepared.cursorEnded, true)
  const prepareSetText = calls.find(call => call.method === 'ui.field.setText')
  assert.equal(prepareSetText.params.text, '你好hello')
  assert.equal(prepareSetText.params.selectionStart, 7)
  assert.equal(prepareSetText.params.selectionEnd, 7)

  // Full-text session sync + submit use native setText/imeAction only.
  calls.length = 0
  const applied = await ops.input({
    sessionId: prepared.sessionId,
    revision: 1,
    text: '你好世界',
    submit: true,
  })
  assert.equal(applied.ok, true)
  assert.equal(applied.via, 'app')
  assert.equal(calls.filter(call => call.method === 'input.key').length, 0)
  assert.equal(calls.filter(call => call.method === 'input.text').length, 0)
  assert.equal(calls.find(call => call.method === 'ui.field.setText').params.text, '你好世界')
  assert.equal(calls.filter(call => call.method === 'ui.field.imeAction').length, 1)
} finally {
  rmSync(dir, { recursive: true, force: true })
}

console.log('APP native input routing tests passed')

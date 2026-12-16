import assert from 'node:assert/strict'
import { createOps } from '../plugin/lib/ops.js'
import { InputSessionStore } from '../plugin/lib/input.js'

const shells = []
const controller = {
  async resolve() { return { serial: 'test-serial', transport: 'usb' } },
  async exclusive(task) { return task() },
  async ensureAwake() { return { locked: false } },
  async shell(serial, command) {
    shells.push(command)
    if (command.includes('dumpsys input_method')) {
      return 'mIsInputViewShown=true\nmInputEditorInfo: inputType=0x1 imeOptions=0x6 fieldId=0xabc\nmServedView=com.foo/Bar\nmCurMethodId=com.android.adbkeyboard/.AdbIME'
    }
    return ''
  },
  async deviceSize() { return { width: 1080, height: 2400 } },
  async inputText() {},
  async focusedFieldText() {
    return { found: true, text: 'hello', masked: false, class: 'EditText', fieldKey: 'k' }
  },
  async secureWindow() { return { secure: true, window: 'com.bank/.Main' } },
  imeCache: null,
}
const scrcpy = { control: null }
const hub = { lastFrame: { deviceWidth: 1080, deviceHeight: 2400, width: 540, height: 1200 } }
const fieldHelper = { async readField() { return null } }
const inputSessions = new InputSessionStore()
const ops = createOps({ controller, scrcpy, inputSessions, hub, fieldHelper, logger: { warn() {} } })

await assert.rejects(() => ops.key({ keycode: 0 }), error => error.status === 400 && /valid keycode/.test(error.message))
const keyResult = await ops.key({ keycode: 4 })
assert.equal(keyResult.ok, true)
assert.equal(keyResult.via, 'adb')
assert.equal(keyResult.invalidated, true)

await assert.rejects(() => ops.tap({ x: 'bad', y: 1 }), error => error.status === 400)
const tapResult = await ops.tap({ normalized: true, x: 0.5, y: 0.5 })
assert.equal(tapResult.ok, true)
assert.equal(tapResult.via, 'adb')
assert.equal(tapResult.x, 540)
assert.ok(shells.includes('input tap 540 1200'))

await assert.rejects(() => ops.text({}), error => error.status === 400 && error.message === 'nothing to send')
const textResult = await ops.text({ text: 'abc' })
assert.equal(textResult.ok, true)

await assert.rejects(() => ops.input({}), error => error.status === 400)
const prepared = await ops['field.prepare']({ cursorEnd: false })
assert.equal(prepared.ok, true)
assert.equal(prepared.found, true)
assert.equal(prepared.text, 'hello')
assert.equal(typeof prepared.sessionId, 'string')
const synced = await ops.input({ sessionId: prepared.sessionId, revision: 1, text: 'hellox' })
assert.equal(synced.ok, true)
assert.equal(synced.appliedRevision, 1)
const stale = await ops.input({ sessionId: prepared.sessionId, revision: 1, text: 'helloy' })
assert.equal(stale.ok, true)
assert.equal(stale.stale, true)
await assert.rejects(
  () => ops.input({ sessionId: 'other', revision: 2, text: 'z' }),
  error => error.status === 409 && error.extra?.needResync === true && /resync required/.test(error.message),
)

const ime = await ops['ime.get']()
assert.equal(ime.editable, true)
assert.equal(ime.confirmable, true)
assert.equal(ime.fieldId, '0xabc')

const secure = await ops['secure.get']()
assert.equal(secure.secure, true)
assert.equal(secure.window, 'com.bank/.Main')
assert.equal(typeof secure.at, 'number')

const wake = await ops.wake()
assert.equal(wake.ok, true)
assert.equal(wake.locked, false)

const drag = await ops.drag({ fromX: 0.1, fromY: 0.2, toX: 0.3, toY: 0.4, durationMs: 800 })
assert.equal(drag.ok, true)
assert.ok(shells.some(command => command.startsWith('input draganddrop')))

console.log('ops tests passed')

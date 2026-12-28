import assert from 'node:assert/strict'
import { setTimeout as sleep } from 'node:timers/promises'
import { createOps } from '../plugin/lib/ops.js'
import { InputSessionStore } from '../plugin/lib/input.js'

const shells = []
const adbInputShells = () => shells.filter(command => command.startsWith('input ')).length
const controller = {
  async resolve() { return { serial: 'test-serial', transport: 'usb' } },
  async exclusive(task) { return task() },
  async ensureAwake() { return { locked: false } },
  async shell(serial, command) {
    shells.push(command)
    if (command.includes('dumpsys input_method')) {
      return [
        'mIsInputViewShown=true',
        'mInputEditorInfo:',
        '  inputType=0x1 imeOptions=0x6 privateImeOptions=null',
        '  packageName=com.foo autofillId=0 fieldId=1234 fieldName=null',
        'mServedView=com.foo/Bar',
        'mCurMethodId=com.android.adbkeyboard/.AdbIME',
      ].join('\n')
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

await assert.rejects(
  () => ops.scroll({ x: 0.5, y: 0.5, vScroll: 1 }),
  error => error.status === 409 && /control channel/.test(error.message),
)
const scrollShellCount = shells.length
const scrollCalls = []
scrcpy.control = {
  ready: true,
  async scrollNormalized(...args) { scrollCalls.push(args) },
}
await assert.rejects(() => ops.scroll(null), error => error.status === 400)
await assert.rejects(
  () => ops.scroll({ x: '0.5', y: 0.5, vScroll: 1 }),
  error => error.status === 400,
)
await assert.rejects(
  () => ops.scroll({ x: 0.5, y: 0.5, hScroll: null, vScroll: 1 }),
  error => error.status === 400,
)
await assert.rejects(() => ops.scroll({ y: 0.5, vScroll: 1 }), error => error.status === 400)
await assert.rejects(
  () => ops.scroll({ x: 0.5, y: 0.5, vScroll: 17 }),
  error => error.status === 400 && /within ±16/.test(error.message),
)
await assert.rejects(
  () => ops.scroll({ x: 0.5, y: 0.5, hScroll: 0, vScroll: 0 }),
  error => error.status === 400 && /nothing to scroll/.test(error.message),
)
const scrollResult = await ops.scroll({ x: 0.25, y: 0.75, vScroll: 0.25, hScroll: -1 })
assert.equal(scrollResult.ok, true)
assert.equal(scrollResult.via, 'scrcpy')
assert.deepEqual(scrollCalls.at(-1), [0.25, 0.75, 0.25, -1])
assert.equal(shells.length, scrollShellCount, 'scroll must never fall back to adb')

const clampedScroll = await ops.scroll({ x: 2, y: -1, vScroll: 0.5 })
assert.equal(clampedScroll.ok, true)
assert.deepEqual(scrollCalls.at(-1), [1, 0, 0.5, 0])
const scrollCallsBeforeHold = scrollCalls.length
scrcpy.control = {
  ready: true,
  holding: true,
  async scrollNormalized(...args) { scrollCalls.push(args) },
}
await assert.rejects(
  () => ops.scroll({ x: 0.5, y: 0.5, vScroll: 1 }),
  error => error.status === 409 && /hold/.test(error.message),
)
assert.equal(scrollCalls.length, scrollCallsBeforeHold)
scrcpy.control = {
  ready: true,
  async scrollNormalized() { throw new Error('control write failed') },
}
await assert.rejects(() => ops.scroll({ x: 0.5, y: 0.5, vScroll: 1 }), /control write failed/)
assert.equal(shells.length, scrollShellCount, 'a failed control write must not become a swipe')
scrcpy.control = null

// Raw multi-touch: validation, no adb fallback, atomic error mapping.
const shellsBeforeTouch = shells.length
const touchDown = { pointerId: 42, action: 'down', x: 0.5, y: 0.5 }
await assert.rejects(() => ops.touch(null), error => error.status === 400)
await assert.rejects(() => ops.touch({ events: [] }), error => error.status === 400)
await assert.rejects(() => ops.touch({ events: [touchDown, ...Array.from({ length: 32 }, () => touchDown)] }), error => error.status === 400)
await assert.rejects(() => ops.touch({ events: [{ ...touchDown, action: 'cancel' }] }), error => error.status === 400)
await assert.rejects(() => ops.touch({ events: [{ ...touchDown, pointerId: -1 }] }), error => error.status === 400)
await assert.rejects(() => ops.touch({ events: [{ ...touchDown, pointerId: 1.5 }] }), error => error.status === 400)
await assert.rejects(() => ops.touch({ events: [{ pointerId: 42, action: 'down', x: 0.5 }] }), error => error.status === 400)
await assert.rejects(() => ops.touch({ events: [{ ...touchDown, y: '0.5' }] }), error => error.status === 400)
await assert.rejects(
  () => ops.touch({ events: [touchDown] }),
  error => error.status === 409 && /video control channel/.test(error.message),
)
assert.equal(shells.length, shellsBeforeTouch, 'touch must never fall back to adb')

const touchCalls = []
const touchScrollCalls = []
const touchControl = {
  ready: true,
  holding: false,
  hasActivePointers: false,
  async touchNormalized(events) {
    touchCalls.push(events)
    return { count: events.length }
  },
  async scrollNormalized(...args) {
    touchScrollCalls.push(args)
  },
}
scrcpy.control = touchControl
const touchResult = await ops.touch({ events: [{ pointerId: 42, action: 'down', x: 2, y: -1 }] })
assert.equal(touchResult.ok, true)
assert.equal(touchResult.via, 'scrcpy')
assert.equal(touchResult.events, 1)
assert.deepEqual(touchCalls.at(-1), [{ pointerId: 42, action: 'down', x: 1, y: 0 }])

await ops.touch({ events: [{ pointerId: 42, action: 'up' }] })
assert.deepEqual(touchCalls.at(-1), [{ pointerId: 42, action: 'up' }])

touchControl.touchNormalized = async () => {
  throw Object.assign(new Error('too many pointers (max 10)'), { status: 409 })
}
await assert.rejects(
  () => ops.touch({ events: [touchDown] }),
  error => error.status === 409 && /too many pointers/.test(error.message),
)
touchControl.touchNormalized = async () => { throw new Error('control write failed') }
await assert.rejects(() => ops.touch({ events: [touchDown] }), error => error.status === 500)

touchControl.hasActivePointers = true
await assert.rejects(
  () => ops.scroll({ x: 0.5, y: 0.5, vScroll: 1 }),
  error => error.status === 409 && /touch gesture is active/.test(error.message),
)
assert.equal(touchScrollCalls.length, 0)
touchControl.hasActivePointers = false
assert.equal(shells.length, shellsBeforeTouch, 'touch/scroll errors must not inject adb input')

// Synthetic mouse pointer: validation, normalized coordinates, no adb fallback.
const inputShellsBeforeMouse = adbInputShells()
scrcpy.control = null
await assert.rejects(() => ops.mouse(null), error => error.status === 400)
await assert.rejects(() => ops.mouse({ action: 'scroll' }), error => error.status === 400)
await assert.rejects(
  () => ops.mouse({ action: 'down', x: 0.5, y: 0.5 }),
  error => error.status === 400 && /button/.test(error.message),
)
await assert.rejects(
  () => ops.mouse({ action: 'down', x: 0.5, y: 0.5, button: 'side' }),
  error => error.status === 400,
)
await assert.rejects(() => ops.mouse({ action: 'hover', y: 0.5 }), error => error.status === 400)
await assert.rejects(
  () => ops.mouse({ action: 'hover', x: 0.5, y: 0.5, button: 'left' }),
  error => error.status === 400,
)
await assert.rejects(
  () => ops.mouse({ action: 'hover', x: 0.5, y: 0.5 }),
  error => error.status === 409 && /video control channel/.test(error.message),
)
assert.equal(adbInputShells(), inputShellsBeforeMouse, 'mouse must never fall back to adb')

const mouseCalls = []
const mouseControl = {
  ready: true,
  async mouseHoverNormalized(x, y) { mouseCalls.push({ op: 'hover', x, y }) },
  async mouseMoveNormalized(x, y) { mouseCalls.push({ op: 'move', x, y }) },
  async mouseDownNormalized(x, y, button) { mouseCalls.push({ op: 'down', x, y, button }) },
  async mouseUpNormalized(x, y, button) { mouseCalls.push({ op: 'up', x, y, button }) },
  async releaseMouse() { mouseCalls.push({ op: 'release' }) },
}
scrcpy.control = mouseControl
assert.equal((await ops.mouse({ action: 'hover', x: 0.5, y: 0.5 })).via, 'scrcpy')
assert.deepEqual(mouseCalls.at(-1), { op: 'hover', x: 0.5, y: 0.5 })
await ops.mouse({ action: 'move', x: 2, y: -1 })
assert.deepEqual(mouseCalls.at(-1), { op: 'move', x: 1, y: 0 })
await ops.mouse({ action: 'down', x: 0.25, y: 0.75, button: 'right' })
assert.deepEqual(mouseCalls.at(-1), { op: 'down', x: 0.25, y: 0.75, button: 'right' })
await ops.mouse({ action: 'up', x: 0.25, y: 0.75, button: 'right' })
assert.deepEqual(mouseCalls.at(-1), { op: 'up', x: 0.25, y: 0.75, button: 'right' })
await ops.mouse({ action: 'up', button: 'left' })
assert.deepEqual(mouseCalls.at(-1), { op: 'up', x: undefined, y: undefined, button: 'left' })
await ops.mouse({ action: 'release' })
assert.deepEqual(mouseCalls.at(-1), { op: 'release' })
mouseControl.mouseDownNormalized = async () => {
  throw Object.assign(new Error('a mouse button is held'), { status: 409 })
}
await assert.rejects(
  () => ops.mouse({ action: 'down', x: 0.5, y: 0.5, button: 'left' }),
  error => error.status === 409 && /mouse button is held/.test(error.message),
)
mouseControl.mouseHoverNormalized = async () => { throw new Error('control write failed') }
await assert.rejects(() => ops.mouse({ action: 'hover', x: 0.5, y: 0.5 }), error => error.status === 500)
assert.equal(adbInputShells(), inputShellsBeforeMouse, 'mouse errors must not inject adb input')

// Explicit enable reports an SDK fallback when /dev/uhid is inaccessible.
const sdkEnable = await ops.mouse({ action: 'enable' })
assert.equal(sdkEnable.mode, 'sdk')
scrcpy.control = null

// UHID mouse: creation, absolute hover/button mapping, drag and teardown.
const uhidEvents = []
const uhidController = {
  async resolve() { return { serial: 'test-serial', transport: 'usb' } },
  async exclusive(task) { return task() },
  async ensureAwake() { return { locked: false } },
  async shell() { return 'ok' },
  async deviceSize() { return { width: 1080, height: 2400 } },
  async inputText() {},
  async focusedFieldText() { return null },
  async secureWindow() { return { secure: false } },
  imeCache: null,
}
const scrcpyUhid = {
  control: null,
  session: { serial: 'test-serial' },
  meta: { width: 540, height: 1200 },
}
const opsUhid = createOps({
  controller: uhidController,
  scrcpy: scrcpyUhid,
  inputSessions: new InputSessionStore(),
  hub,
  fieldHelper,
  logger: { warn() {} },
})
const uhidControl = {
  ready: true,
  uhidCreate(id, name, descriptor) {
    uhidEvents.push({ type: 'create', id, name, descriptorSize: descriptor.length })
  },
  uhidInput(id, data) {
    uhidEvents.push({ type: 'input', id, data: Buffer.from(data) })
  },
  uhidDestroy(id) { uhidEvents.push({ type: 'destroy', id }) },
  mouseHoverNormalized() { throw new Error('SDK mouse used despite UHID availability') },
  mouseMoveNormalized() { throw new Error('SDK mouse used despite UHID availability') },
  mouseDownNormalized() { throw new Error('SDK mouse used despite UHID availability') },
  mouseUpNormalized() { throw new Error('SDK mouse used despite UHID availability') },
  releaseMouse() { throw new Error('SDK mouse used despite UHID availability') },
}
scrcpyUhid.control = uhidControl
const uhidEnableReply = await opsUhid.mouse({ action: 'enable' })
assert.equal(uhidEnableReply.mode, 'uhid')
assert.deepEqual(
  uhidEvents.filter(event => event.type === 'create').map(event => event.id),
  [1, 2, 3, 4, 5, 6, 7],
)
assert.ok(uhidEvents.filter(event => event.type === 'create').every(event => event.descriptorSize > 0))
const clampEvent = uhidEvents.find(event => event.type === 'input')
assert.equal(clampEvent.id, 1)
assert.equal(clampEvent.data.length, 7)
assert.equal(clampEvent.data.readInt16LE(1), -32767)
assert.equal(clampEvent.data.readInt16LE(3), -32767)

uhidEvents.length = 0
await opsUhid.mouse({ action: 'hover', x: 0.5, y: 0.5 })
await sleep(40)
const hoverEvent = uhidEvents.find(event => event.type === 'input')
assert.equal(hoverEvent.id, 2)
assert.equal(hoverEvent.data.readInt16LE(1), 540)
assert.equal(hoverEvent.data.readInt16LE(3), 1200)

uhidEvents.length = 0
await opsUhid.mouse({ action: 'down', x: 0.25, y: 0.25, button: 'left' })
assert.deepEqual(
  uhidEvents.filter(event => event.type === 'input').map(event => event.id),
  [3, 7],
)
const syncEvent = uhidEvents.find(event => event.type === 'input' && event.id === 3)
assert.equal(syncEvent.data.readInt16LE(1), -270)
assert.equal(syncEvent.data.readInt16LE(3), -600)
const downEvent = uhidEvents.find(event => event.type === 'input' && event.id === 7)
assert.equal(downEvent.data[0], 1)
assert.equal(downEvent.data.readInt16LE(1), 0)

uhidEvents.length = 0
await opsUhid.mouse({ action: 'up', x: 0.25, y: 0.25, button: 'left' })
assert.equal(uhidEvents.at(-1).id, 7)
assert.equal(uhidEvents.at(-1).data[0], 0)

uhidEvents.length = 0
await opsUhid.mouse({ action: 'down', x: 0.25, y: 0.25, button: 'left' })
uhidEvents.length = 0
await opsUhid.mouse({ action: 'move', x: 0.5, y: 0.5 })
const dragEvent = uhidEvents.at(-1)
assert.equal(dragEvent.id, 7)
assert.equal(dragEvent.data[0], 1)
assert.equal(dragEvent.data.readInt16LE(1), 270)
assert.equal(dragEvent.data.readInt16LE(3), 600)
uhidEvents.length = 0
await opsUhid.mouse({ action: 'up', x: 0.25, y: 0.25, button: 'left' })
const dragUpEvents = uhidEvents.filter(event => event.type === 'input')
assert.equal(dragUpEvents.length, 2)
assert.equal(dragUpEvents[0].data[0], 1)
assert.equal(dragUpEvents[0].data.readInt16LE(1), -270)
assert.equal(dragUpEvents[0].data.readInt16LE(3), -600)
assert.equal(dragUpEvents[1].data[0], 0)

uhidEvents.length = 0
const uhidDisableReply = await opsUhid.mouse({ action: 'disable' })
assert.equal(uhidDisableReply.mode, 'none')
assert.deepEqual(
  uhidEvents.filter(event => event.type === 'destroy').map(event => event.id),
  [1, 2, 3, 4, 5, 6, 7],
)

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
assert.equal(ime.fieldId, '0x4d2')
assert.equal(ime.view, 'com.foo/Bar')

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

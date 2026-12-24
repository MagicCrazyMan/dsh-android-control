import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import {
  ScrcpyControl,
  encodeScroll,
  encodeUhidCreate,
  encodeUhidInput,
  encodeUhidDestroy,
} from '../plugin/lib/control.js'

// SCROLL wire layout of scrcpy-server v5.0.1:
// type(1), x(4), y(4), screenW(2), screenH(2), hscroll(2), vscroll(2), buttons(4).
const frame = encodeScroll(540, 1200, 1080, 2400, 0, 1)
assert.equal(frame.length, 21)
assert.equal(frame.readUInt8(0), 3)
assert.equal(frame.readInt32BE(1), 540)
assert.equal(frame.readInt32BE(5), 1200)
assert.equal(frame.readUInt16BE(9), 1080)
assert.equal(frame.readUInt16BE(11), 2400)
assert.equal(frame.readInt16BE(13), 0)
assert.equal(frame.readInt16BE(15), 2048)
assert.equal(frame.readUInt32BE(17), 0)

// The server decodes i16 fixed point in [-1, 1] and multiplies by 16, so one
// wheel unit is 1/16 here and fractional trackpad values stay representable.
const fractional = encodeScroll(0, 0, 1080, 2400, 0.25, -0.25)
assert.equal(fractional.readInt16BE(13), 512)
assert.equal(fractional.readInt16BE(15), -512)
const bounds = encodeScroll(0, 0, 1080, 2400, 16, -16)
assert.equal(bounds.readInt16BE(13), 32767)
assert.equal(bounds.readInt16BE(15), -32767)

// UHID frames of scrcpy-server v5.0.1:
// CREATE type 12, id u16, vendor u16, product u16, name (u8 length + UTF-8),
// report descriptor (u16 length + bytes);
// INPUT type 13, id u16, size u16, report bytes; DESTROY type 14, id u16.
const uhidDesc = Buffer.from([0x05, 0x01, 0x09, 0x02])
const uhidCreate = encodeUhidCreate(7, 'dsh-mouse-7', uhidDesc, { vendorId: 0x1234, productId: 0x5678 })
assert.equal(uhidCreate.readUInt8(0), 12)
assert.equal(uhidCreate.readUInt16BE(1), 7)
assert.equal(uhidCreate.readUInt16BE(3), 0x1234)
assert.equal(uhidCreate.readUInt16BE(5), 0x5678)
assert.equal(uhidCreate.readUInt8(7), 11)
assert.equal(uhidCreate.subarray(8, 19).toString('utf8'), 'dsh-mouse-7')
assert.equal(uhidCreate.readUInt16BE(19), 4)
assert.deepEqual([...uhidCreate.subarray(21)], [...uhidDesc])
assert.equal(uhidCreate.length, 1 + 2 + 2 + 2 + 1 + 11 + 2 + 4)
const uhidInput = encodeUhidInput(7, Buffer.from([1, 0x34, 0x12, 0, 0, 0, 0]))
assert.equal(uhidInput.readUInt8(0), 13)
assert.equal(uhidInput.readUInt16BE(1), 7)
assert.equal(uhidInput.readUInt16BE(3), 7)
assert.equal(uhidInput.length, 12)
const uhidDestroy = encodeUhidDestroy(7)
assert.deepEqual([...uhidDestroy], [14, 0, 7])
assert.throws(() => encodeUhidCreate(-1, 'x', uhidDesc), /u16/)
assert.throws(() => encodeUhidInput(7, Buffer.alloc(4097)), /too large/)

class FakeSocket extends EventEmitter {
  constructor() {
    super()
    this.writes = []
    this.destroyed = false
    this.writable = true
  }

  setNoDelay() {}

  write(buffer) {
    this.writes.push(Buffer.from(buffer))
    return true
  }

  destroy() {
    this.destroyed = true
  }
}

const socket = new FakeSocket()
const control = new ScrcpyControl()
control.attach(socket, { width: 1080, height: 2400 })
assert.equal(control.ready, true)

await control.scrollNormalized(0.5, 0.5, 1, 0)
assert.equal(socket.writes.length, 1)
const centered = socket.writes[0]
assert.equal(centered.readUInt8(0), 3)
assert.equal(centered.readInt32BE(1), 540)
assert.equal(centered.readInt32BE(5), 1200)
assert.equal(centered.readInt16BE(13), 0)
assert.equal(centered.readInt16BE(15), 2048)

await control.scrollNormalized(-1, 2, -16, 16)
const clamped = socket.writes[1]
assert.equal(clamped.readInt32BE(1), 0)
assert.equal(clamped.readInt32BE(5), 2399)
assert.equal(clamped.readInt16BE(13), 32767)
assert.equal(clamped.readInt16BE(15), -32767)

await control.holdNormalized(0.5, 0.5)
const heldWrites = socket.writes.length
await assert.rejects(() => control.scrollNormalized(0.5, 0.5, 1), /hold is active/)
assert.equal(socket.writes.length, heldWrites)
await control.releaseNormalized(0.5, 0.5)
await control.scrollNormalized(0.5, 0.5, 1)
assert.equal(socket.writes.length, heldWrites + 2)

// Multi-touch uses raw ACTION_DOWN/MOVE/UP; scrcpy-server itself converts
// secondary pointers to ACTION_POINTER_DOWN/UP. Never pre-encode pointer
// index actions here.
function touchFrame(buffer) {
  assert.equal(buffer.length, 32)
  assert.equal(buffer.readUInt8(0), 2)
  return {
    action: buffer.readUInt8(1),
    pointerId: buffer.readBigUInt64BE(2),
    x: buffer.readInt32BE(10),
    y: buffer.readInt32BE(14),
    pressure: buffer.readUInt16BE(22),
  }
}

const multiStart = socket.writes.length
await control.touchNormalized([
  { pointerId: 101, action: 'down', x: 0.25, y: 0.5 },
  { pointerId: 102, action: 'down', x: 0.75, y: 0.5 },
  { pointerId: 101, action: 'move', x: 0.3, y: 0.5 },
])
const multiFrames = socket.writes.slice(multiStart).map(touchFrame)
assert.deepEqual(multiFrames.map(frame => frame.action), [0, 0, 2])
assert.deepEqual(multiFrames.map(frame => frame.pointerId), [101n, 102n, 101n])
assert.equal(multiFrames[0].x, 270)
assert.equal(multiFrames[0].y, 1200)
assert.equal(multiFrames[2].x, 324)
assert.equal(multiFrames[0].pressure, 65535)
assert.equal(control.hasActivePointers, true)
assert.equal(control.holding, false)
await assert.rejects(() => control.scrollNormalized(0.5, 0.5, 1), /touch gesture is active/)

// The whole batch is validated before anything is written.
const beforeBadBatch = socket.writes.length
await assert.rejects(
  () => control.touchNormalized([
    { pointerId: 103, action: 'down', x: 0.1, y: 0.1 },
    { pointerId: 999, action: 'move', x: 0.2, y: 0.2 },
  ]),
  /not down/,
)
await assert.rejects(
  () => control.touchNormalized([{ pointerId: 101, action: 'down', x: 0.1, y: 0.1 }]),
  /already down/,
)
await assert.rejects(
  () => control.touchNormalized([{ pointerId: -1, action: 'down', x: 0.1, y: 0.1 }]),
  /non-negative/,
)
assert.equal(socket.writes.length, beforeBadBatch)

// An UP without coordinates lifts the pointer at its last position.
const beforeUp = socket.writes.length
await control.touchNormalized([{ pointerId: 101, action: 'up' }])
const upFrame = touchFrame(socket.writes[beforeUp])
assert.equal(upFrame.action, 1)
assert.equal(upFrame.pointerId, 101n)
assert.equal(upFrame.x, 324)
assert.equal(upFrame.y, 1200)
assert.equal(upFrame.pressure, 0)
assert.equal(control.hasActivePointers, true)

// A virtual-finger hold can coexist with an extra raw pointer.
await control.touchNormalized([{ pointerId: 102, action: 'up' }])
await control.holdNormalized(0.5, 0.5)
await control.touchNormalized([
  { pointerId: 400, action: 'down', x: 0.6, y: 0.4 },
  { pointerId: 400, action: 'up', x: 0.65, y: 0.45 },
])
assert.equal(control.holding, true)
assert.equal(control.hasActivePointers, true)
await assert.rejects(() => control.tapNormalized(0.2, 0.2), /hold is active/)
await control.releaseNormalized(0.5, 0.5)
assert.equal(control.hasActivePointers, false)

// Mouse injection uses scrcpy's synthetic mouse pointer (protocol id -1) and
// the actionButton/buttons fields of the touch message. Hover is
// ACTION_HOVER_MOVE(7); the server keeps SOURCE_MOUSE for hover and any
// non-primary button while mapping a primary-only press to touchscreen.
function mouseFrame(buffer) {
  assert.equal(buffer.length, 32)
  assert.equal(buffer.readUInt8(0), 2)
  return {
    action: buffer.readUInt8(1),
    pointerId: buffer.readBigUInt64BE(2),
    x: buffer.readInt32BE(10),
    y: buffer.readInt32BE(14),
    pressure: buffer.readUInt16BE(22),
    actionButton: buffer.readUInt32BE(24),
    buttons: buffer.readUInt32BE(28),
  }
}

const mouseStart = socket.writes.length
await control.mouseHoverNormalized(0.5, 0.5)
const hoverFrame = mouseFrame(socket.writes[mouseStart])
assert.equal(hoverFrame.action, 7)
assert.equal(hoverFrame.pointerId, 0xffffffffffffffffn)
assert.equal(hoverFrame.x, 540)
assert.equal(hoverFrame.y, 1200)
assert.equal(hoverFrame.pressure, 65535)
assert.equal(hoverFrame.actionButton, 0)
assert.equal(hoverFrame.buttons, 0)
assert.equal(control.hasActivePointers, false)

const mouseDownStart = socket.writes.length
await control.mouseDownNormalized(0.25, 0.5, 'left')
const mouseDownFrame = mouseFrame(socket.writes[mouseDownStart])
assert.equal(mouseDownFrame.action, 0)
assert.equal(mouseDownFrame.pointerId, 0xffffffffffffffffn)
assert.equal(mouseDownFrame.actionButton, 1)
assert.equal(mouseDownFrame.buttons, 1)
assert.equal(control.hasActivePointers, true)
await assert.rejects(() => control.scrollNormalized(0.5, 0.5, 1), /mouse button is held/)
await assert.rejects(() => control.tapNormalized(0.5, 0.5), /mouse button is held/)
await assert.rejects(
  () => control.touchNormalized([{ pointerId: 700, action: 'down', x: 0.5, y: 0.5 }]),
  /mouse button is held/,
)
await assert.rejects(() => control.mouseHoverNormalized(0.5, 0.5), /mouse button is held/)

await control.mouseMoveNormalized(0.75, 0.5)
const mouseMoveFrame = mouseFrame(socket.writes.at(-1))
assert.equal(mouseMoveFrame.action, 2)
assert.equal(mouseMoveFrame.x, 809)
assert.equal(mouseMoveFrame.actionButton, 0)
assert.equal(mouseMoveFrame.buttons, 1)

await control.mouseUpNormalized(undefined, undefined, 'left')
const mouseUpFrame = mouseFrame(socket.writes.at(-1))
assert.equal(mouseUpFrame.action, 1)
assert.equal(mouseUpFrame.x, 809)
assert.equal(mouseUpFrame.y, 1200)
assert.equal(mouseUpFrame.pressure, 0)
assert.equal(mouseUpFrame.actionButton, 1)
assert.equal(mouseUpFrame.buttons, 0)
assert.equal(control.hasActivePointers, false)

// Secondary (right) and tertiary (middle) buttons keep their bit in
// actionButton and the held-button mask; releasing one button lifts it alone.
await control.mouseDownNormalized(0.5, 0.5, 'left')
await control.mouseDownNormalized(0.5, 0.5, 'right')
const chordFrame = mouseFrame(socket.writes.at(-1))
assert.equal(chordFrame.actionButton, 2)
assert.equal(chordFrame.buttons, 3)
await control.mouseUpNormalized(0.5, 0.5, 'right')
const chordUpFrame = mouseFrame(socket.writes.at(-1))
assert.equal(chordUpFrame.actionButton, 2)
assert.equal(chordUpFrame.buttons, 1)
await control.releaseMouse()
const releaseMouseFrame = mouseFrame(socket.writes.at(-1))
assert.equal(releaseMouseFrame.action, 1)
assert.equal(releaseMouseFrame.actionButton, 1)
assert.equal(releaseMouseFrame.buttons, 0)
assert.equal(control.hasActivePointers, false)

await control.mouseDownNormalized(0.5, 0.5, 'middle')
assert.equal(mouseFrame(socket.writes.at(-1)).actionButton, 4)
await assert.rejects(() => control.mouseDownNormalized(0.5, 0.5, 'side'), /unknown mouse button/)
await control.mouseUpNormalized(0.5, 0.5, 'middle')
await assert.rejects(() => control.mouseUpNormalized(0.5, 0.5, 'middle'), /mouse button is not down/)

// A live touch pointer blocks mouse injection (scrcpy-server cannot mix
// pointer sources in one event).
await control.touchNormalized([{ pointerId: 702, action: 'down', x: 0.5, y: 0.5 }])
await assert.rejects(() => control.mouseDownNormalized(0.5, 0.5, 'left'), /touch gesture is active/)
await assert.rejects(() => control.mouseHoverNormalized(0.5, 0.5), /touch gesture is active/)
await control.touchNormalized([{ pointerId: 702, action: 'up' }])

// Server limit: at most 10 active pointers.
const ten = []
for (let index = 0; index < 10; index += 1) {
  ten.push({ pointerId: 500 + index, action: 'down', x: 0.1 + index * 0.01, y: 0.5 })
}
await control.touchNormalized(ten)
const beforeOverflow = socket.writes.length
await assert.rejects(
  () => control.touchNormalized([{ pointerId: 600, action: 'down', x: 0.5, y: 0.5 }]),
  /too many pointers/,
)
assert.equal(socket.writes.length, beforeOverflow)

// Detach lifts every remaining pointer before destroying the socket.
const beforeDetach = socket.writes.length
control.detach()
assert.equal(control.ready, false)
assert.equal(control.hasActivePointers, false)
const detachUps = socket.writes.slice(beforeDetach).map(touchFrame)
assert.equal(detachUps.length, 10)
assert.ok(detachUps.every(frame => frame.action === 1 && frame.pressure === 0))
assert.deepEqual(new Set(detachUps.map(frame => frame.pointerId)), new Set(ten.map(item => BigInt(item.pointerId))))

// Detach also lifts a held mouse button (a disconnect must not leave the
// phone thinking a button is still pressed).
const mouseSocket = new FakeSocket()
const mouseControl = new ScrcpyControl()
mouseControl.attach(mouseSocket, { width: 1080, height: 2400 })
await mouseControl.mouseDownNormalized(0.5, 0.5, 'right')
mouseControl.detach()
const mouseDetachUp = mouseFrame(mouseSocket.writes.at(-1))
assert.equal(mouseDetachUp.action, 1)
assert.equal(mouseDetachUp.pointerId, 0xffffffffffffffffn)
assert.equal(mouseDetachUp.actionButton, 2)
assert.equal(mouseDetachUp.buttons, 0)
assert.equal(mouseControl.hasActivePointers, false)
console.log('control tests passed')

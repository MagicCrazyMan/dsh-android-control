import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { ScrcpyControl, encodeScroll } from '../plugin/lib/control.js'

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

control.detach()
assert.equal(control.ready, false)
console.log('control tests passed')

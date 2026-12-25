import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { ClipboardManualController, emptyClipboardManualState } from '../src/client/clipboard/ClipboardManualController.js'
import { ClipboardSyncController } from '../src/client/clipboard/ClipboardSyncController.js'
import { CLIPBOARD_POLL_MS, GESTURE_WINDOW_MS } from '../src/client/constants.js'
import {
  CLIPBOARD_TEXT_MAX_BYTES,
  ScrcpyControl,
  encodeGetClipboard,
  encodeSetClipboard,
} from '../plugin/lib/control.js'
import { OP_LANES, createOps } from '../plugin/lib/ops.js'
import { InputSessionStore } from '../plugin/lib/input.js'

const flush = () => new Promise(resolve => setImmediate(resolve))
// Protocol timeout tests use unref'd timers in production; keep this test
// process alive while awaiting them.
const keepAlive = setInterval(() => {}, 1000)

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

function deviceClipboard(text) {
  const payload = Buffer.from(text, 'utf8')
  const buffer = Buffer.alloc(5 + payload.length)
  buffer.writeUInt8(0, 0)
  buffer.writeUInt32BE(payload.length, 1)
  payload.copy(buffer, 5)
  return buffer
}

function deviceAck(sequence) {
  const buffer = Buffer.alloc(9)
  buffer.writeUInt8(1, 0)
  buffer.writeBigInt64BE(BigInt(sequence), 1)
  return buffer
}

function deviceUhid(id, data) {
  const buffer = Buffer.alloc(5 + data.length)
  buffer.writeUInt8(2, 0)
  buffer.writeUInt16BE(id, 1)
  buffer.writeUInt16BE(data.length, 3)
  data.copy(buffer, 5)
  return buffer
}

async function until(predicate, message = 'condition') {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) return
    await flush()
  }
  throw new Error(`timed out waiting for ${message}`)
}

// ---------------------------------------------------------------------------
// scrcpy control protocol

assert.deepEqual([...encodeGetClipboard()], [8, 0], 'GET_CLIPBOARD is type 8 + copyKey none')
const setFrame = encodeSetClipboard(7, 'hello')
assert.equal(setFrame.readUInt8(0), 9)
assert.equal(setFrame.readBigInt64BE(1), 7n)
assert.equal(setFrame.readUInt8(9), 0, 'clipboard write must not inject PASTE')
assert.equal(setFrame.subarray(14).toString('utf8'), 'hello')
assert.throws(() => encodeSetClipboard(0, 'x'), /sequence/)
assert.throws(() => encodeSetClipboard(1, 'x'.repeat(CLIPBOARD_TEXT_MAX_BYTES + 1)), /too large/)

{
  const logs = []
  const diags = []
  const control = new ScrcpyControl({
    logger: { warn: message => logs.push(String(message)) },
    diag: record => diags.push(record),
    clipboardReadTimeoutMs: 25,
    clipboardWriteTimeoutMs: 25,
    clipboardCooldownMs: 5,
  })
  const socket = new FakeSocket()
  control.attach(socket, { width: 1080, height: 2400 })

  const reading = control.readClipboard()
  await until(() => socket.writes.length === 1)
  assert.deepEqual([...socket.writes[0]], [8, 0])
  const secret = 'SECRET-CLIPBOARD-中文-😀'
  const reply = Buffer.concat([deviceUhid(3, Buffer.from([1, 2, 3])), deviceClipboard(secret)])
  socket.emit('data', reply.subarray(0, 2))
  socket.emit('data', reply.subarray(2, 11))
  socket.emit('data', reply.subarray(11))
  assert.equal(await reading, secret, 'coalesced/fragmented UHID + clipboard frames must parse')

  const writing = control.setClipboard('FROM-BROWSER-😀')
  await until(() => socket.writes.length === 2)
  const writeFrame = socket.writes[1]
  assert.equal(writeFrame.readUInt8(0), 9)
  const sequence = writeFrame.readBigInt64BE(1)
  assert.equal(sequence, 1n)
  assert.equal(writeFrame.readUInt8(9), 0)
  assert.equal(writeFrame.subarray(14).toString('utf8'), 'FROM-BROWSER-😀')
  socket.emit('data', deviceAck(sequence))
  await writing

  // Reads are single-flight: GET has no request id, so a second GET waits.
  const first = control.readClipboard()
  const second = control.readClipboard()
  await until(() => socket.writes.length === 3)
  await flush()
  assert.equal(socket.writes.length, 3, 'a second GET must not be sent while one is pending')
  socket.emit('data', deviceClipboard('first'))
  assert.equal(await first, 'first')
  await until(() => socket.writes.length === 4)
  socket.emit('data', deviceClipboard('second'))
  assert.equal(await second, 'second')

  // No frame means the server had no text to return; the read resolves null.
  const empty = control.readClipboard()
  await until(() => socket.writes.length === 5)
  assert.equal(await empty, null)

  // An unsolicited frame cannot be attributed to any request; reads on this
  // session require a reconnect instead of risking stale data.
  socket.emit('data', deviceClipboard('unsolicited'))
  await assert.rejects(
    () => control.readClipboard(),
    error => error.code === 'clipboard_unavailable',
  )
  assert.ok(!logs.some(line => line.includes(secret)), 'clipboard text must never reach logs')
  assert.ok(!JSON.stringify(diags).includes(secret), 'clipboard text must never reach diagnostics')
  control.detach()
}

{
  // The server may truncate clipboard replies at this bound; reject the frame
  // and close the channel rather than accepting unbounded or stale data.
  const control = new ScrcpyControl({ clipboardReadTimeoutMs: 25 })
  const socket = new FakeSocket()
  control.attach(socket, { width: 1080, height: 2400 })
  const reading = control.readClipboard()
  await until(() => socket.writes.length === 1)
  const oversized = Buffer.alloc(5)
  oversized.writeUInt8(0, 0)
  oversized.writeUInt32BE(CLIPBOARD_TEXT_MAX_BYTES + 1, 1)
  socket.emit('data', oversized)
  await assert.rejects(() => reading, error => error.code === 'clipboard_unavailable')
  assert.equal(socket.destroyed, true)
}

{
  const control = new ScrcpyControl({ clipboardReadTimeoutMs: 25, clipboardWriteTimeoutMs: 25 })
  const socket = new FakeSocket()
  control.attach(socket, { width: 1080, height: 2400 })
  const writing = control.setClipboard('no-ack')
  await until(() => socket.writes.length === 1)
  await assert.rejects(() => writing, error => error.code === 'clipboard_timeout')
  const reading = control.readClipboard()
  await until(() => socket.writes.length === 2)
  control.detach()
  await assert.rejects(() => reading, error => error.code === 'clipboard_unavailable')
  assert.equal(control.ready, false)
}

// ---------------------------------------------------------------------------
// Host operations

assert.equal(OP_LANES['clipboard.read'], 'clipboard')
assert.equal(OP_LANES['clipboard.write'], 'clipboard')

function makeOps(scrcpy, serial = 's1') {
  const controller = { state: { serial } }
  const inputSessions = new InputSessionStore()
  const hub = { lastFrame: null }
  return createOps({ controller, scrcpy, inputSessions, hub, fieldHelper: { async readField() { return null } } })
}

{
  const ops = makeOps({ control: null, session: null })
  await assert.rejects(() => ops['clipboard.read']({ serial: 's1' }), error => error.status === 409 && error.extra.code === 'no_session')
  await assert.rejects(() => ops['clipboard.read']({}), error => error.status === 400 && error.extra.code === 'invalid_serial')
  await assert.rejects(() => ops['clipboard.write']({ serial: 's1', text: 3 }), error => error.status === 400 && error.extra.code === 'invalid_text')
  await assert.rejects(() => ops['clipboard.write']({ serial: 's1', text: '' }), error => error.status === 422 && error.extra.code === 'clipboard_empty')
}

{
  const writes = []
  let rejection = null
  let nextText = 'phone text'
  const control = {
    ready: true,
    async readClipboard() {
      if (rejection !== null) throw rejection
      return nextText
    },
    async setClipboard(text) {
      writes.push(text)
      if (rejection !== null) throw rejection
    },
  }
  const ops = makeOps({ control, session: { serial: 's1' } })
  assert.deepEqual(await ops['clipboard.read']({ serial: 's1' }), {
    ok: true,
    serial: 's1',
    format: 'text/plain',
    text: 'phone text',
    bytes: Buffer.byteLength('phone text'),
  })
  await assert.rejects(() => ops['clipboard.read']({ serial: 'other' }), error => error.status === 409 && error.extra.code === 'device_changed')
  await assert.rejects(() => ops['clipboard.write']({ serial: 's1', text: 'x'.repeat(CLIPBOARD_TEXT_MAX_BYTES + 1) }), error => error.status === 413 && error.extra.code === 'clipboard_too_large')
  assert.equal(writes.length, 0)

  nextText = 'x'.repeat(CLIPBOARD_TEXT_MAX_BYTES)
  await assert.rejects(() => ops['clipboard.read']({ serial: 's1' }), error => error.status === 413 && error.extra.code === 'clipboard_too_large')

  nextText = null
  await assert.rejects(() => ops['clipboard.read']({ serial: 's1' }), error => error.status === 422 && error.extra.code === 'clipboard_empty')

  const ok = await ops['clipboard.write']({ serial: 's1', text: '浏览器文本😀' })
  assert.deepEqual(ok, { ok: true, serial: 's1', format: 'text/plain', bytes: Buffer.byteLength('浏览器文本😀') })
  assert.deepEqual(writes, ['浏览器文本😀'])

  rejection = Object.assign(new Error('closed'), { code: 'clipboard_unavailable' })
  await assert.rejects(() => ops['clipboard.read']({ serial: 's1' }), error => error.status === 409 && error.extra.code === 'clipboard_unavailable')
  rejection = Object.assign(new Error('late'), { code: 'clipboard_timeout' })
  await assert.rejects(() => ops['clipboard.write']({ serial: 's1', text: 'will fail' }), error => error.status === 504 && error.extra.code === 'clipboard_timeout')
}

// ---------------------------------------------------------------------------
// Browser gesture-window state machine (imported directly; it has no React
// or DOM dependency at module scope).
assert.equal(GESTURE_WINDOW_MS, 5000)
assert.equal(CLIPBOARD_POLL_MS, 1000)

class FakeClock {
  constructor() {
    this.now = 0
    this.nextId = 1
    this.timers = new Map()
  }

  setTimeout = (fn, ms = 0) => {
    const id = this.nextId
    this.nextId += 1
    this.timers.set(id, { at: this.now + Math.max(0, Number(ms) || 0), fn })
    return id
  }

  clearTimeout = (id) => {
    this.timers.delete(id)
  }

  async advance(ms) {
    const target = this.now + ms
    for (;;) {
      let next = null
      for (const [id, timer] of this.timers) {
        if (timer.at > target) continue
        if (next === null || timer.at < next.at || (timer.at === next.at && id < next.id)) {
          next = { id, ...timer }
        }
      }
      if (next === null) break
      this.timers.delete(next.id)
      this.now = next.at
      next.fn()
      await flush()
    }
    this.now = target
    await flush()
  }
}

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function harness(overrides = {}) {
  const clock = new FakeClock()
  const calls = {
    readPhone: 0,
    writePhone: [],
    writeBrowser: [],
    readBrowser: 0,
    prepare: 0,
  }
  const env = {
    foreground: true,
    activation: true,
  }
  const phone = {
    text: 'phone-A',
    error: null,
    readGate: null,
    writeError: null,
  }
  const browser = {
    text: 'browser-A',
    readError: null,
    writeError: null,
    writeGate: null,
  }
  const views = []
  const deps = {
    now: () => clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    isForeground: () => env.foreground,
    isActivationActive: () => env.activation,
    async readPhone(serial) {
      calls.readPhone += 1
      if (phone.readGate !== null) {
        const gate = phone.readGate
        phone.readGate = null
        await gate.promise
        if (gate.error) throw gate.error
        return { ok: true, serial, text: gate.text }
      }
      if (phone.error !== null) throw phone.error
      return { ok: true, serial, text: phone.text }
    },
    async writePhone(serial, text) {
      calls.writePhone.push(text)
      if (phone.writeError !== null) throw phone.writeError
      phone.text = text
      return { ok: true, serial }
    },
    async readBrowserText() {
      calls.readBrowser += 1
      if (browser.readError !== null) throw browser.readError
      return browser.text
    },
    async writeBrowserText(text) {
      if (browser.writeGate !== null) {
        const gate = browser.writeGate
        browser.writeGate = null
        await gate.promise
      }
      if (browser.writeError !== null) throw browser.writeError
      calls.writeBrowser.push(text)
      browser.text = text
    },
    async digest(text) {
      return `h:${text}`
    },
    async prepareAccess() {
      calls.prepare += 1
      if (overrides.prepareError) throw overrides.prepareError
    },
    onState(view) {
      views.push({ ...view })
    },
    ...overrides,
  }
  const controller = new ClipboardSyncController(deps)
  controller.setTarget({ serial: 's1', available: true })
  return {
    controller,
    clock,
    calls,
    env,
    phone,
    browser,
    views,
    lastView: () => views.at(-1) ?? controller.view,
    async start() {
      controller.setEnabled(true)
      controller.noteGesture(true)
      await clock.advance(0)
    },
    advance: ms => clock.advance(ms),
  }
}

{
  // No automatic reads while the switch is off, even with an active target.
  const test = harness()
  test.controller.noteGesture(true)
  await test.advance(GESTURE_WINDOW_MS + 2000)
  assert.equal(test.calls.readPhone, 0)
  assert.equal(test.lastView().phase, 'off')
  test.controller.setTarget({ serial: null, available: false })
  await assert.rejects(() => test.controller.manualReadPhone(), /未连接/)
}

{
  // Enabling does not transfer the current content; the first phone read is
  // the baseline, and only a later change is written to the browser.
  const test = harness()
  await test.start()
  assert.equal(test.calls.readPhone, 1)
  assert.deepEqual(test.calls.writeBrowser, [])
  assert.equal(test.browser.text, 'browser-A')
  assert.equal(test.lastView().phase, 'active')

  test.phone.text = 'phone-B'
  await test.advance(CLIPBOARD_POLL_MS)
  assert.deepEqual(test.calls.writeBrowser, ['phone-B'])
  assert.equal(test.browser.text, 'phone-B')
  assert.equal(test.lastView().lastDirection, 'phone-to-browser')

  // Polling never blocks on a pending write, and the repeated value is deduped.
  const gate = deferred()
  test.phone.text = 'phone-C'
  test.browser.writeGate = gate
  await test.advance(CLIPBOARD_POLL_MS)
  const readsDuringWrite = test.calls.readPhone
  await test.advance(CLIPBOARD_POLL_MS * 3)
  assert.equal(test.calls.readPhone, readsDuringWrite, 'polling must wait for the in-flight browser write')
  gate.resolve()
  await flush()
  assert.deepEqual(test.calls.writeBrowser, ['phone-B', 'phone-C'])
  await test.advance(CLIPBOARD_POLL_MS)
  assert.deepEqual(test.calls.writeBrowser, ['phone-B', 'phone-C'], 'unchanged content must not be rewritten')
}

{
  // Expiry/blur stops immediately and discards the in-flight result. On the
  // next gesture the first phone read is a baseline (no catch-up transfer).
  const test = harness()
  await test.start()
  const gate = deferred()
  test.phone.readGate = { promise: gate.promise, text: 'changed-while-paused' }
  await test.advance(CLIPBOARD_POLL_MS)
  test.env.foreground = false
  test.controller.handleEnvironmentChange()
  assert.equal(test.lastView().phase, 'waiting')
  gate.resolve()
  await flush()
  assert.deepEqual(test.calls.writeBrowser, [], 'an in-flight response after blur must be ignored')
  const readsBeforePause = test.calls.readPhone
  test.phone.text = 'missed'
  await test.advance(CLIPBOARD_POLL_MS * 4)
  assert.equal(test.calls.readPhone, readsBeforePause, 'no polling while not in the foreground')

  test.env.foreground = true
  test.controller.noteGesture(true)
  await test.advance(0)
  assert.deepEqual(test.calls.writeBrowser, [], 'resuming must not immediately write the current phone clipboard')
  test.phone.text = 'fresh'
  await test.advance(CLIPBOARD_POLL_MS)
  assert.deepEqual(test.calls.writeBrowser, ['fresh'])
}

{
  // A fresh page copy takes priority over an already running phone poll, so
  // the poll may not overwrite the just-copied browser text.
  const test = harness()
  await test.start()
  const gate = deferred()
  test.phone.readGate = { promise: gate.promise, text: 'phone-B' }
  await test.advance(CLIPBOARD_POLL_MS)
  test.browser.text = 'user-copy'
  test.controller.noteGesture(true)
  test.controller.scheduleCopiedTextSync()
  await test.advance(0)
  gate.resolve()
  await flush()
  assert.deepEqual(test.calls.writeBrowser, [], 'phone poll must not overwrite a fresh browser copy')
  assert.equal(test.browser.text, 'user-copy')
  assert.deepEqual(test.calls.writePhone, ['user-copy'])
}

{
  // The browser's own idle timer ends a window even when the activation API
  // stays true; a new copy after resume is fresh and may sync.
  const test = harness()
  await test.start()
  await test.advance(GESTURE_WINDOW_MS + 1)
  assert.equal(test.lastView().phase, 'waiting')
  const reads = test.calls.readPhone
  await test.advance(CLIPBOARD_POLL_MS * 2)
  assert.equal(test.calls.readPhone, reads)

  test.browser.text = 'copied-while-paused'
  test.controller.scheduleCopiedTextSync()
  await test.advance(0)
  assert.deepEqual(test.calls.writePhone, [], 'copies made while paused are not queued')

  test.controller.noteGesture(true)
  await test.advance(0)
  assert.deepEqual(test.calls.writePhone, [], 'a new epoch must not read or push the browser clipboard')
  assert.equal(test.calls.readBrowser, 0)
  test.browser.text = 'fresh-copy'
  test.controller.noteGesture(true)
  test.controller.scheduleCopiedTextSync()
  await test.advance(0)
  assert.deepEqual(test.calls.writePhone, ['fresh-copy'])
  assert.equal(test.lastView().lastDirection, 'browser-to-phone')

  // The phone-side result of our own write must not bounce back into the browser.
  const browserWrites = test.calls.writeBrowser.length
  await test.advance(CLIPBOARD_POLL_MS)
  assert.equal(test.calls.writeBrowser.length, browserWrites)
}

{
  // Programmatic sync operations (panel effects, permission setup) may use an
  // existing gesture but never extend its deadline.
  const test = harness()
  await test.start()
  await test.advance(4000)
  test.controller.noteGesture()
  await test.advance(1001)
  assert.equal(test.lastView().phase, 'waiting')
  const reads = test.calls.readPhone
  await test.advance(CLIPBOARD_POLL_MS * 2)
  assert.equal(test.calls.readPhone, reads)
}

{
  // Disabling with a page copy still queued must clear that pending work;
  // re-enabling must not leave polling permanently deferred.
  const test = harness()
  await test.start()
  test.controller.scheduleCopiedTextSync()
  test.controller.setEnabled(false)
  test.controller.setEnabled(true)
  test.controller.noteGesture(true)
  await test.advance(0)
  const reads = test.calls.readPhone
  test.phone.text = 'after-toggle'
  await test.advance(CLIPBOARD_POLL_MS)
  assert.ok(test.calls.readPhone > reads)
  assert.deepEqual(test.calls.writeBrowser, ['after-toggle'])
}

{
  // Browser clipboard read denial stops the window and does not retry in the
  // background; the next gesture starts at a baseline again.
  const test = harness()
  await test.start()
  test.browser.readError = Object.assign(new Error('denied'), { name: 'NotAllowedError' })
  test.controller.noteGesture(true)
  test.controller.scheduleCopiedTextSync()
  await test.advance(0)
  assert.equal(test.lastView().phase, 'waiting')
  assert.match(test.lastView().detail, /未允许读取/)
  const reads = test.calls.readPhone
  await test.advance(CLIPBOARD_POLL_MS * 3)
  assert.equal(test.calls.readPhone, reads)
  test.browser.readError = null
  test.browser.text = 'after-resume'
  test.controller.noteGesture(true)
  await test.advance(0)
  assert.equal(test.calls.readBrowser, 1, 'new epoch only polls the phone for a baseline')
  assert.deepEqual(test.calls.writePhone, [])
}

{
  // A denied browser write ends the window; the next change after a fresh
  // gesture can sync normally.
  const test = harness()
  await test.start()
  test.phone.text = 'phone-B'
  test.browser.writeError = Object.assign(new Error('denied'), { name: 'NotAllowedError' })
  await test.advance(CLIPBOARD_POLL_MS)
  assert.equal(test.lastView().phase, 'waiting')
  assert.match(test.lastView().detail, /未允许写入/)
  const reads = test.calls.readPhone
  await test.advance(CLIPBOARD_POLL_MS * 2)
  assert.equal(test.calls.readPhone, reads)

  test.browser.writeError = null
  test.phone.text = 'phone-C'
  test.controller.noteGesture(true)
  await test.advance(0)
  assert.deepEqual(test.calls.writeBrowser, [], 'baseline after permission recovery is not transferred')
  test.phone.text = 'phone-D'
  await test.advance(CLIPBOARD_POLL_MS)
  assert.deepEqual(test.calls.writeBrowser, ['phone-D'])
}

{
  // Empty/non-text first observations still establish a baseline; text that
  // appears later is a new change and is transferred.
  const test = harness()
  test.phone.error = Object.assign(new Error('empty'), { code: 'clipboard_empty' })
  await test.start()
  assert.equal(test.lastView().phase, 'active')
  test.phone.error = null
  test.phone.text = 'new-text'
  await test.advance(CLIPBOARD_POLL_MS)
  assert.deepEqual(test.calls.writeBrowser, ['new-text'])
}

{
  // Toggle off clears timers and makes no further automatic calls; manual
  // operations remain available and still update the dedupe baseline.
  const test = harness()
  await test.start()
  test.controller.setEnabled(false)
  assert.equal(test.lastView().phase, 'off')
  const reads = test.calls.readPhone
  await test.advance(GESTURE_WINDOW_MS + CLIPBOARD_POLL_MS * 2)
  assert.equal(test.calls.readPhone, reads)

  const pulled = await test.controller.manualReadPhone()
  assert.equal(pulled, 'phone-A')
  await test.controller.manualWritePhone('manual')
  assert.deepEqual(test.calls.writePhone, ['manual'])
  assert.ok(test.views.every(view => !JSON.stringify(view).includes('phone-A')), 'controller state must not expose clipboard text')
}

{
  // Enabling can be rejected during explicit permission preparation without
  // changing timers or touching the phone.
  const test = harness({ prepareError: new Error('permission denied') })
  await assert.rejects(() => test.controller.prepareEnable(), /permission denied/)
  assert.equal(test.calls.prepare, 1)
  assert.equal(test.calls.readPhone, 0)
  assert.equal(test.lastView().phase, 'off')
}

{
  // Manual pull still works when Web Crypto is unavailable (for example an
  // insecure LAN page); only automatic mode requires hashing.
  const test = harness({ async digest() { throw new Error('no subtle crypto') } })
  assert.equal(await test.controller.manualReadPhone(), 'phone-A')
  await test.controller.manualWritePhone('manual-without-digest')
  assert.deepEqual(test.calls.writePhone, ['manual-without-digest'])
}

// ---------------------------------------------------------------------------
// Manual clipboard actions shared by the window and the rail shortcut buttons

function manualHarness(overrides = {}) {
  const calls = {
    readPhone: 0,
    writePhone: [],
    writeBrowser: [],
    readBrowser: 0,
    openWindow: 0,
    notify: [],
  }
  let state = emptyClipboardManualState()
  const controller = new ClipboardManualController({
    readPhone: async () => {
      calls.readPhone += 1
      return 'phone-text'
    },
    writePhone: async (text) => {
      calls.writePhone.push(text)
    },
    writeBrowserText: async (text) => {
      calls.writeBrowser.push(text)
    },
    readBrowserText: async () => {
      calls.readBrowser += 1
      return 'browser-text'
    },
    isApiUsable: () => true,
    openWindow: () => {
      calls.openWindow += 1
    },
    notify: (message, tone) => {
      calls.notify.push({ message, tone })
    },
    onState: (next) => {
      state = next
    },
    ...overrides,
  })
  return { controller, calls, state: () => state }
}

{
  const test = manualHarness()
  const result = await test.controller.pullFromPhone()
  assert.deepEqual(test.calls.writeBrowser, ['phone-text'])
  assert.deepEqual(result, { ok: true, notice: '已同步：手机 → 浏览器', tone: 'info' })
  assert.equal(test.state().manualBusy, false)
  assert.equal(test.state().manualNotice, '已同步：手机 → 浏览器')
  assert.equal(test.calls.openWindow, 0)
  assert.deepEqual(test.calls.notify, [], 'window actions do not push panel toasts')

  const notified = await test.controller.pullFromPhone({ notify: true })
  assert.deepEqual(notified, { ok: true, notice: '已同步：手机 → 浏览器', tone: 'info' })
  assert.deepEqual(test.calls.notify, [{ message: '已同步：手机 → 浏览器', tone: 'info' }])
}

{
  // Browser write denial keeps the phone text in the window fallback and opens
  // the window when triggered from a rail shortcut.
  const test = manualHarness({
    writeBrowserText: async () => { throw new Error('write denied') },
  })
  const result = await test.controller.pullFromPhone({ notify: true })
  assert.equal(result.ok, false)
  assert.equal(result.fallback, true)
  assert.equal(result.tone, 'warning')
  assert.equal(test.state().pendingCopy, 'phone-text')
  assert.equal(test.state().manualCopyOpen, false)
  assert.equal(test.state().manualBusy, false)
  assert.equal(test.calls.openWindow, 1)
  assert.deepEqual(test.calls.notify, [{
    message: '已读取手机剪贴板，请点击“再次复制到浏览器”',
    tone: 'warning',
  }])
}

{
  // Without the async clipboard API the manual pull falls back to a read-only
  // textarea and opens the window.
  const test = manualHarness({ isApiUsable: () => false })
  const result = await test.controller.pullFromPhone({ notify: true })
  assert.equal(result.fallback, true)
  assert.equal(test.state().pendingCopy, 'phone-text')
  assert.equal(test.state().manualCopyOpen, true)
  assert.equal(test.state().manualBusy, false)
  assert.deepEqual(test.calls.writeBrowser, [])
  assert.equal(test.calls.openWindow, 1)
}

{
  const test = manualHarness({
    readPhone: async () => { throw Object.assign(new Error('phone gone'), { code: 'clipboard_empty' }) },
  })
  const result = await test.controller.pullFromPhone({ notify: true })
  assert.equal(result.ok, false)
  assert.equal(result.tone, 'error')
  assert.match(result.notice, /读取失败/)
  assert.equal(test.state().manualBusy, false)
  assert.equal(test.calls.openWindow, 0)
  assert.equal(test.calls.notify.length, 1)
}

{
  const test = manualHarness()
  const result = await test.controller.pushToPhone({ notify: true })
  assert.deepEqual(test.calls.writePhone, ['browser-text'])
  assert.deepEqual(result, { ok: true, notice: '已发送到手机剪贴板', tone: 'info' })
  assert.equal(test.state().pasteOpen, false)
  assert.equal(test.state().manualBusy, false)
  assert.deepEqual(test.calls.notify, [{ message: '已发送到手机剪贴板', tone: 'info' }])
}

{
  // Browser read denial switches to the paste textarea fallback and opens the
  // window for the rail shortcut.
  const test = manualHarness({
    readBrowserText: async () => {
      test.calls.readBrowser += 1
      throw Object.assign(new Error('denied'), { name: 'NotAllowedError' })
    },
  })
  const result = await test.controller.pushToPhone({ notify: true })
  assert.equal(result.ok, false)
  assert.equal(result.fallback, true)
  assert.equal(test.state().pasteOpen, true)
  assert.equal(test.state().manualBusy, false)
  assert.equal(test.calls.openWindow, 1)
  assert.equal(test.calls.notify.length, 1)
}

{
  const test = manualHarness({ isApiUsable: () => false })
  const result = await test.controller.pushToPhone({ notify: true })
  assert.equal(result.fallback, true)
  assert.equal(test.state().pasteOpen, true)
  assert.equal(test.calls.readBrowser, 0)
  assert.equal(test.calls.openWindow, 1)
}

{
  // Pasted-text fallback sends the textarea content and clears it on success.
  const test = manualHarness()
  test.controller.setPasteText('pasted-text')
  const result = await test.controller.sendPastedText()
  assert.deepEqual(test.calls.writePhone, ['pasted-text'])
  assert.equal(result.ok, true)
  assert.equal(test.state().pasteOpen, false)
  assert.equal(test.state().pasteText, '')

  test.controller.setPasteText('')
  const empty = await test.controller.sendPastedText()
  assert.equal(empty.ok, false)
  assert.equal(test.state().manualNotice, '请先粘贴文本')
}

{
  // Retry replaces the pending phone text with a browser write and clears it.
  let allowWrite = false
  const test = manualHarness({
    writeBrowserText: async (text) => {
      if (!allowWrite) throw new Error('not yet')
      test.calls.writeBrowser.push(text)
    },
  })
  const failed = await test.controller.pullFromPhone()
  assert.equal(failed.fallback, true)
  assert.equal(test.state().pendingCopy, 'phone-text')
  allowWrite = true
  const retried = await test.controller.retryBrowserCopy()
  assert.equal(retried.ok, true)
  assert.equal(test.state().pendingCopy, null)
  assert.equal(test.state().manualCopyOpen, false)
  assert.deepEqual(test.calls.writeBrowser, ['phone-text'])
}

{
  // A reset (window closed or device changed) invalidates in-flight work and
  // drops sensitive fallback text and pending notifications.
  let resolveRead
  const test = manualHarness({
    readPhone: () => {
      test.calls.readPhone += 1
      return new Promise(resolve => { resolveRead = resolve })
    },
  })
  const pending = test.controller.pullFromPhone({ notify: true })
  assert.equal(test.state().manualBusy, true)
  test.controller.reset()
  assert.equal(test.state().manualBusy, false)
  resolveRead('late-phone-text')
  assert.equal(await pending, null)
  assert.equal(test.state().pendingCopy, null)
  assert.equal(test.state().manualNotice, '')
  assert.deepEqual(test.calls.writeBrowser, [])
  assert.deepEqual(test.calls.notify, [])
  assert.equal(test.calls.openWindow, 0)
}

{
  // Only one manual action may run at a time.
  let resolveRead
  const test = manualHarness({
    readPhone: () => {
      test.calls.readPhone += 1
      return new Promise(resolve => { resolveRead = resolve })
    },
  })
  const first = test.controller.pullFromPhone()
  assert.equal(await test.controller.pullFromPhone(), null)
  assert.equal(test.calls.readPhone, 1)
  resolveRead('phone-text')
  assert.equal((await first).ok, true)
}

clearInterval(keepAlive)
console.log('clipboard protocol, host ops and browser gesture-window tests passed')

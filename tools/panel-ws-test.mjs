import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { createPanelChannelHandler } from '../plugin/lib/channel.js'
import { createOps, OP_LANES } from '../plugin/lib/ops.js'
import { InputSessionStore } from '../plugin/lib/input.js'

const controlEvents = []
const shellCalls = []
let fieldReadDelay = 0
let holdDelay = 0
let fieldText = 'hello'
let currentIme = 'com.android.settings/.Keyboard'
const imeDump = [
  'mIsInputViewShown=true',
  'mInputEditorInfo: inputType=0x1 imeOptions=0x6 fieldId=0xabc',
  'mServedView=com.foo/Bar',
  'mCurMethodId=com.android.adbkeyboard/.AdbIME',
].join('\n')

const controller = {
  async resolve() { return { serial: 'test-serial', transport: 'usb' } },
  async exclusive(task) { return task() },
  async ensureAwake() { return { locked: false } },
  async shell(serial, command) {
    shellCalls.push(command)
    if (command.includes('dumpsys input_method')) return imeDump
    if (command.includes('settings get secure default_input_method')) return currentIme
    if (command.includes('ime list -s')) return 'com.android.adbkeyboard/.AdbIME'
    if (command.includes('ime set ')) {
      currentIme = command.slice(command.indexOf('ime set ') + 'ime set '.length).trim()
      return ''
    }
    return ''
  },
  async deviceSize() { return { width: 1080, height: 2400 } },
  async inputText() {},
  async focusedFieldText() {
    if (fieldReadDelay > 0) await delay(fieldReadDelay)
    return { found: true, text: fieldText, masked: false, class: 'EditText', fieldKey: 'k' }
  },
  async secureWindow() { return { secure: true, window: 'com.bank/.Main' } },
  imeCache: null,
}

const mouseHeld = new Set()
const control = {
  ready: true,
  async tapNormalized(x, y) { controlEvents.push({ op: 'tap', x, y }) },
  async longPressNormalized(x, y, holdMs) { controlEvents.push({ op: 'longPress', x, y, holdMs }) },
  async swipeNormalized(fx, fy, tx, ty, durationMs) {
    controlEvents.push({ op: 'swipe', fx, fy, tx, ty, durationMs })
  },
  async touchNormalized(events) {
    for (const event of events) controlEvents.push({ op: 'touch', ...event })
    return { count: events.length }
  },
  async scrollNormalized(x, y, vertical, horizontal) {
    controlEvents.push({ op: 'scroll', x, y, vertical, horizontal })
  },
  async mouseHoverNormalized(x, y) { controlEvents.push({ op: 'mouse-hover', x, y }) },
  async mouseMoveNormalized(x, y) { controlEvents.push({ op: 'mouse-move', x, y }) },
  async mouseDownNormalized(x, y, button) {
    if (mouseHeld.has(button)) throw Object.assign(new Error('mouse button is already down'), { status: 409 })
    mouseHeld.add(button)
    controlEvents.push({ op: 'mouse-down', x, y, button })
  },
  async mouseUpNormalized(x, y, button) {
    if (!mouseHeld.has(button)) throw Object.assign(new Error('mouse button is not down'), { status: 409 })
    mouseHeld.delete(button)
    controlEvents.push({ op: 'mouse-up', x, y, button })
  },
  async releaseMouse() {
    if (mouseHeld.size === 0) return
    mouseHeld.clear()
    controlEvents.push({ op: 'mouse-release' })
  },
  async holdNormalized(x, y) {
    if (holdDelay > 0) await delay(holdDelay)
    controlEvents.push({ op: 'hold', x, y })
  },
  async moveToNormalized(x, y) { controlEvents.push({ op: 'move', x, y }) },
  async releaseNormalized(x, y) { controlEvents.push({ op: 'release', x, y }) },
  async release() { controlEvents.push({ op: 'release' }) },
  async keyWithMeta(keycode, metaState, repeat) {
    controlEvents.push({ op: 'key', keycode, metaState, repeat })
  },
  async applyTextEdit(edit) {
    const text = String(edit.text ?? '')
    controlEvents.push({
      op: 'edit',
      backspaces: edit.backspaces,
      text: text.length > 80 ? `${text.length} chars` : text,
      submit: edit.submit === true,
      moveEnd: edit.moveEnd === true,
    })
  },
}

const inputSessions = new InputSessionStore()
const ops = createOps({
  controller,
  scrcpy: { control },
  inputSessions,
  hub: { lastFrame: { deviceWidth: 1080, deviceHeight: 2400, width: 540, height: 1200 } },
  fieldHelper: { async readField() { return null } },
  logger: { warn() {} },
})
const handler = createPanelChannelHandler({ ops, lanes: OP_LANES, heartbeatMs: 0, logger: { warn() {} } })

const server = http.createServer((req, res) => {
  res.writeHead(404)
  res.end()
})
server.on('upgrade', (req, socket) => handler(req, socket))
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const port = server.address().port

function connectPanel(targetPort, path = '/android/panel.ws') {
  const ws = new WebSocket(`ws://127.0.0.1:${targetPort}${path}`)
  const inbox = []
  const waiters = new Set()
  const opened = new Promise((resolve, reject) => {
    ws.onopen = resolve
    ws.onerror = () => reject(new Error('WebSocket connection error'))
  })
  ws.onmessage = (event) => {
    let message
    try { message = JSON.parse(String(event.data)) } catch { return }
    inbox.push(message)
    for (const waiter of waiters) waiter(message)
  }
  const waitFor = (predicate, timeoutMs = 2000) => new Promise((resolve, reject) => {
    const index = inbox.findIndex(predicate)
    if (index !== -1) {
      resolve(inbox.splice(index, 1)[0])
      return
    }
    const timer = setTimeout(() => {
      waiters.delete(waiter)
      reject(new Error(`timed out waiting for message; inbox=${JSON.stringify(inbox)}`))
    }, timeoutMs)
    const waiter = (message) => {
      if (!predicate(message)) return
      clearTimeout(timer)
      waiters.delete(waiter)
      const found = inbox.indexOf(message)
      if (found !== -1) inbox.splice(found, 1)
      resolve(message)
    }
    waiters.add(waiter)
  })
  const request = (id, op, params) => {
    ws.send(JSON.stringify(params === undefined ? { id, op } : { id, op, params }))
    return waitFor(message => message.id === id)
  }
  return { ws, inbox, waitFor, opened, request }
}

function maskedFrame(opcode, payload) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload)
  const mask = Buffer.from([1, 2, 3, 4])
  const length = data.length
  let header
  if (length < 126) {
    header = Buffer.from([0x80 | opcode, 0x80 | length])
  } else if (length < 65536) {
    header = Buffer.alloc(4)
    header[0] = 0x80 | opcode
    header[1] = 0x80 | 126
    header.writeUInt16BE(length, 2)
  } else {
    header = Buffer.alloc(10)
    header[0] = 0x80 | opcode
    header[1] = 0x80 | 127
    header.writeBigUInt64BE(BigInt(length), 2)
  }
  const masked = Buffer.from(data)
  for (let index = 0; index < masked.length; index += 1) masked[index] ^= mask[index % 4]
  return Buffer.concat([header, mask, masked])
}

async function rawUpgrade() {
  const socket = net.connect(port, '127.0.0.1')
  await new Promise((resolve, reject) => {
    socket.once('connect', resolve)
    socket.once('error', reject)
  })
  socket.write([
    'GET /android/panel.ws HTTP/1.1',
    `Host: 127.0.0.1:${port}`,
    'Connection: Upgrade',
    'Upgrade: websocket',
    'Sec-WebSocket-Version: 13',
    'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
    '',
    '',
  ].join('\r\n'))
  let response = ''
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('raw upgrade timed out')), 1000)
    const onData = (chunk) => {
      response += chunk.toString('latin1')
      if (response.includes('\r\n\r\n')) {
        clearTimeout(timer)
        socket.off('data', onData)
        resolve()
      }
    }
    socket.on('data', onData)
  })
  assert.match(response, /^HTTP\/1\.1 101 /)
  return socket
}

async function waitUntil(predicate, timeoutMs = 1500) {
  const start = Date.now()
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('timed out waiting for condition')
    await delay(10)
  }
}

function createDelayProxy(targetPort, delayMs) {
  const sockets = new Set()
  const proxy = net.createServer((client) => {
    const upstream = net.connect(targetPort, '127.0.0.1')
    sockets.add(client)
    sockets.add(upstream)
    const cleanup = () => {
      client.destroy()
      upstream.destroy()
      sockets.delete(client)
      sockets.delete(upstream)
    }
    client.on('error', cleanup)
    upstream.on('error', cleanup)
    client.on('close', cleanup)
    upstream.on('close', cleanup)
    const forward = (from, to) => {
      from.on('data', (chunk) => {
        setTimeout(() => { if (!to.destroyed) to.write(chunk) }, delayMs)
      })
      from.on('end', () => {
        setTimeout(() => { if (!to.destroyed) to.end() }, delayMs)
      })
    }
    forward(client, upstream)
    forward(upstream, client)
  })
  return new Promise((resolve) => {
    proxy.listen(0, '127.0.0.1', () => {
      resolve({
        port: proxy.address().port,
        close: () => new Promise((done) => {
          for (const socket of sockets) socket.destroy()
          proxy.close(() => done())
        }),
      })
    })
  })
}

// 1. Basic operations through the real ops table (scrcpy control path).
const c1 = connectPanel(port)
await c1.opened

const secureReply = await c1.request(1, 'secure.get', {})
assert.equal(secureReply.ok, true)
assert.equal(secureReply.secure, true)
assert.equal(secureReply.window, 'com.bank/.Main')

const imeReply = await c1.request(2, 'ime.get', {})
assert.equal(imeReply.ok, true)
assert.equal(imeReply.editable, true)
assert.equal(imeReply.fieldId, '0xabc')

const fieldReadReply = await c1.request(3, 'field.read', {})
assert.equal(fieldReadReply.found, true)
assert.equal(fieldReadReply.text, 'hello')

const tapReply = await c1.request(4, 'tap', { normalized: true, x: 0.5, y: 0.25 })
assert.equal(tapReply.ok, true)
assert.equal(tapReply.via, 'scrcpy')
assert.deepEqual(controlEvents.at(-1), { op: 'tap', x: 0.5, y: 0.25 })

const swipeReply = await c1.request(5, 'swipe', {
  normalized: true, fromX: 0.1, fromY: 0.2, toX: 0.8, toY: 0.9, durationMs: 300,
})
assert.equal(swipeReply.ok, true)
assert.equal(swipeReply.via, 'scrcpy')
assert.deepEqual(controlEvents.at(-1), { op: 'swipe', fx: 0.1, fy: 0.2, tx: 0.8, ty: 0.9, durationMs: 300 })

const scrollReply = await c1.request(51, 'scroll', {
  x: 0.4,
  y: 0.6,
  hScroll: 0,
  vScroll: 1,
})
assert.equal(scrollReply.ok, true)
assert.equal(scrollReply.via, 'scrcpy')
assert.deepEqual(controlEvents.at(-1), { op: 'scroll', x: 0.4, y: 0.6, vertical: 1, horizontal: 0 })

const keyReply = await c1.request(6, 'key', { keycode: 4, modifiers: ['shift'], repeat: 2 })
assert.equal(keyReply.ok, true)
assert.equal(keyReply.via, 'scrcpy')
assert.deepEqual(controlEvents.at(-1), { op: 'key', keycode: 4, metaState: 0x41, repeat: 2 })

const wakeReply = await c1.request(7, 'wake', {})
assert.equal(wakeReply.ok, true)
assert.equal(wakeReply.locked, false)

const useIme = await c1.request(8, 'ime.set', { action: 'use-adb-keyboard' })
assert.equal(useIme.ok, true)
assert.equal(useIme.changed, true)
assert.equal(currentIme, 'com.android.adbkeyboard/.AdbIME')
const restoreIme = await c1.request(9, 'ime.set', { action: 'restore-adb-keyboard' })
assert.equal(restoreIme.ok, true)
assert.equal(restoreIme.restored, true)
assert.equal(currentIme, 'com.android.settings/.Keyboard')

// 2. A slow field.prepare must not block IME/secure queries on the same socket.
fieldReadDelay = 250
const completionOrder = []
const fieldPromise = c1.request(10, 'field.prepare', { cursorEnd: false })
  .then((result) => { completionOrder.push('field'); return result })
const imePromise = c1.request(11, 'ime.get', {})
  .then((result) => { completionOrder.push('ime'); return result })
const securePromise = c1.request(12, 'secure.get', {})
  .then((result) => { completionOrder.push('secure'); return result })
const [fieldReply, imeAfter, secureAfter] = await Promise.all([fieldPromise, imePromise, securePromise])
assert.equal(fieldReply.ok, true)
assert.equal(fieldReply.found, true)
assert.equal(fieldReply.text, 'hello')
assert.equal(imeAfter.ok, true)
assert.equal(secureAfter.ok, true)
assert.equal(completionOrder.at(-1), 'field', `slow field must finish last: ${completionOrder.join(',')}`)
fieldReadDelay = 0

// 3. Pipelined full-text revisions, stale/conflict handling, large payload.
const sessionId = fieldReply.sessionId
const baseText = fieldReply.text
c1.inbox.length = 0
for (let revision = 1; revision <= 30; revision += 1) {
  c1.ws.send(JSON.stringify({
    id: 100 + revision,
    op: 'input',
    params: { sessionId, revision, text: baseText + 'x'.repeat(revision) },
  }))
}
const finalInput = await c1.waitFor(message => message.id === 130, 3000)
assert.equal(finalInput.ok, true)
assert.equal(finalInput.appliedRevision, 30)
assert.equal(inputSessions.get('test-serial').text, baseText + 'x'.repeat(30))
assert.equal(inputSessions.get('test-serial').revision, 30)
c1.inbox.length = 0

const staleReply = await c1.request(200, 'input', { sessionId, revision: 30, text: 'stale' })
assert.equal(staleReply.ok, true)
assert.equal(staleReply.stale, true)
assert.equal(staleReply.appliedRevision, 30)

const conflictReply = await c1.request(201, 'input', { sessionId: 'other', revision: 31, text: 'nope' })
assert.equal(conflictReply.ok, false)
assert.equal(conflictReply.status, 409)
assert.equal(conflictReply.needResync, true)
assert.match(conflictReply.message, /resync required/)

const bigText = baseText + 'y'.repeat(180_000)
const bigReply = await c1.request(300, 'input', { sessionId, revision: 31, text: bigText })
assert.equal(bigReply.ok, true)
assert.equal(bigReply.appliedRevision, 31)
assert.equal(inputSessions.get('test-serial').text, bigText)

// Oversized frames are rejected and tear down that connection only.
const cOver = connectPanel(port)
await cOver.opened
const closedOver = new Promise(resolve => cOver.ws.addEventListener('close', () => resolve()))
cOver.ws.send(JSON.stringify({
  op: 'input',
  params: { sessionId, revision: 32, text: baseText + 'z'.repeat(300_000) },
}))
await Promise.race([
  closedOver,
  delay(3000).then(() => { throw new Error('oversized frame did not close its socket') }),
])
const cFresh = connectPanel(port)
await cFresh.opened
assert.equal((await cFresh.request(301, 'secure.get', {})).ok, true)
cFresh.ws.close()

// 4. Multiple connections share host session state; dropping a connection
//    (gracefully or abruptly, even with a hold in flight) lifts the finger.
const cMulti = connectPanel(port)
await cMulti.opened
const multiPrepared = await cMulti.request(400, 'field.prepare', { cursorEnd: false })
assert.equal(multiPrepared.ok, true)
assert.equal(multiPrepared.found, true)
const sharedReply = await c1.request(401, 'input', {
  sessionId: multiPrepared.sessionId,
  revision: 1,
  text: multiPrepared.text + '!',
})
assert.equal(sharedReply.ok, true)
assert.equal(inputSessions.get('test-serial').text, multiPrepared.text + '!')

controlEvents.length = 0
holdDelay = 0
const raw = await rawUpgrade()
raw.write(maskedFrame(0x1, JSON.stringify({
  id: 500,
  op: 'hold',
  params: { normalized: true, x: 0.4, y: 0.6 },
})))
await waitUntil(() => controlEvents.some(event => event.op === 'hold'))
raw.destroy()
await waitUntil(() => controlEvents.some(event => event.op === 'release'))

controlEvents.length = 0
holdDelay = 120
const cHold = connectPanel(port)
await cHold.opened
cHold.ws.send(JSON.stringify({ id: 600, op: 'hold', params: { normalized: true, x: 0.55, y: 0.65 } }))
await delay(30)
cHold.ws.close()
await waitUntil(() => controlEvents.some(event => event.op === 'hold'), 2000)
await waitUntil(() => controlEvents.some(event => event.op === 'release'), 2000)
assert.ok(
  controlEvents.findIndex(event => event.op === 'hold') < controlEvents.findIndex(event => event.op === 'release'),
)
holdDelay = 0
assert.equal((await cMulti.request(402, 'secure.get', {})).ok, true)

// Multi-touch batches stay ordered over the input lane, and closing a
// connection lifts only the raw pointers that connection left down.
controlEvents.length = 0
const cTouch = connectPanel(port)
await cTouch.opened
const touchDownReply = await cTouch.request(610, 'touch', {
  events: [
    { pointerId: 910, action: 'down', x: 0.25, y: 0.5 },
    { pointerId: 911, action: 'down', x: 0.75, y: 0.5 },
  ],
})
assert.equal(touchDownReply.ok, true)
assert.equal(touchDownReply.via, 'scrcpy')
cTouch.ws.send(JSON.stringify({
  op: 'touch',
  params: { events: [{ pointerId: 910, action: 'move', x: 0.3, y: 0.5 }] },
}))
const touchUpReply = await cTouch.request(611, 'touch', {
  events: [{ pointerId: 911, action: 'up', x: 0.8, y: 0.5 }],
})
assert.equal(touchUpReply.ok, true)
assert.deepEqual(
  controlEvents.map(event => [event.pointerId, event.action]),
  [[910, 'down'], [911, 'down'], [910, 'move'], [911, 'up']],
)
const touchClosed = new Promise(resolve => cTouch.ws.addEventListener('close', resolve))
cTouch.ws.close()
await touchClosed
await waitUntil(() => controlEvents.some(event => event.op === 'touch'
  && event.pointerId === 910 && event.action === 'up'))
assert.equal(
  controlEvents.filter(event => event.op === 'touch' && event.pointerId === 911 && event.action === 'up').length,
  1,
  'an explicitly lifted pointer must not be lifted again on close',
)
c1.ws.close()
cMulti.ws.close()

// A mouse button left down by a closing connection is released through the
// input lane, mirroring the touch cleanup above.
controlEvents.length = 0
const cMouse = connectPanel(port)
await cMouse.opened
assert.equal((await cMouse.request(620, 'mouse', { action: 'hover', x: 0.5, y: 0.5 })).ok, true)
assert.equal(
  (await cMouse.request(621, 'mouse', { action: 'down', x: 0.4, y: 0.6, button: 'left' })).ok,
  true,
)
cMouse.ws.send(JSON.stringify({ op: 'mouse', params: { action: 'move', x: 0.45, y: 0.6 } }))
assert.equal(
  (await cMouse.request(622, 'mouse', { action: 'up', x: 0.45, y: 0.6, button: 'right' })).ok,
  false,
  'lifting a button that is not down must be rejected',
)
assert.equal(
  (await cMouse.request(623, 'mouse', { action: 'down', x: 0.5, y: 0.6, button: 'right' })).ok,
  true,
)
const mouseClosed = new Promise(resolve => cMouse.ws.addEventListener('close', resolve))
cMouse.ws.close()
await mouseClosed
await waitUntil(() => controlEvents.some(event => event.op === 'mouse-release'))
const mouseOps = controlEvents.filter(event => event.op.startsWith('mouse-')).map(event => event.op)
assert.ok(mouseOps.indexOf('mouse-down') < mouseOps.indexOf('mouse-release'))

// 5. Simulated 100 ms RTT: 20 fire-and-forget moves + release must cost about
//    one round trip, not 20 sequential round trips, and must stay ordered.
controlEvents.length = 0
const proxy = await createDelayProxy(port, 50)
const cLatency = connectPanel(proxy.port)
await cLatency.opened
const holdStarted = Date.now()
const latencyHold = await cLatency.request(700, 'hold', { normalized: true, x: 0.05, y: 0.05 })
const holdMs = Date.now() - holdStarted
assert.equal(latencyHold.ok, true)
assert.ok(holdMs >= 65, `expected at least one round trip, got ${holdMs} ms`)

const moveXs = []
for (let index = 1; index <= 20; index += 1) {
  const x = index / 25
  moveXs.push(x)
  cLatency.ws.send(JSON.stringify({ op: 'move', params: { normalized: true, x, y: 0.5 } }))
}
const releaseStarted = Date.now()
cLatency.ws.send(JSON.stringify({ id: 701, op: 'release', params: { normalized: true, x: 0.8, y: 0.5 } }))
const releaseReply = await cLatency.waitFor(message => message.id === 701, 3000)
const releaseMs = Date.now() - releaseStarted
assert.equal(releaseReply.ok, true)
assert.ok(releaseMs < 800, `pipelined moves should not wait 20 round trips (${releaseMs} ms)`)

const sequence = controlEvents.filter(event => ['hold', 'move', 'release'].includes(event.op))
assert.equal(sequence.length, 1 + moveXs.length + 1)
assert.equal(sequence[0].op, 'hold')
assert.deepEqual(sequence.slice(1, 1 + moveXs.length).map(event => event.x), moveXs)
assert.equal(sequence.at(-1).op, 'release')

cLatency.ws.close()
await proxy.close()
await new Promise(resolve => server.close(resolve))
console.log(
  `panel ws tests passed (high-RTT proxy: hold ${holdMs} ms, 20 pipelined moves + release ${releaseMs} ms; sequential would be ~${20 * 100} ms)`,
)
process.exit(0)

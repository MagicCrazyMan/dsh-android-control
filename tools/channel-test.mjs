import assert from 'node:assert/strict'
import http from 'node:http'
import { createPanelChannelHandler } from '../plugin/lib/channel.js'
import { ClientFrameDecoder, websocketFrame } from '../plugin/lib/ws.js'

function maskedFrame(opcode, payload, { fin = true, mask = Buffer.from([1, 2, 3, 4]) } = {}) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload)
  const length = data.length
  let header
  if (length < 126) {
    header = Buffer.from([(fin ? 0x80 : 0) | opcode, 0x80 | length])
  } else if (length < 65536) {
    header = Buffer.alloc(4)
    header[0] = (fin ? 0x80 : 0) | opcode
    header[1] = 0x80 | 126
    header.writeUInt16BE(length, 2)
  } else {
    header = Buffer.alloc(10)
    header[0] = (fin ? 0x80 : 0) | opcode
    header[1] = 0x80 | 127
    header.writeBigUInt64BE(BigInt(length), 2)
  }
  const masked = Buffer.from(data)
  for (let index = 0; index < masked.length; index += 1) masked[index] ^= mask[index % 4]
  return Buffer.concat([header, mask, masked])
}

// Decoder: split TCP chunks, fragmented messages with interleaved ping, limits.
{
  const decoder = new ClientFrameDecoder()
  const frame = maskedFrame(0x1, 'hello')
  assert.deepEqual(decoder.push(frame.subarray(0, 3)), [])
  const decoded = decoder.push(frame.subarray(3))
  assert.equal(decoded.length, 1)
  assert.equal(decoded[0].payload.toString(), 'hello')
  const first = maskedFrame(0x1, 'hel', { fin: false })
  const ping = maskedFrame(0x9, 'p')
  const last = maskedFrame(0x0, 'lo', { fin: true })
  const messages = decoder.push(Buffer.concat([first, ping, last]))
  assert.deepEqual(messages.map(entry => entry.opcode), [0x9, 0x1])
  assert.equal(messages[1].payload.toString(), 'hello')
  assert.throws(() => new ClientFrameDecoder({ maxPayload: 16 }).push(maskedFrame(0x1, Buffer.alloc(17))), /too large/)
  assert.equal(websocketFrame(0x1, 'abc')[0], 0x81)
}

// Channel: request/response correlation, lanes, legacy key frames, heartbeat.
const calls = []
let releaseQuery
const queryGate = new Promise((resolve) => { releaseQuery = resolve })
const ops = {
  tap: async (params) => {
    calls.push(['tap', params])
    return { ok: true, via: 'test', x: params.x }
  },
  key: async (params) => {
    calls.push(['key', params])
    if (params.keycode === 999) {
      throw Object.assign(new Error('bad key'), { status: 400, extra: { invalidated: true } })
    }
    return { ok: true, via: 'test', keycode: params.keycode }
  },
  query: async () => {
    calls.push(['query'])
    await queryGate
    return { value: 1 }
  },
  input: async () => {
    calls.push(['input'])
    return { ok: true }
  },
  hold: async () => {
    calls.push(['hold'])
    return { ok: true }
  },
  touch: async (params) => {
    calls.push(['touch', params.events])
    return { ok: true }
  },
  release: async () => {
    calls.push(['release'])
    return { ok: true }
  },
  read: async () => {
    calls.push(['read'])
    return { value: 2 }
  },
}
const handler = createPanelChannelHandler({
  ops,
  lanes: { tap: 'input', key: 'input', input: 'input', hold: 'input', touch: 'input', release: 'input', query: 'query' },
  heartbeatMs: 60,
})
const server = http.createServer((req, res) => {
  res.writeHead(404)
  res.end()
})
server.on('upgrade', (req, socket) => handler(req, socket))
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const port = server.address().port

const ws = new WebSocket(`ws://127.0.0.1:${port}/android/panel.ws`)
const inbox = []
ws.onmessage = (event) => inbox.push(JSON.parse(String(event.data)))
await new Promise((resolve, reject) => {
  ws.onopen = resolve
  ws.onerror = reject
})
const waitFor = async (predicate, timeoutMs = 1500) => {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    const index = inbox.findIndex(predicate)
    if (index !== -1) return inbox.splice(index, 1)[0]
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error(`timed out; inbox=${JSON.stringify(inbox)}`)
}

ws.send(JSON.stringify({ id: 1, op: 'tap', params: { normalized: true, x: 0.25 } }))
assert.deepEqual(await waitFor(message => message.id === 1), { id: 1, ok: true, via: 'test', x: 0.25 })

ws.send(JSON.stringify({ id: 2, op: 'query' }))
ws.send(JSON.stringify({ id: 3, op: 'input', params: {} }))
ws.send(JSON.stringify({ id: 8, op: 'read', params: {} }))
const early = [await waitFor(message => message.id === 2 || message.id === 3 || message.id === 8)]
early.push(await waitFor(message => (message.id === 2 || message.id === 3 || message.id === 8) && !early.some(item => item.id === message.id)))
assert.deepEqual(new Set(early.map(message => message.id)), new Set([3, 8]))
releaseQuery()
assert.equal((await waitFor(message => message.id === 2)).value, 1)

const beforeLegacy = calls.length
ws.send(JSON.stringify({ keycode: 4, modifiers: [], repeat: 1 }))
await new Promise(resolve => setTimeout(resolve, 50))
assert.equal(calls.length, beforeLegacy + 1)
assert.equal(inbox.length, 0)
ws.send(JSON.stringify({ keycode: 999 }))
assert.equal((await waitFor(message => typeof message.error === 'string')).error, 'bad key')

ws.send(JSON.stringify({ id: 4, op: 'key', params: { keycode: 999 } }))
assert.deepEqual(await waitFor(message => message.id === 4), {
  id: 4,
  ok: false,
  status: 400,
  invalidated: true,
  message: 'bad key',
})
ws.send(JSON.stringify({ id: 5, op: 'nope' }))
const unknown = await waitFor(message => message.id === 5)
assert.equal(unknown.status, 400)
assert.match(unknown.message, /unknown op/)

await new Promise(resolve => setTimeout(resolve, 200))
assert.equal(ws.readyState, WebSocket.OPEN)
ws.send(JSON.stringify({ id: 6, op: 'input', params: {} }))
assert.equal((await waitFor(message => message.id === 6)).ok, true)

// Disconnecting while holding must lift the finger.
const holdSocket = new WebSocket(`ws://127.0.0.1:${port}/android/keys.ws`)
holdSocket.onmessage = () => {}
await new Promise((resolve, reject) => {
  holdSocket.onopen = resolve
  holdSocket.onerror = reject
})
holdSocket.send(JSON.stringify({ id: 7, op: 'hold', params: { x: 0.5, y: 0.5 } }))
const holdWaitStart = Date.now()
while (!calls.some(call => call[0] === 'hold') && Date.now() - holdWaitStart < 1000) {
  await new Promise(resolve => setTimeout(resolve, 10))
}
assert.ok(calls.some(call => call[0] === 'hold'))
holdSocket.close()
const releaseWaitStart = Date.now()
while (!calls.some(call => call[0] === 'release') && Date.now() - releaseWaitStart < 1000) {
  await new Promise(resolve => setTimeout(resolve, 10))
}
assert.ok(calls.some(call => call[0] === 'release'))

// Raw touch pointers are tracked per connection: closing an unrelated socket
// must not lift them, while closing their owner must.
const touchA = new WebSocket(`ws://127.0.0.1:${port}/android/panel.ws`)
const touchB = new WebSocket(`ws://127.0.0.1:${port}/android/panel.ws`)
await Promise.all([touchA, touchB].map(socket => new Promise((resolve, reject) => {
  socket.onopen = resolve
  socket.onerror = reject
})))
const touchAReplies = []
touchA.onmessage = (event) => touchAReplies.push(JSON.parse(String(event.data)))
touchA.send(JSON.stringify({
  id: 9,
  op: 'touch',
  params: { events: [{ pointerId: 7, action: 'down', x: 0.5, y: 0.5 }] },
}))
while (!touchAReplies.some(message => message.id === 9)) await new Promise(resolve => setTimeout(resolve, 10))
assert.equal(touchAReplies.find(message => message.id === 9).ok, true)
touchB.close()
await new Promise(resolve => setTimeout(resolve, 80))
assert.equal(
  calls.some(call => call[0] === 'touch' && call[1]?.some(event => event.action === 'up')),
  false,
)
touchA.close()
const touchReleaseStart = Date.now()
while (!calls.some(call => call[0] === 'touch' && call[1]?.some(event => event.action === 'up'))) {
  if (Date.now() - touchReleaseStart > 1000) throw new Error('owner close did not release raw touch pointers')
  await new Promise(resolve => setTimeout(resolve, 10))
}
const released = calls.find(call => call[0] === 'touch' && call[1]?.some(event => event.action === 'up'))
assert.deepEqual(released[1], [{ pointerId: 7, action: 'up' }])

ws.close()
await new Promise(resolve => server.close(resolve))
console.log('channel tests passed')

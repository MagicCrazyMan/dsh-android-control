/**
 * End-to-end Host tests for pairing HTTP routes and the authenticated device
 * WebSocket, using only a local HTTP server and a software device key.
 */
import assert from 'node:assert/strict'
import { createHash, randomBytes, generateKeyPairSync } from 'node:crypto'
import http from 'node:http'
import net from 'node:net'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  DEVICE_PROTOCOL_VERSION,
  claimSigningText,
  deviceIdFor,
  pairStatusSigningText,
  randomToken,
  sessionAcceptSigningText,
  sessionSigningText,
  signText,
  verifyText,
} from '../plugin/lib/device-auth.js'
import { DeviceConnectionHub } from '../plugin/lib/device-channel.js'
import { DevicePairingService } from '../plugin/lib/device-pairing.js'
import {
  APP_DEVICE_PATHS,
  APP_OWNER_PATHS,
  createDeviceRouteSet,
} from '../plugin/lib/device-routes.js'
import { ClientFrameDecoder } from '../plugin/lib/ws.js'

function makeDevice() {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const spki = publicKey.export({ type: 'spki', format: 'der' }).toString('base64url')
  return {
    privateKey,
    publicKey: spki,
    deviceId: deviceIdFor(spki),
    info: {
      name: '测试手机',
      model: 'KB2000',
      manufacturer: 'OnePlus',
      androidVersion: '14',
      appVersion: '0.1.0',
    },
    sign: text => signText(privateKey, text),
  }
}

async function startHost(rootName) {
  const dir = mkdtempSync(join(tmpdir(), `dsh-app-routes-${rootName}-`))
  const pairing = new DevicePairingService({ stateDir: dir })
  const hub = new DeviceConnectionHub({ pairing, heartbeatMs: 60_000, helloTimeoutMs: 500 })
  const { routes, upgrades } = createDeviceRouteSet({ pairing, hub })
  const sockets = new Set()
  const server = http.createServer((req, res) => {
    let pathname
    try {
      pathname = new URL(req.url ?? '/', 'http://localhost').pathname
    } catch {
      res.writeHead(400).end()
      return
    }
    const route = routes.find(item => item.path === pathname)
    if (route === undefined) {
      res.writeHead(404).end()
      return
    }
    const owner = pathname.startsWith('/android/app/')
    const peer = owner
      ? { principal: { kind: req.headers['x-test-owner'] === 'yes' ? 'owner' : 'viewer' } }
      : undefined
    Promise.resolve(route.handler(req, res, peer)).catch(() => {
      if (!res.headersSent) res.writeHead(500).end()
      else res.destroy()
    })
  })
  server.on('upgrade', (req, socket) => {
    let pathname
    try {
      pathname = new URL(req.url ?? '/', 'http://localhost').pathname
    } catch {
      socket.destroy()
      return
    }
    const route = upgrades.find(item => item.path === pathname)
    if (route === undefined) {
      socket.destroy()
      return
    }
    socket.on('error', () => {})
    route.handler(req, socket)
  })
  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  return {
    dir,
    pairing,
    hub,
    port,
    async close() {
      hub.dispose()
      for (const socket of sockets) socket.destroy()
      await new Promise(resolve => server.close(() => resolve()))
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

async function api(host, method, path, { body, owner = false, headers = {} } = {}) {
  const sent = {
    ...headers,
    ...(owner ? { 'x-test-owner': 'yes' } : {}),
  }
  let payload
  if (body !== undefined) {
    sent['content-type'] ??= 'application/json'
    payload = typeof body === 'string' ? body : JSON.stringify(body)
  }
  const response = await fetch(`http://127.0.0.1:${host.port}${path}`, { method, headers: sent, body: payload })
  const text = await response.text()
  let json = null
  try { json = text === '' ? null : JSON.parse(text) } catch { /* non-JSON error body */ }
  return { status: response.status, headers: response.headers, body: json, text }
}

function maskedFrame(opcode, payload) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload ?? '')
  const mask = randomBytes(4)
  let header
  if (data.length < 126) {
    header = Buffer.from([0x80 | opcode, 0x80 | data.length])
  } else if (data.length < 65536) {
    header = Buffer.alloc(4)
    header[0] = 0x80 | opcode
    header[1] = 0x80 | 126
    header.writeUInt16BE(data.length, 2)
  } else {
    header = Buffer.alloc(10)
    header[0] = 0x80 | opcode
    header[1] = 0x80 | 127
    header.writeBigUInt64BE(BigInt(data.length), 2)
  }
  const masked = Buffer.from(data)
  for (let index = 0; index < masked.length; index += 1) masked[index] ^= mask[index % 4]
  return Buffer.concat([header, mask, masked])
}

class RawWsClient {
  constructor(socket, decoder, initialBuffer) {
    this.socket = socket
    this.decoder = decoder
    this.queue = []
    this.waiters = []
    this.broken = null
    this.socket.on('data', chunk => this.onData(chunk))
    this.socket.on('close', () => this.fail(new Error('socket closed')))
    this.socket.on('error', error => this.fail(error))
    if (initialBuffer.length > 0) this.onData(initialBuffer)
  }

  static async connect(host, ticket, path = APP_DEVICE_PATHS.ws) {
    const socket = net.connect(host.port, '127.0.0.1')
    socket.setNoDelay(true)
    await new Promise((resolve, reject) => {
      socket.once('connect', resolve)
      socket.once('error', reject)
    })
    const key = randomBytes(16).toString('base64')
    const headers = [
      `GET ${path} HTTP/1.1`,
      `Host: 127.0.0.1:${host.port}`,
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Key: ${key}`,
      'Sec-WebSocket-Version: 13',
      'Origin: http://localhost',
      ...(ticket === null ? [] : [`Authorization: DSH-Device ${ticket}`]),
      '',
      '',
    ].join('\r\n')
    socket.write(headers)
    let buffer = Buffer.alloc(0)
    const result = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('upgrade handshake timed out')), 2_000)
      const onData = (chunk) => {
        buffer = Buffer.concat([buffer, chunk])
        const end = buffer.indexOf('\r\n\r\n')
        if (end >= 0) {
          clearTimeout(timer)
          socket.off('data', onData)
          resolve({ head: buffer.subarray(0, end).toString('latin1'), rest: buffer.subarray(end + 4) })
        }
      }
      socket.on('data', onData)
      socket.once('close', () => {
        clearTimeout(timer)
        reject(new Error('socket closed during upgrade'))
      })
    }).catch((error) => {
      socket.destroy()
      throw error
    })
    const status = Number(/^HTTP\/1\.1 (\d+)/.exec(result.head)?.[1] ?? 0)
    if (status !== 101) {
      socket.destroy()
      return { status, client: null }
    }
    return { status, client: new RawWsClient(socket, new ClientFrameDecoder({ maxPayload: 512 * 1024 }), result.rest) }
  }

  onData(chunk) {
    let frames
    try {
      frames = this.decoder.push(chunk)
    } catch (error) {
      this.fail(error)
      return
    }
    for (const frame of frames) {
      if (frame.opcode === 0x9) {
        this.socket.write(maskedFrame(0xA, frame.payload))
        continue
      }
      if (frame.opcode === 0xA) continue
      this.queue.push(frame)
      this.flush()
    }
  }

  flush() {
    while (this.queue.length > 0 && this.waiters.length > 0) {
      const frame = this.queue.shift()
      const waiter = this.waiters.shift()
      clearTimeout(waiter.timer)
      waiter.resolve(frame)
    }
  }

  fail(error) {
    this.broken ??= error
    for (const waiter of this.waiters) {
      clearTimeout(waiter.timer)
      waiter.reject(error)
    }
    this.waiters = []
  }

  nextFrame(timeoutMs = 1_000) {
    if (this.queue.length > 0) return Promise.resolve(this.queue.shift())
    if (this.broken !== null) return Promise.reject(this.broken)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter(item => item.resolve !== resolve)
        reject(new Error('timed out waiting for frame'))
      }, timeoutMs)
      this.waiters.push({ resolve, reject, timer })
    })
  }

  async nextJson(timeoutMs = 1_000) {
    while (true) {
      const frame = await this.nextFrame(timeoutMs)
      if (frame.opcode === 0x1) return JSON.parse(frame.payload.toString('utf8'))
      if (frame.opcode === 0x8) throw new Error('socket closed before JSON message')
    }
  }

  async nextClose(timeoutMs = 1_000) {
    while (true) {
      const frame = await this.nextFrame(timeoutMs)
      if (frame.opcode !== 0x8) continue
      return {
        code: frame.payload.length >= 2 ? frame.payload.readUInt16BE(0) : null,
        reason: frame.payload.subarray(2).toString('utf8'),
      }
    }
  }

  sendJson(message) {
    this.socket.write(maskedFrame(0x1, Buffer.from(JSON.stringify(message), 'utf8')))
  }

  sendBinary(payload) {
    this.socket.write(maskedFrame(0x2, payload))
  }

  destroy() {
    this.socket.destroy()
  }
}

async function preparePairing(host, device, scopes = ['observe', 'input']) {
  const invitation = await api(host, 'POST', APP_OWNER_PATHS.createInvitation, {
    body: { scopes },
    owner: true,
  })
  assert.equal(invitation.status, 200, invitation.text)
  const code = invitation.body.code
  const hostId = invitation.body.host.hostId
  const claimBody = {
    code,
    hostId,
    deviceId: device.deviceId,
    publicKey: device.publicKey,
    protocolVersion: DEVICE_PROTOCOL_VERSION,
    deviceInfo: device.info,
    signature: device.sign(claimSigningText({
      hostId,
      code,
      deviceId: device.deviceId,
      publicKey: device.publicKey,
      protocolVersion: DEVICE_PROTOCOL_VERSION,
    })),
  }
  const claimed = await api(host, 'POST', APP_DEVICE_PATHS.claim, { body: claimBody })
  assert.equal(claimed.status, 200, claimed.text)
  const pendingId = claimed.body.pendingId
  const decision = await api(host, 'POST', APP_OWNER_PATHS.decide, {
    body: { pendingId, approve: true, scopes },
    owner: true,
  })
  assert.equal(decision.status, 200, decision.text)
  assert.equal(decision.body.status, 'approved')
  return { pendingId, hostId, code }
}

async function getTicket(host, device) {
  const challenge = await api(host, 'POST', APP_DEVICE_PATHS.challenge, { body: { deviceId: device.deviceId } })
  assert.equal(challenge.status, 200, challenge.text)
  const clientNonce = randomToken(24)
  const signature = device.sign(sessionSigningText({
    challengeId: challenge.body.challengeId,
    nonce: challenge.body.nonce,
    deviceId: device.deviceId,
    hostId: host.pairing.hostInfo.hostId,
    clientNonce,
    protocolVersion: DEVICE_PROTOCOL_VERSION,
  }))
  const ticket = await api(host, 'POST', APP_DEVICE_PATHS.session, {
    body: {
      challengeId: challenge.body.challengeId,
      deviceId: device.deviceId,
      clientNonce,
      protocolVersion: DEVICE_PROTOCOL_VERSION,
      signature,
    },
  })
  assert.equal(ticket.status, 200, ticket.text)
  return { ...ticket.body, clientNonce }
}

function assertError(response, status, code) {
  assert.equal(response.status, status, response.text)
  assert.equal(response.body?.ok, false)
  assert.equal(response.body?.error?.code, code)
}

async function connectPaired(host, device, options = {}) {
  const ticket = await getTicket(host, device)
  const { client, status } = await RawWsClient.connect(host, ticket.ticket)
  assert.equal(status, 101)
  client.sendJson({
    type: 'hello',
    protocolVersion: DEVICE_PROTOCOL_VERSION,
    appVersion: options.appVersion ?? '0.1.0',
    scopes: options.scopes ?? ['input', 'observe'],
    capabilities: ['screen.capture', 'screen.stayAwake', 'input.touch'],
  })
  const ack = await client.nextJson()
  assert.equal(ack.type, 'hello-ack')
  return { client, ack, ticket }
}

let passed = 0
async function check(name, fn) {
  try {
    await fn()
    passed += 1
    console.log(`ok - ${name}`)
  } catch (error) {
    console.error(`FAIL - ${name}`)
    throw error
  }
}

await check('HTTP routes enforce owner-only management and provide the device handshake', async () => {
  const host = await startHost('routes')
  const device = makeDevice()
  const sockets = []
  try {
    const hostInfo = await api(host, 'GET', APP_DEVICE_PATHS.host)
    assert.equal(hostInfo.status, 200)
    assert.equal(hostInfo.body.ok, true)
    assert.equal(hostInfo.body.hostId, host.pairing.hostInfo.hostId)
    assert.equal(hostInfo.body.privateKey, undefined)

    const forbidden = await api(host, 'POST', APP_OWNER_PATHS.createInvitation, {
      body: { scopes: ['observe'] },
    })
    assertError(forbidden, 403, 'owner-required')
    const viewerText = await api(host, 'POST', APP_OWNER_PATHS.createInvitation, {
      body: { scopes: ['observe'] },
      headers: { 'content-type': 'text/plain' },
      owner: true,
    })
    assertError(viewerText, 415, 'unsupported-media-type')

    const invitation = await api(host, 'POST', APP_OWNER_PATHS.createInvitation, {
      body: { scopes: ['observe', 'input'] },
      owner: true,
    })
    assert.equal(invitation.status, 200)
    const badMethod = await api(host, 'POST', APP_OWNER_PATHS.pending, { body: {}, owner: true })
    assertError(badMethod, 405, 'method-not-allowed')
    const malformed = await api(host, 'POST', APP_DEVICE_PATHS.claim, {
      body: '{invalid',
      headers: { 'content-type': 'application/json' },
    })
    assertError(malformed, 400, 'invalid-json')

    const code = invitation.body.code
    const hostId = invitation.body.host.hostId
    const claimBody = {
      code,
      hostId,
      deviceId: device.deviceId,
      publicKey: device.publicKey,
      protocolVersion: DEVICE_PROTOCOL_VERSION,
      deviceInfo: device.info,
      signature: device.sign(claimSigningText({
        hostId, code,
        deviceId: device.deviceId, publicKey: device.publicKey, protocolVersion: DEVICE_PROTOCOL_VERSION,
      })),
    }
    const claimed = await api(host, 'POST', APP_DEVICE_PATHS.claim, { body: claimBody })
    assert.equal(claimed.status, 200, claimed.text)
    const pending = await api(host, 'GET', APP_OWNER_PATHS.pending, { owner: true })
    assert.equal(pending.body.requests.length, 1)
    assert.equal(pending.body.requests[0].device.name, '测试手机')
    const statusBody = {
      pendingId: claimed.body.pendingId,
      deviceId: device.deviceId,
      signature: device.sign(pairStatusSigningText({
        pendingId: claimed.body.pendingId, deviceId: device.deviceId, hostId,
      })),
    }
    assert.equal((await api(host, 'POST', APP_DEVICE_PATHS.status, { body: statusBody })).body.status, 'pending')
    assert.equal((await api(host, 'POST', APP_OWNER_PATHS.decide, {
      body: { pendingId: claimed.body.pendingId, approve: true, scopes: ['observe', 'input'] },
      owner: true,
    })).body.status, 'approved')
    const approved = await api(host, 'POST', APP_DEVICE_PATHS.status, { body: statusBody })
    assert.equal(approved.body.status, 'approved')
    assert.deepEqual(approved.body.scopes, ['observe', 'input'])
    const devices = await api(host, 'GET', APP_OWNER_PATHS.devices, { owner: true })
    assert.equal(devices.body.devices.length, 1)
    assert.equal(devices.body.devices[0].connection.online, false)

    const ticket = await getTicket(host, device)
    assert.equal(verifyText(
      host.pairing.hostInfo.publicKey,
      sessionAcceptSigningText({
        hostId,
        deviceId: device.deviceId,
        sessionId: ticket.sessionId,
        clientNonce: ticket.clientNonce,
        protocolVersion: DEVICE_PROTOCOL_VERSION,
      }),
      ticket.hostProof,
    ), true)
    const noTicket = await RawWsClient.connect(host, null)
    assert.equal(noTicket.status, 401)
    const badTicket = await RawWsClient.connect(host, 'not-a-real-ticket-but-long-enough')
    assert.equal(badTicket.status, 401)
    const queryTicket = await RawWsClient.connect(host, null, `${APP_DEVICE_PATHS.ws}?ticket=${ticket.ticket}`)
    assert.equal(queryTicket.status, 400)
    const accepted = await RawWsClient.connect(host, ticket.ticket)
    assert.equal(accepted.status, 101)
    sockets.push(accepted.client)
    accepted.client.sendJson({
      type: 'hello',
      protocolVersion: DEVICE_PROTOCOL_VERSION,
      appVersion: '0.1.0',
      scopes: ['observe', 'input'],
      capabilities: ['screen.capture'],
    })
    const ack = await accepted.client.nextJson()
    assert.equal(ack.type, 'hello-ack')
    assert.equal(ack.hostId, hostId)
    assert.deepEqual(ack.scopes, ['observe', 'input'])
    assert.equal((await RawWsClient.connect(host, ticket.ticket)).status, 401, 'ticket is single use')
    const devicesOnline = await api(host, 'GET', APP_OWNER_PATHS.devices, { owner: true })
    assert.equal(devicesOnline.body.devices[0].connection.online, true)
    assert.deepEqual(devicesOnline.body.devices[0].connection.scopes, ['observe', 'input'])
  } finally {
    for (const client of sockets) client.destroy()
    await host.close()
  }
})

await check('Hello refreshes the paired device app version and persists it', async () => {
  const host = await startHost('app-version')
  const device = makeDevice()
  let client
  try {
    await preparePairing(host, device)
    assert.equal(host.pairing.listDevices()[0].appVersion, '0.1.0')
    const first = await connectPaired(host, device, { appVersion: '0.7.0' })
    client = first.client
    assert.equal(host.hub.describe(device.deviceId).appVersion, '0.7.0')
    assert.equal(host.pairing.listDevices()[0].appVersion, '0.7.0')
    const devices = await api(host, 'GET', APP_OWNER_PATHS.devices, { owner: true })
    assert.equal(devices.body.devices[0].appVersion, '0.7.0')
    assert.equal(devices.body.devices[0].connection.appVersion, '0.7.0')
    assert.equal(new DevicePairingService({ stateDir: host.dir }).listDevices()[0].appVersion, '0.7.0')
    client.destroy()
    client = undefined
    const second = await connectPaired(host, device, { appVersion: '0.7.1' })
    client = second.client
    assert.equal(host.pairing.listDevices()[0].appVersion, '0.7.1')
    assert.equal(new DevicePairingService({ stateDir: host.dir }).listDevices()[0].appVersion, '0.7.1')
  } finally {
    client?.destroy()
    await host.close()
  }
})

await check('Authenticated socket intersects local scopes, bounds RPCs and closes on revocation', async () => {
  const host = await startHost('channel')
  const device = makeDevice()
  let client
  try {
    await preparePairing(host, device, ['observe', 'input'])
    const connected = await connectPaired(host, device, { scopes: ['input', 'observe', 'shell'] })
    client = connected.client
    assert.deepEqual(connected.ack.scopes, ['observe', 'input'], 'local shell consent must not widen the Host grant')
    assert.equal(host.hub.isOnline(device.deviceId), true)
    assert.deepEqual(host.hub.describe(device.deviceId).capabilities, ['screen.capture', 'screen.stayAwake', 'input.touch'])

    await assert.rejects(
      () => host.hub.connections.get(device.deviceId).request('shell.exec', { command: 'id' }, { scopes: ['shell'] }),
      error => error.code === 'missing-scope',
    )
    const pending = host.hub.connections.get(device.deviceId).request('screen.capture', { format: 'png' }, { scopes: ['observe'], timeoutMs: 1_000 })
    const rpc = await client.nextJson()
    assert.equal(rpc.type, 'rpc')
    assert.equal(rpc.method, 'screen.capture')
    assert.deepEqual(rpc.params, { format: 'png' })
    assert.equal(rpc.timeoutMs, 1000)
    client.sendJson({ type: 'result', id: rpc.id, ok: true, result: { width: 1080 } })
    assert.deepEqual(await pending, { width: 1080 })

    const timedOut = host.hub.connections.get(device.deviceId).request('screen.capture', {}, { scopes: ['observe'], timeoutMs: 50 })
    const lateRpc = await client.nextJson()
    assert.equal(lateRpc.method, 'screen.capture')
    await assert.rejects(() => timedOut, error => error.code === 'timeout')

    client.sendJson({ type: 'ping', id: 'a1' })
    const pong = await client.nextJson()
    assert.equal(pong.type, 'pong')
    assert.equal(pong.id, 'a1')

    const revoked = await api(host, 'POST', APP_OWNER_PATHS.revokeDevice, {
      body: { deviceId: device.deviceId },
      owner: true,
    })
    assert.equal(revoked.status, 200)
    const closed = await client.nextClose()
    assert.equal(closed.code, 4003)
    assert.match(closed.reason, /revoked/i)
    assert.equal(host.hub.isOnline(device.deviceId), false)
    const challenge = await api(host, 'POST', APP_DEVICE_PATHS.challenge, { body: { deviceId: device.deviceId } })
    assertError(challenge, 401, 'device-not-authorized')
  } finally {
    client?.destroy()
    await host.close()
  }
})

await check('The Host replaces an older socket with the newest authenticated connection', async () => {
  const host = await startHost('supersede')
  const device = makeDevice()
  let first
  let second
  try {
    await preparePairing(host, device)
    const a = await connectPaired(host, device)
    first = a.client
    const b = await connectPaired(host, device)
    second = b.client
    const close = await first.nextClose()
    assert.equal(close.code, 4001)
    assert.notEqual(a.ack.sessionId, b.ack.sessionId)
    assert.equal(host.hub.isOnline(device.deviceId), true)
    assert.equal(host.hub.describe(device.deviceId).sessionId, b.ack.sessionId)
    const pending = host.hub.connections.get(device.deviceId).request('input.tap', { x: 0.5, y: 0.5 }, { scopes: ['input'], timeoutMs: 1_000 })
    const rpc = await second.nextJson()
    assert.equal(rpc.method, 'input.tap')
    second.sendJson({ type: 'result', id: rpc.id, ok: true, result: { via: 'accessibility' } })
    assert.deepEqual(await pending, { via: 'accessibility' })
  } finally {
    first?.destroy()
    second?.destroy()
    await host.close()
  }
})

await check('Hello rejects unsupported versions and no common scopes, and enforces the hello timeout', async () => {
  const host = await startHost('hello')
  const device = makeDevice()
  const clients = []
  try {
    await preparePairing(host, device)
    for (const hello of [
      { type: 'hello', protocolVersion: 99, appVersion: '0.1.0', scopes: ['observe'] },
      { type: 'hello', protocolVersion: DEVICE_PROTOCOL_VERSION, appVersion: '0.1.0', scopes: ['shell'] },
    ]) {
      const ticket = await getTicket(host, device)
      const { client } = await RawWsClient.connect(host, ticket.ticket)
      clients.push(client)
      client.sendJson(hello)
      const error = await client.nextJson()
      assert.equal(error.type, 'error')
      const close = await client.nextClose()
      assert.ok([4002, 4003].includes(close.code))
    }
    const ticket = await getTicket(host, device)
    const { client } = await RawWsClient.connect(host, ticket.ticket)
    clients.push(client)
    client.sendJson({ type: 'ping', id: 'before-hello' })
    const error = await client.nextJson()
    assert.equal(error.code, 'hello-required')
    assert.equal((await client.nextClose()).code, 4008)
    const timed = await RawWsClient.connect(host, (await getTicket(host, device)).ticket)
    clients.push(timed.client)
    const timedClose = await timed.client.nextClose(1_500)
    assert.equal(timedClose.code, 4008)
    assert.match(timedClose.reason, /hello timeout/i)
  } finally {
    for (const client of clients) client.destroy()
    await host.close()
  }
})

await check('Bounded binary result frames are verified and attached only to the matching RPC', async () => {
  const host = await startHost('binary')
  const device = makeDevice()
  let client
  try {
    await preparePairing(host, device, ['observe'])
    const connected = await connectPaired(host, device, { scopes: ['observe'] })
    client = connected.client
    // This test does not need a real PNG; the Host validates length and hash
    // only, while the device layer owns image decoding.
    const image = randomBytes(180 * 1024)
    const streamId = 7
    const pending = host.hub.request(device.deviceId, 'screen.capture', {}, { scopes: ['observe'], timeoutMs: 2_000 })
    const rpc = await client.nextJson()
    assert.equal(rpc.method, 'screen.capture')

    const chunkSize = 64 * 1024
    let sequence = 0
    for (let offset = 0; offset < image.length; offset += chunkSize) {
      const chunk = image.subarray(offset, Math.min(image.length, offset + chunkSize))
      const final = offset + chunk.length >= image.length
      const header = Buffer.alloc(13)
      header.write('DSB1', 0, 'latin1')
      header.writeUInt32BE(streamId, 4)
      header.writeUInt32BE(sequence, 8)
      header[12] = final ? 1 : 0
      client.sendBinary(Buffer.concat([header, chunk]))
      sequence += 1
    }
    client.sendJson({
      type: 'result',
      id: rpc.id,
      ok: true,
      result: {
        width: 1080,
        height: 2400,
        mediaType: 'image/png',
        binary: {
          streamId,
          length: image.length,
          mediaType: 'image/png',
          sha256: createHash('sha256').update(image).digest('base64url'),
        },
      },
    })
    const result = await pending
    assert.equal(Buffer.isBuffer(result.binaryData), true)
    assert.equal(result.binaryData.equals(image), true)
    assert.equal(result.binary, undefined)
    assert.equal(result.width, 1080)

    // A descriptor without matching frames fails that request without
    // inventing data or crashing the channel.
    const missing = host.hub.request(device.deviceId, 'screen.capture', {}, { scopes: ['observe'], timeoutMs: 2_000 })
    const missingRpc = await client.nextJson()
    client.sendJson({
      type: 'result',
      id: missingRpc.id,
      ok: true,
      result: {
        binary: {
          streamId: 8,
          length: 10,
          mediaType: 'image/png',
          sha256: createHash('sha256').update('0123456789').digest('base64url'),
        },
      },
    })
    await assert.rejects(() => missing, error => error.code === 'invalid-binary')

    // A bad digest is rejected rather than yielding corrupted image bytes.
    const corrupted = host.hub.request(device.deviceId, 'screen.capture', {}, { scopes: ['observe'], timeoutMs: 2_000 })
    const corruptedRpc = await client.nextJson()
    const badHeader = Buffer.alloc(13)
    badHeader.write('DSB1', 0, 'latin1')
    badHeader.writeUInt32BE(9, 4)
    badHeader.writeUInt32BE(0, 8)
    badHeader[12] = 1
    client.sendBinary(Buffer.concat([badHeader, Buffer.from('0123456789')]))
    client.sendJson({
      type: 'result',
      id: corruptedRpc.id,
      ok: true,
      result: {
        binary: {
          streamId: 9,
          length: 10,
          mediaType: 'image/png',
          sha256: createHash('sha256').update('012345678X').digest('base64url'),
        },
      },
    })
    await assert.rejects(() => corrupted, error => error.code === 'invalid-binary')

    // Protocol violations close the socket fail-closed.
    const late = host.hub.request(device.deviceId, 'screen.capture', {}, { scopes: ['observe'], timeoutMs: 2_000 })
      .then(() => null, error => error)
    const lateRpc = await client.nextJson()
    const outOfOrder = Buffer.alloc(13 + 4)
    outOfOrder.write('DSB1', 0, 'latin1')
    outOfOrder.writeUInt32BE(10, 4)
    outOfOrder.writeUInt32BE(5, 8)
    outOfOrder[12] = 0
    client.sendBinary(outOfOrder)
    const close = await client.nextClose()
    assert.equal(close.code, 4008)
    assert.equal((await late)?.code, 'device-offline')
  } finally {
    client?.destroy()
    await host.close()
  }
})

await check('Bidirectional DSB2 streams relay bytes and close frames in both directions', async () => {
  const host = await startHost('stream')
  const device = makeDevice()
  let client
  try {
    await preparePairing(host, device, ['observe', 'input'])
    const connected = await connectPaired(host, device, { scopes: ['observe', 'input'] })
    client = connected.client
    const pending = host.hub.openStream(device.deviceId, { scid: '00000001', kind: 'video' }, { timeoutMs: 2_000 })
    const open = await client.nextJson()
    assert.equal(open.type, 'stream-open')
    assert.equal(open.scid, '00000001')
    assert.equal(open.kind, 'video')
    client.sendJson({ type: 'stream-opened', streamId: open.streamId })
    const incoming = Buffer.from('hello-video')
    const incomingFrame = Buffer.alloc(8 + incoming.length)
    incomingFrame.write('DSB2', 0, 'latin1')
    incomingFrame.writeUInt32BE(open.streamId, 4)
    incoming.copy(incomingFrame, 8)
    client.sendBinary(incomingFrame)
    const stream = await pending
    assert.equal(stream.destroyed, false)
    const received = await new Promise((resolve) => {
      const chunks = []
      stream.on('data', (chunk) => {
        chunks.push(chunk)
        if (Buffer.concat(chunks).length >= incoming.length) resolve(Buffer.concat(chunks))
      })
    })
    assert.equal(received.toString('utf8'), 'hello-video')

    const outbound = Buffer.from('control-bytes')
    assert.equal(stream.write(outbound), true)
    const frame = await client.nextFrame()
    assert.equal(frame.opcode, 0x2)
    assert.equal(frame.payload.subarray(0, 4).toString('latin1'), 'DSB2')
    assert.equal(frame.payload.readUInt32BE(4), open.streamId)
    assert.equal(frame.payload.subarray(8).toString('utf8'), 'control-bytes')

    stream.destroy()
    const close = await client.nextJson()
    assert.equal(close.type, 'stream-close')
    assert.equal(close.streamId, open.streamId)
  } finally {
    client?.destroy()
    await host.close()
  }
})

await check('Hello and capability-update expose validated operation states without changing scopes', async () => {
  const host = await startHost('capability-states')
  const device = makeDevice()
  let client = null
  try {
    await preparePairing(host, device, ['observe', 'input', 'location'])
    const ticket = await getTicket(host, device)
    const connected = await RawWsClient.connect(host, ticket.ticket)
    client = connected.client
    assert.equal(connected.status, 101)
    client.sendJson({
      type: 'hello',
      protocolVersion: DEVICE_PROTOCOL_VERSION,
      appVersion: '0.4.0',
      scopes: ['observe', 'input'],
      capabilities: ['input.tap', 'ui.field'],
      operationStates: {
        'input.tap': { available: true, backend: 'native' },
        'input.key': { available: false, reason: 'shizuku-not-authorized' },
        'ui.field': { available: true, backend: 'native' },
      },
      backendStates: { shizuku: 'not-authorized' },
    })
    const ack = await client.nextJson()
    assert.equal(ack.type, 'hello-ack')
    assert.deepEqual(ack.features, ['capability-update', 'device-events'])
    assert.deepEqual(ack.scopes, ['observe', 'input'])
    assert.deepEqual(ack.hostScopes, ['observe', 'input', 'location'])
    let described = host.hub.describe(device.deviceId)
    assert.deepEqual(described.scopes, ['observe', 'input'])
    assert.equal(described.operationStates['input.key'].reason, 'shizuku-not-authorized')
    assert.equal(described.backendStates.shizuku, 'not-authorized')
    assert.equal(described.capabilityVersion, 1)

    client.sendJson({
      type: 'capability-update',
      capabilities: ['input.tap', 'ui.field', 'input.key'],
      operationStates: {
        'input.tap': { available: true, backend: 'native' },
        'ui.field': { available: true, backend: 'native' },
        'input.key': { available: true, backend: 'shizuku' },
      },
      backendStates: { shizuku: 'ready' },
    })
    for (let attempt = 0; attempt < 100 && host.hub.describe(device.deviceId).capabilityVersion < 2; attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    described = host.hub.describe(device.deviceId)
    assert.equal(described.capabilityVersion, 2)
    assert.equal(described.operationStates['input.key'].available, true)
    assert.equal(described.backendStates.shizuku, 'ready')
    assert.deepEqual(described.scopes, ['observe', 'input'])

    client.sendJson({
      type: 'capability-update',
      capabilities: ['input.tap'],
      operationStates: { 'input.tap': { available: true, backend: 'unknown-backend' } },
      backendStates: { shizuku: 'ready' },
    })
    const error = await client.nextJson()
    assert.equal(error.type, 'error')
    assert.equal(error.code, 'invalid-capability-update')
    // Invalid updates fail closed by closing the device session.
    assert.equal(host.hub.describe(device.deviceId).online, false)
  } finally {
    client?.destroy()
    await host.close()
  }
})

console.log(`\n${passed} checks passed`)

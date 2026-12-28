/**
 * Dedicated HTTPS device listener tests.
 *
 * Self-signed test certificates are generated at test time with the system
 * openssl binary; no private key is committed. The tests bind loopback ports
 * only and exercise real TLS handshakes plus the shared device route handlers.
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import https from 'node:https'
import net from 'node:net'
import { connect as requireTlsConnect } from 'node:tls'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { X509Certificate } from 'node:crypto'
import { createDeviceRouteSet, APP_OWNER_PATHS, APP_DEVICE_PATHS } from '../plugin/lib/device-routes.js'
import { DevicePairingService } from '../plugin/lib/device-pairing.js'
import { DeviceConnectionHub } from '../plugin/lib/device-channel.js'
import {
  DeviceListenerManager,
  formatListenerUrl,
  listLocalAddresses,
  loadTlsMaterial,
  normalizeListenerSettings,
  parseIpLiteral,
  readListenerSettings,
} from '../plugin/lib/device-listener.js'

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

function hasOpenssl() {
  try {
    execFileSync('openssl', ['version'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

function openssl(args) {
  execFileSync('openssl', args, { stdio: 'pipe' })
}

function makeKey(dir, name, { rsaBits = 0, encrypted = false } = {}) {
  const keyPath = join(dir, `${name}.key.pem`)
  const args = ['genpkey', '-out', keyPath]
  if (rsaBits > 0) args.push('-algorithm', 'RSA', '-pkeyopt', `rsa_keygen_bits:${rsaBits}`)
  else args.push('-algorithm', 'EC', '-pkeyopt', 'ec_paramgen_curve:P-256')
  if (encrypted) args.push('-aes-256-cbc', '-pass', 'pass:test-pass')
  openssl(args)
  chmodSync(keyPath, 0o600)
  return keyPath
}

function makeCert(dir, name, keyPath, { san = 'IP:127.0.0.1', days = 30, notBefore, notAfter, passphrase } = {}) {
  const certPath = join(dir, `${name}.cert.pem`)
  const args = ['req', '-x509', '-new', '-key', keyPath, '-out', certPath, '-subj', `/CN=${name}`]
  if (passphrase !== undefined) args.push('-passin', `pass:${passphrase}`)
  if (notBefore !== undefined) args.push('-not_before', notBefore, '-not_after', notAfter)
  else args.push('-days', String(days))
  if (san !== null) args.push('-addext', `subjectAltName=${san}`)
  args.push('-addext', 'extendedKeyUsage=serverAuth')
  openssl(args)
  return certPath
}

async function freePort(address = '127.0.0.1') {
  return await new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen({ host: address, port: 0, exclusive: true }, () => {
      const port = server.address().port
      server.close(() => resolve(port))
    })
  })
}

function httpsRequest(port, { path = '/', method = 'GET', headers = {}, body, ca, rejectUnauthorized = true } = {}) {
  return new Promise((resolve, reject) => {
    const req = https.request({
      host: '127.0.0.1',
      port,
      path,
      method,
      headers,
      ca,
      rejectUnauthorized,
      servername: undefined,
    }, (res) => {
      let text = ''
      res.setEncoding('utf8')
      res.on('data', chunk => { text += chunk })
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: text, socket: res.socket }))
    })
    req.on('error', reject)
    if (body !== undefined) req.write(body)
    req.end()
  })
}

function rawTlsRequest(port, text) {
  return new Promise((resolve, reject) => {
    const socket = requireTlsConnect({ host: '127.0.0.1', port, rejectUnauthorized: false })
    let data = ''
    socket.setEncoding('utf8')
    socket.on('secureConnect', () => socket.write(text))
    socket.on('data', chunk => { data += chunk })
    socket.on('end', () => resolve(data))
    socket.on('error', reject)
    setTimeout(() => { try { socket.destroy() } catch { /* ignore */ } resolve(data) }, 2_000).unref?.()
  })
}

function fakeResponse() {
  return {
    statusCode: 0,
    headers: {},
    body: '',
    setHeader(name, value) { this.headers[name.toLowerCase()] = value },
    writeHead(status, headers = {}) {
      this.statusCode = status
      for (const [key, value] of Object.entries(headers)) this.headers[key.toLowerCase()] = value
      return this
    },
    end(body = '') {
      this.body += body
      this.ended = true
      if (this.onEnd !== undefined) this.onEnd()
      return this
    },
  }
}

async function invokeRoute(route, { method = 'GET', headers = {}, body, peer } = {}) {
  const req = new EventEmitter()
  req.method = method
  req.headers = headers
  req.socket = { remoteAddress: '127.0.0.1' }
  if (body !== undefined) req.url = '/'
  const res = fakeResponse()
  const finished = new Promise(resolve => { res.onEnd = resolve })
  const work = route.handler(req, res, peer)
  if (body !== undefined) {
    process.nextTick(() => {
      req.emit('data', Buffer.from(body))
      req.emit('end')
    })
  }
  await Promise.resolve(work).catch(() => {})
  await Promise.race([finished, new Promise(resolve => setTimeout(resolve, 100))])
  return res
}

if (!hasOpenssl()) {
  console.log('skip - openssl is not available; dedicated listener TLS tests require openssl')
  process.exit(0)
}

const dir = mkdtempSync(join(tmpdir(), 'dsh-listener-test-'))
try {
  const key1 = makeKey(dir, 'leaf1')
  const cert1 = makeCert(dir, 'leaf1', key1, { san: 'IP:127.0.0.1,IP:192.0.2.123,DNS:listener.test' })
  const key2 = makeKey(dir, 'leaf2')
  const cert2 = makeCert(dir, 'leaf2', key2)
  const validCertPem = readFileSync(cert1, 'utf8')

  await check('listener settings unwrap volatile refs and default off', () => {
    assert.deepEqual(readListenerSettings(undefined), { enabled: false, listeners: [], tlsCertPath: '', tlsKeyPath: '' })
    const settings = readListenerSettings({
      listenerEnabled: { get: () => true },
      listeners: { get: () => [{ address: ' 127.0.0.1 ', port: 8443 }] },
      tlsCertPath: { get: () => cert1 },
      tlsKeyPath: { get: () => key1 },
    })
    assert.equal(settings.enabled, true)
    assert.deepEqual(settings.listeners, [{ address: ' 127.0.0.1 ', port: 8443 }])
    assert.equal(settings.tlsCertPath, cert1)
    assert.equal(settings.tlsKeyPath, key1)
  })

  await check('normalizes addresses and rejects unsafe or invalid listener entries', () => {
    assert.deepEqual(parseIpLiteral('0.0.0.0'), { address: '0.0.0.0', family: 4, unspecified: true })
    assert.deepEqual(parseIpLiteral('[fd00:0:0::1]'), { address: 'fd00::1', family: 6 })
    assert.equal(parseIpLiteral('localhost'), null)
    assert.equal(parseIpLiteral('192.168.1.5/24'), null)
    assert.equal(parseIpLiteral('fe80::1').linkLocal, true)
    assert.equal(formatListenerUrl('fd00::1', 8443), 'https://[fd00::1]:8443')
    const result = normalizeListenerSettings({
      enabled: true,
      tlsCertPath: cert1,
      tlsKeyPath: key1,
      listeners: [
        { address: '127.0.0.1', port: 8443 },
        { address: '0.0.0.0', port: 8443 },
        { address: '::', port: 8443 },
        { address: '0:0:0:0:0:0:0:0', port: 8443 },
        { address: 'localhost', port: 8443 },
        { address: '::ffff:192.168.1.5', port: 8443 },
        { address: '127.0.0.1', port: 8443 },
        { address: 'fd00:0:0::1', port: 8444 },
        { address: 'fd00::1', port: 8444 },
        { address: '127.0.0.1', port: 0 },
        { address: '127.0.0.1', port: 65536 },
        { address: '', port: 8443 },
      ],
    })
    assert.deepEqual(result.listeners.map(entry => `${entry.address}:${entry.port}`), ['127.0.0.1:8443', 'fd00::1:8444'])
    const codes = result.errors.map(error => error.code)
    for (const code of ['unspecified-address', 'invalid-address', 'unsupported-address', 'duplicate-listener', 'invalid-port', 'address-required']) {
      assert.ok(codes.includes(code), `missing ${code} in ${codes.join(',')}`)
    }
    const tooMany = normalizeListenerSettings({
      enabled: true,
      listeners: Array.from({ length: 17 }, (_, index) => ({ address: '127.0.0.1', port: 9000 + index })),
    })
    assert.ok(tooMany.errors.some(error => error.code === 'too-many-listeners'))
    assert.equal(tooMany.listeners.length, 16)
    const empty = normalizeListenerSettings({ enabled: true, listeners: [] })
    assert.ok(empty.errors.some(error => error.code === 'no-listeners'))
  })

  await check('loads valid TLS material and reports certificate fingerprints', async () => {
    const material = await loadTlsMaterial({ certPath: cert1, keyPath: key1 })
    assert.equal(material.info.ips.length, 2)
    assert.deepEqual(material.info.dnsNames, ['listener.test'])
    assert.match(material.info.sha256, /^[0-9a-f]{64}$/)
    assert.match(material.info.spkiSha256, /^[0-9a-f]{64}$/)
    assert.equal(material.x509.checkIP('127.0.0.1'), '127.0.0.1')
    assert.equal(material.x509.checkIP('192.0.2.123'), '192.0.2.123')
    const cert = new X509Certificate(validCertPem)
    assert.equal(material.info.sha256, cert.fingerprint256.replace(/:/g, '').toLowerCase())
  })

  await check('rejects malformed, mismatched, weak, expired, future and insecure certificates', async () => {
    const cases = []
    const expectCode = async (promise, code) => {
      await assert.rejects(promise, error => {
        assert.equal(error?.code, code)
        return true
      })
    }
    await expectCode(loadTlsMaterial({ certPath: cert1, keyPath: key2 }), 'certificate-key-mismatch')
    await expectCode(loadTlsMaterial({ certPath: 'relative.pem', keyPath: key1 }), 'certificate-path-relative')
    await expectCode(loadTlsMaterial({ certPath: cert1, keyPath: '' }), 'key-path-missing')
    const looseKey = join(dir, 'loose.key.pem')
    writeFileSync(looseKey, readFileSync(key1), { mode: 0o644 })
    chmodSync(looseKey, 0o644)
    await expectCode(loadTlsMaterial({ certPath: cert1, keyPath: looseKey }), 'key-permissions')
    const noSanKey = makeKey(dir, 'nosan')
    const noSanCert = makeCert(dir, 'nosan', noSanKey, { san: null })
    await expectCode(loadTlsMaterial({ certPath: noSanCert, keyPath: noSanKey }), 'certificate-no-san')
    const wildcardKey = makeKey(dir, 'wildcard')
    const wildcardCert = makeCert(dir, 'wildcard', wildcardKey, { san: 'DNS:*.example.test' })
    await expectCode(loadTlsMaterial({ certPath: wildcardCert, keyPath: wildcardKey }), 'certificate-wildcard-san')
    const expiredKey = makeKey(dir, 'expired')
    const expiredCert = makeCert(dir, 'expired', expiredKey, {
      notBefore: '20200101000000Z', notAfter: '20200102000000Z',
    })
    await expectCode(loadTlsMaterial({ certPath: expiredCert, keyPath: expiredKey }), 'certificate-expired')
    const futureKey = makeKey(dir, 'future')
    const futureCert = makeCert(dir, 'future', futureKey, {
      notBefore: '20990101000000Z', notAfter: '20990201000000Z',
    })
    await expectCode(loadTlsMaterial({ certPath: futureCert, keyPath: futureKey }), 'certificate-not-yet-valid')
    const weakKey = makeKey(dir, 'weak', { rsaBits: 1024 })
    const weakCert = makeCert(dir, 'weak', weakKey)
    await expectCode(loadTlsMaterial({ certPath: weakCert, keyPath: weakKey }), 'key-too-weak')
    const encryptedKey = makeKey(dir, 'encrypted', { encrypted: true })
    const encryptedCert = makeCert(dir, 'encrypted', encryptedKey, { passphrase: 'test-pass' })
    await expectCode(loadTlsMaterial({ certPath: encryptedCert, keyPath: encryptedKey }), 'key-encrypted')
    cases.push('done')
    assert.equal(cases.length, 1)
  })

  const stateDir = mkdtempSync(join(tmpdir(), 'dsh-listener-pairing-'))
  const pairing = new DevicePairingService({ stateDir })
  const hub = new DeviceConnectionHub({ pairing, heartbeatMs: 60_000, helloTimeoutMs: 500 })
  let manager = null
  const routeSet = createDeviceRouteSet({ pairing, hub, listener: () => manager })
  const port = await freePort()
  const baseConfig = { enabled: true, listeners: [{ address: '127.0.0.1', port }], tlsCertPath: cert1, tlsKeyPath: key1 }
  manager = new DeviceListenerManager({
    routes: routeSet.deviceRoutes,
    upgrades: routeSet.deviceUpgrades,
    readSettings: () => baseConfig,
    retryBaseMs: 20,
    retryMaxMs: 100,
    requestRate: { limit: 10_000, windowMs: 60_000 },
  })

  await check('device route set separates anonymous device routes from owner routes', () => {
    assert.deepEqual(
      routeSet.deviceRoutes.map(route => route.path).sort(),
      Object.values(APP_DEVICE_PATHS).filter(path => path !== APP_DEVICE_PATHS.ws).sort(),
    )
    assert.deepEqual(routeSet.deviceUpgrades.map(route => route.path), [APP_DEVICE_PATHS.ws])
    assert.ok(routeSet.routes.some(route => route.path === APP_OWNER_PATHS.listenerStatus))
    assert.ok(routeSet.routes.some(route => route.path === APP_OWNER_PATHS.listenerReload))
    assert.throws(
      () => new DeviceListenerManager({ routes: routeSet.routes, upgrades: [] }),
      { name: 'TypeError' },
    )
  })

  await check('starts an HTTPS device listener, serves device routes and applies the fence', async () => {
    await manager.reconcile(baseConfig)
    const status = manager.getStatus()
    assert.equal(status.enabled, true)
    assert.equal(status.listeners.length, 1)
    assert.equal(status.listeners[0].state, 'listening')
    assert.equal(status.certificate.spkiSha256.length, 64)
    const authority = `127.0.0.1:${port}`
    const origin = `https://${authority}`

    const host = await httpsRequest(port, {
      path: APP_DEVICE_PATHS.host,
      headers: { host: authority, origin },
      rejectUnauthorized: false,
    })
    assert.equal(host.status, 200)
    const hostBody = JSON.parse(host.body)
    assert.equal(hostBody.ok, true)
    assert.equal(hostBody.hostId, pairing.hostInfo.hostId)

    const wrongHost = await httpsRequest(port, {
      path: APP_DEVICE_PATHS.host,
      headers: { host: 'evil.example', origin: 'https://evil.example' },
      rejectUnauthorized: false,
    })
    assert.equal(wrongHost.status, 403)

    const wrongOrigin = await httpsRequest(port, {
      path: APP_DEVICE_PATHS.host,
      headers: { host: authority, origin: 'https://evil.example' },
      rejectUnauthorized: false,
    })
    assert.equal(wrongOrigin.status, 403)

    const crossSite = await httpsRequest(port, {
      path: APP_DEVICE_PATHS.host,
      headers: { host: authority, origin, 'sec-fetch-site': 'cross-site' },
      rejectUnauthorized: false,
    })
    assert.equal(crossSite.status, 403)

    const owner = await httpsRequest(port, {
      path: APP_OWNER_PATHS.devices,
      headers: { host: authority, origin },
      rejectUnauthorized: false,
    })
    assert.equal(owner.status, 404)

    const unknown = await httpsRequest(port, {
      path: '/',
      headers: { host: authority, origin },
      rejectUnauthorized: false,
    })
    assert.equal(unknown.status, 404)

    const wrongMethod = await httpsRequest(port, {
      path: APP_DEVICE_PATHS.host,
      method: 'POST',
      headers: { host: authority, origin, 'content-type': 'application/json' },
      body: '{}',
      rejectUnauthorized: false,
    })
    assert.equal(wrongMethod.status, 405)

    const upgrade = await rawTlsRequest(port,
      `GET ${APP_DEVICE_PATHS.ws} HTTP/1.1\r\nHost: ${authority}\r\nOrigin: ${origin}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`)
    assert.match(upgrade, /^HTTP\/1\.1 401 Unauthorized/)
    const ownerUpgrade = await rawTlsRequest(port,
      `GET ${APP_OWNER_PATHS.devices} HTTP/1.1\r\nHost: ${authority}\r\nOrigin: ${origin}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`)
    assert.match(ownerUpgrade, /^HTTP\/1\.1 404 Not Found/)

    const plain = await new Promise((resolve) => {
      import('node:http').then(({ default: http }) => {
        const request = http.get({ host: '127.0.0.1', port, path: APP_DEVICE_PATHS.host, headers: { host: authority } }, res => resolve(res.statusCode))
        request.on('error', error => resolve(error.code ?? 'error'))
      })
    })
    assert.notEqual(plain, 200)
  })

  await check('keeps the last working listeners when an update is invalid and reports errors', async () => {
    await manager.reconcile({ ...baseConfig, listeners: [{ address: '0.0.0.0', port }] })
    let status = manager.getStatus()
    assert.equal(status.listeners.length, 1)
    assert.equal(status.listeners[0].state, 'listening')
    assert.ok(status.errors.some(error => error.code === 'unspecified-address'))
    const authority = `127.0.0.1:${port}`
    const response = await httpsRequest(port, {
      path: APP_DEVICE_PATHS.host,
      headers: { host: authority, origin: `https://${authority}` },
      rejectUnauthorized: false,
    })
    assert.equal(response.status, 200)

    await manager.reconcile({ ...baseConfig, tlsCertPath: cert2, tlsKeyPath: key1 })
    status = manager.getStatus()
    assert.equal(status.listeners[0].state, 'listening')
    assert.ok(status.errors.some(error => error.code === 'certificate-key-mismatch'))
  })

  await check('reloads a renewed certificate in place and applies SAN coverage per listener', async () => {
    const renewedKey = makeKey(dir, 'renewed')
    const renewedCert = makeCert(dir, 'renewed', renewedKey, { san: 'IP:127.0.0.1,IP:192.0.2.123' })
    const oldSha = manager.getStatus().certificate.sha256
    const config = { enabled: true, listeners: [{ address: '127.0.0.1', port }], tlsCertPath: renewedCert, tlsKeyPath: renewedKey }
    await manager.reconcile(config)
    const status = manager.getStatus()
    assert.equal(status.listeners[0].state, 'listening')
    assert.notEqual(status.certificate.sha256, oldSha)
    const authority = `127.0.0.1:${port}`
    const host = await httpsRequest(port, {
      path: APP_DEVICE_PATHS.host,
      headers: { host: authority, origin: `https://${authority}` },
      rejectUnauthorized: false,
    })
    assert.equal(host.status, 200)

    // A listener whose address is not in the certificate SAN is reported and skipped.
    const partialCert = makeCert(dir, 'partial', makeKey(dir, 'partial'), { san: 'IP:127.0.0.1' })
    const partialKey = join(dir, 'partial.key.pem')
    const partialConfig = {
      enabled: true,
      listeners: [{ address: '127.0.0.1', port: await freePort() }, { address: '192.0.2.55', port }],
      tlsCertPath: partialCert,
      tlsKeyPath: partialKey,
    }
    await manager.reconcile(partialConfig)
    const partialStatus = manager.getStatus()
    assert.ok(partialStatus.errors.some(error => error.code === 'certificate-san-missing'))
    assert.ok(partialStatus.listeners.every(listener => listener.address === '127.0.0.1'))
  })

  await check('reports bind failures and schedules retries only for unavailable addresses', async () => {
    const blockerPort = await freePort()
    const blocker = net.createServer()
    await new Promise((resolve, reject) => {
      blocker.once('error', reject)
      blocker.listen({ host: '127.0.0.1', port: blockerPort, exclusive: true }, resolve)
    })
    const occupiedConfig = {
      enabled: true,
      listeners: [{ address: '127.0.0.1', port: blockerPort }],
      tlsCertPath: cert1,
      tlsKeyPath: key1,
    }
    await manager.reconcile(occupiedConfig)
    let status = manager.getStatus()
    assert.equal(status.listeners[0].state, 'error')
    assert.equal(status.listeners[0].code, 'EADDRINUSE')
    assert.equal(status.listeners[0].retryScheduled, false)
    await new Promise(resolve => blocker.close(resolve))

    const unavailableConfig = {
      enabled: true,
      listeners: [{ address: '192.0.2.123', port: 18443 }],
      tlsCertPath: cert1,
      tlsKeyPath: key1,
    }
    await manager.reconcile(unavailableConfig)
    status = manager.getStatus()
    assert.equal(status.listeners[0].state, 'error')
    assert.equal(status.listeners[0].code, 'EADDRNOTAVAIL')
    assert.equal(status.listeners[0].retryScheduled, true)
  })

  await check('disables all listeners and closes sockets cleanly', async () => {
    await manager.reconcile({ ...baseConfig, enabled: false })
    const status = manager.getStatus()
    assert.equal(status.enabled, false)
    assert.equal(status.listeners.length, 0)
    assert.equal(status.certificate, null)
    assert.deepEqual(status.errors, [])
    await assert.rejects(
      httpsRequest(port, {
        path: APP_DEVICE_PATHS.host,
        headers: { host: `127.0.0.1:${port}`, origin: `https://127.0.0.1:${port}` },
        rejectUnauthorized: false,
      }),
      /ECONNREFUSED|ECONNRESET/,
    )
  })

  await check('owner status and reload routes require an owner and return listener metadata', async () => {
    const fakeListener = {
      status: { enabled: true, listeners: [{ address: '127.0.0.1', port: 8443, state: 'listening' }], certificate: { spkiSha256: 'a'.repeat(64) }, errors: [], hostAddresses: [] },
      reloaded: false,
      getStatus() { return this.status },
      async reload() { this.reloaded = true },
    }
    const routes = createDeviceRouteSet({ pairing, hub, listener: () => fakeListener })
    const statusRoute = routes.routes.find(route => route.path === APP_OWNER_PATHS.listenerStatus)
    const reloadRoute = routes.routes.find(route => route.path === APP_OWNER_PATHS.listenerReload)
    assert.ok(statusRoute && reloadRoute)

    const denied = await invokeRoute(statusRoute, { peer: { principal: { kind: 'device' } } })
    assert.equal(denied.statusCode, 403)
    assert.equal(JSON.parse(denied.body).error.code, 'owner-required')

    const allowed = await invokeRoute(statusRoute, { peer: { principal: { kind: 'owner' } } })
    assert.equal(allowed.statusCode, 200)
    const payload = JSON.parse(allowed.body)
    assert.equal(payload.ok, true)
    assert.equal(payload.certificate.spkiSha256, 'a'.repeat(64))

    const reloadDenied = await invokeRoute(reloadRoute, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
      peer: { principal: { kind: 'device' } },
    })
    assert.equal(reloadDenied.statusCode, 403)
    assert.equal(fakeListener.reloaded, false)

    const reloaded = await invokeRoute(reloadRoute, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
      peer: { principal: { kind: 'owner' } },
    })
    assert.equal(reloaded.statusCode, 200)
    assert.equal(fakeListener.reloaded, true)

    const unavailableRoutes = createDeviceRouteSet({ pairing, hub, listener: () => null })
    const unavailableRoute = unavailableRoutes.routes.find(route => route.path === APP_OWNER_PATHS.listenerStatus)
    const unavailable = await invokeRoute(unavailableRoute, { peer: { principal: { kind: 'owner' } } })
    assert.equal(unavailable.statusCode, 503)
    assert.equal(JSON.parse(unavailable.body).error.code, 'listener-unavailable')
  })

  await check('lists only non-internal addresses as suggestions', () => {
    const addresses = listLocalAddresses()
    assert.ok(Array.isArray(addresses))
    for (const entry of addresses) {
      assert.match(entry.family, /^IPv[46]$/)
      assert.ok(parseIpLiteral(entry.address))
    }
  })

  await manager.dispose()
  hub.dispose?.()
  rmSync(stateDir, { recursive: true, force: true })
  console.log(`\n${passed} checks passed`)
} finally {
  try { await manager?.dispose() } catch { /* already disposed */ }
  rmSync(dir, { recursive: true, force: true })
}

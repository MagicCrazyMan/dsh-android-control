/**
 * Offline tests for device location: payload/records validation, adb probe
 * staging, APP RPC routing (native helper location permission), error mapping
 * and the android_location tool. No phone or DSH process is needed.
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import {
  DEVICE_PROBE_PATH,
  DEVICE_PROBE_TMP,
  LOCATION_PROBE_CLASS,
  LOCATION_PROBE_MARKER,
  LocationService,
  formatLocationResult,
  normalizeLocationRecord,
  parseLocationPayload,
  parseProbeOutput,
  selectLastKnown,
} from '../plugin/lib/location.js'
import { createAndroidTools } from '../plugin/lib/tools.js'

const jarPath = fileURLToPath(new URL('../plugin/assets/dsh-location-probe.jar', import.meta.url))
const jarSha = createHash('sha256').update(readFileSync(jarPath)).digest('hex')

function record(overrides = {}) {
  return {
    provider: 'fused',
    latitude: 12.345678,
    longitude: 123.456789,
    accuracyMeters: 37.24,
    timeMs: 1_700_000_000_000,
    ageMs: 60_000,
    mock: false,
    ...overrides,
  }
}

function payload(overrides = {}) {
  return {
    ok: true,
    locationEnabled: true,
    last: [record()],
    fresh: null,
    freshAttempted: false,
    freshError: null,
    ...overrides,
  }
}

// ---- validation and selection ----

assert.throws(() => normalizeLocationRecord(record({ latitude: '12.34****' })), /finite number/)
assert.throws(() => normalizeLocationRecord(record({ latitude: 91 })), /out of range/)
assert.throws(() => normalizeLocationRecord(record({ longitude: -181 })), /out of range/)
assert.throws(() => normalizeLocationRecord(record({ provider: 'gps ****' })), /provider is invalid/)
assert.throws(() => normalizeLocationRecord(record({ accuracyMeters: -1 })), /negative/)
assert.throws(() => normalizeLocationRecord(record({ ageMs: -1 })), /negative/)
assert.equal(normalizeLocationRecord(record({ accuracyMeters: null, ageMs: null, timeMs: 0 })).accuracyMeters, null)

const parsed = parseLocationPayload(payload({
  last: [
    record({ provider: 'network', ageMs: 100_000, accuracyMeters: 50 }),
    record({ provider: 'gps ****', latitude: 12 }),
    record({ provider: 'fused', ageMs: 100_000, accuracyMeters: 20 }),
    record({ provider: 'gps', ageMs: 300_000, accuracyMeters: 5 }),
  ],
}))
assert.equal(parsed.last.length, 3, 'malformed/redacted records are dropped')
assert.equal(selectLastKnown(parsed.last).provider, 'fused', 'same age prefers the better accuracy')
const noAge = parseLocationPayload(payload({
  last: [
    normalizeLocationRecord(record({ provider: 'gps', ageMs: null, accuracyMeters: 5 })),
    normalizeLocationRecord(record({ provider: 'network', ageMs: 1000, accuracyMeters: 90 })),
  ],
}))
assert.equal(selectLastKnown(noAge.last).provider, 'network', 'a known age beats an unknown age')

const probeText = [
  'WARNING: linker: something',
  `${LOCATION_PROBE_MARKER}${JSON.stringify(payload())}`,
  '',
].join('\n')
assert.equal(parseProbeOutput(probeText).last.length, 1)
assert.throws(() => parseProbeOutput('no marker here'), /no result/)
assert.throws(() => parseProbeOutput(`${LOCATION_PROBE_MARKER}{bad json`), /invalid JSON/)
assert.throws(() => parseProbeOutput(`${LOCATION_PROBE_MARKER}${JSON.stringify({ ok: false, error: 'boom' })}`), /boom/)
assert.equal(parseLocationPayload(payload({ locationEnabled: false, last: [] })).locationEnabled, false)

// ---- result formatting ----

const fresh = record({ provider: 'gps', latitude: 12.3456784, longitude: 123.4567894, accuracyMeters: 8.26, ageMs: 2000, mock: true })
const freshResult = formatLocationResult({
  serial: 'app:device-1',
  transport: 'app',
  payload: parseLocationPayload(payload({ fresh, last: [record({ ageMs: 999_999 })] })),
  now: 1_700_000_000_000,
})
assert.equal(freshResult.source, 'fresh')
assert.equal(freshResult.provider, 'gps')
assert.equal(freshResult.latitude, 12.345678)
assert.equal(freshResult.longitude, 123.456789)
assert.equal(freshResult.accuracyMeters, 8.3)
assert.equal(freshResult.ageMs, 2000)
assert.equal(freshResult.mock, true)
assert.equal(freshResult.fixTime, new Date(1_700_000_000_000).toISOString())

const cachedResult = formatLocationResult({
  serial: 'usb-1',
  transport: 'adb',
  payload: parseLocationPayload(payload({
    freshAttempted: true,
    freshError: 'no fresh fix within 10000 ms',
    last: [record({ ageMs: null, timeMs: 1_699_999_940_000 })],
  })),
  now: 1_700_000_000_000,
})
assert.equal(cachedResult.source, 'last-known')
assert.equal(cachedResult.ageMs, 60_000)
assert.equal(cachedResult.freshError, 'no fresh fix within 10000 ms')
assert.equal(cachedResult.fixTime, new Date(1_699_999_940_000).toISOString())

assert.throws(
  () => formatLocationResult({
    serial: 's',
    transport: 'adb',
    payload: parseLocationPayload(payload({ locationEnabled: false, last: [] })),
  }),
  /Location is disabled/,
)
assert.throws(
  () => formatLocationResult({
    serial: 's',
    transport: 'app',
    payload: parseLocationPayload(payload({ last: [], freshAttempted: true, freshError: 'timed out' })),
  }),
  /No location fix is available \(timed out\)/,
)
assert.throws(
  () => formatLocationResult({
    serial: 's',
    transport: 'app',
    payload: parseLocationPayload(payload({ last: [] })),
  }),
  /No location fix is available/,
)

// ---- LocationService: adb path ----

function adbController({ digest = '', probeOutput = `${LOCATION_PROBE_MARKER}${JSON.stringify(payload())}`, shellError = null } = {}) {
  const calls = { shell: [], adb: [] }
  const controller = {
    async resolve() {
      return { serial: 'usb-serial', transport: 'adb' }
    },
    async shell(serial, command, options = {}) {
      calls.shell.push({ serial, command, options })
      if (command.startsWith('sha256sum ')) return digest
      if (command.startsWith('chmod ')) return ''
      if (command.includes(LOCATION_PROBE_CLASS)) {
        if (shellError) throw new Error(shellError)
        return probeOutput
      }
      throw new Error(`unexpected shell command: ${command}`)
    },
    async rawShell() {
      throw new Error('adb path must not use rawShell')
    },
    adb: {
      async run(args, options) {
        calls.adb.push({ args, options })
        return { code: 0, stdout: Buffer.alloc(0), stderr: '' }
      },
    },
  }
  return { controller, calls }
}

{
  const { controller, calls } = adbController({ digest: '' })
  const service = new LocationService({ controller, jarPath, logger: { warn() {} } })
  const result = await service.query({ timeoutMs: 4000 })
  assert.equal(result.source, 'last-known')
  assert.equal(result.transport, 'adb')
  assert.equal(calls.adb.length, 1, 'missing/incorrect probe hash pushes the jar')
  assert.deepEqual(calls.adb[0].args.slice(0, 3), ['-s', 'usb-serial', 'push'])
  assert.equal(calls.adb[0].args[4], DEVICE_PROBE_TMP)
  assert.ok(calls.shell.some(call => call.command.includes(`mv ${DEVICE_PROBE_TMP} ${DEVICE_PROBE_PATH}`)))
  const probe = calls.shell.find(call => call.command.includes(LOCATION_PROBE_CLASS))
  assert.ok(probe.command.includes(`CLASSPATH=${DEVICE_PROBE_PATH} /system/bin/app_process / ${LOCATION_PROBE_CLASS}`))
  assert.ok(probe.command.includes('--timeout-ms 4000'))
  assert.equal(probe.command.includes('--fresh'), false)
  assert.equal(probe.options.timeoutMs, 12_000)
}

{
  const freshPayload = payload({
    fresh: record({ provider: 'gps', ageMs: 1000 }),
    freshAttempted: true,
  })
  const { controller, calls } = adbController({
    digest: jarSha,
    probeOutput: `${LOCATION_PROBE_MARKER}${JSON.stringify(freshPayload)}`,
  })
  const service = new LocationService({ controller, jarPath })
  const result = await service.query({ fresh: true, timeoutMs: 7000 })
  assert.equal(result.source, 'fresh')
  assert.equal(result.provider, 'gps')
  assert.equal(calls.adb.length, 0, 'matching probe hash reuses the device jar')
  const probe = calls.shell.find(call => call.command.includes(LOCATION_PROBE_CLASS))
  assert.ok(probe.command.includes('--timeout-ms 7000 --fresh'))
  assert.equal(probe.options.timeoutMs, 15_000)
}

{
  const { controller } = adbController({ digest: jarSha, shellError: 'adb shell failed: killed\nsecret-coordinate-should-not-leak' })
  const service = new LocationService({ controller, jarPath })
  await assert.rejects(
    () => service.query({}),
    error => error.message.startsWith('location probe failed:') && !error.message.includes('DSH_LOCATION'),
  )
}

// ---- LocationService: APP path (native helper location permission) ----

function appController({ scopes = ['location'], capabilities = ['location.get'], response = payload(), error = null } = {}) {
  const calls = { appLocation: [] }
  const controller = {
    appDevices: {
      find(deviceId) {
        assert.equal(deviceId, 'device-1')
        return { scopes, capabilities }
      },
    },
    async resolve() {
      return { serial: 'app:device-1', transport: 'app', appDeviceId: 'device-1' }
    },
    async appLocation(serial, options) {
      calls.appLocation.push({ serial, options })
      if (error) throw error
      return response
    },
    async shell() {
      throw new Error('APP location must not run adb shell')
    },
    async rawShell() {
      throw new Error('APP location must not run shell commands')
    },
  }
  return { controller, calls }
}

{
  const { controller, calls } = appController({
    response: payload({
      fresh: record({ provider: 'network', ageMs: 1500, accuracyMeters: 44.44 }),
      freshAttempted: true,
    }),
  })
  const service = new LocationService({ controller, jarPath })
  const result = await service.query({ fresh: true, timeoutMs: 5000 })
  assert.equal(result.transport, 'app')
  assert.equal(result.source, 'fresh')
  assert.equal(result.provider, 'network')
  assert.equal(result.serial, 'app:device-1')
  assert.deepEqual(calls.appLocation, [{ serial: 'app:device-1', options: { fresh: true, timeoutMs: 5000 } }])
}

for (const [label, options, pattern] of [
  ['missing scope', { scopes: ['observe'] }, /requires the "location" capability/],
  ['old helper capability', { capabilities: ['shell.exec'] }, /does not support location/],
]) {
  const { controller, calls } = appController(options)
  const service = new LocationService({ controller, jarPath })
  await assert.rejects(() => service.query({}), pattern, label)
  assert.equal(calls.appLocation.length, 0, `${label} must not send the RPC`)
}

for (const [label, errorCode, pattern] of [
  ['permission missing', 'location-permission-required', /Location permission is not granted to the helper app/],
  ['scope denied by phone', 'missing-scope', /did not accept the "location" capability/],
  ['device scope denied', 'scope-denied', /did not accept the "location" capability/],
  ['RPC timeout', 'timeout', /did not answer the location request in time/],
  ['unavailable', 'location-unavailable', /location request failed/],
]) {
  const error = Object.assign(new Error(`failure ${errorCode}`), { code: errorCode })
  const { controller } = appController({ error })
  const service = new LocationService({ controller, jarPath })
  await assert.rejects(() => service.query({}), pattern, label)
}

{
  const { controller } = appController({ response: payload({ locationEnabled: false, last: [] }) })
  const service = new LocationService({ controller, jarPath })
  await assert.rejects(() => service.query({}), /Location is disabled/)
}

// ---- tool definition ----

const queryCalls = []
const locationOptions = []
const locationService = {
  async query(options) {
    queryCalls.push(options)
    locationOptions.push(Object.keys(options).sort())
    return { serial: 's', transport: 'adb', source: 'last-known', latitude: 1, longitude: 2 }
  },
}
const parserTools = createAndroidTools({ get: () => undefined }, {}, {
  visionHint: 'test',
  location: locationService,
})
assert.equal(parserTools.length, 19)
const locationTool = parserTools.find(item => item.name === 'android_location')
assert.ok(locationTool, 'android_location is registered')
assert.equal(locationTool.parameters.additionalProperties, false)
assert.deepEqual(locationTool.parameters.properties.fresh.type, 'boolean')
assert.equal(locationTool.parameters.properties.timeoutMs.type, 'number')
const signal = new AbortController().signal
await locationTool.execute({ fresh: true, timeoutMs: 99_999 }, { signal })
assert.equal(queryCalls.length, 1)
assert.equal(queryCalls[0].fresh, true)
assert.equal(queryCalls[0].timeoutMs, 30_000)
assert.equal(queryCalls[0].signal, signal)
await locationTool.execute({ timeoutMs: 1 }, { signal })
assert.equal(queryCalls[1].fresh, false)
assert.equal(queryCalls[1].timeoutMs, 1_000)
await locationTool.execute({}, { signal })
assert.equal(queryCalls[2].timeoutMs, 10_000)
await assert.rejects(() => locationTool.execute({ timeoutMs: 'soon' }, { signal }), /finite number/)
const aborted = new AbortController()
aborted.abort()
await assert.rejects(() => locationTool.execute({}, { signal: aborted.signal }), /abort/i)
const noLocationTools = createAndroidTools({ get: () => undefined }, {}, { visionHint: 'test' })
await assert.rejects(
  () => noLocationTools.find(item => item.name === 'android_location').execute({}, { signal }),
  /location service is unavailable/,
)

console.log('ok - location payload/selection, adb probe staging, APP native permission routing, errors and tool contract')

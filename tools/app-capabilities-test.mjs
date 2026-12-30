/**
 * Offline tests for the shared APP capability catalog, availability reasons,
 * browser-side gating store and helper catalog parity.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  CAPABILITY_CATALOG,
  deviceSnapshot,
  evaluateCapability,
  evaluateDeviceCapabilities,
} from '../plugin/lib/app-capabilities.js'
import {
  applyCapabilityInfo,
  capabilityGate,
  capabilityGateAll,
  capabilityMode,
  fileRootGate,
  resetCapabilityInfo,
  subscribeCapabilities,
} from '../src/client/platform/capabilities.js'

const commonScopes = ['observe', 'input', 'files', 'location', 'notify']

function appDevice(overrides = {}) {
  const operationStates = {
    'location.get': { available: true, backend: 'native' },
    'notify.post': { available: true, backend: 'native' },
    'ui.tree': { available: true, backend: 'native' },
    'ui.field': { available: true, backend: 'native' },
    'ui.field.setText': { available: true, backend: 'native' },
    'ui.field.imeAction': { available: true, backend: 'native' },
    'input.tap': { available: true, backend: 'native' },
    'input.swipe': { available: true, backend: 'native' },
    'input.global': { available: true, backend: 'native' },
    'input.volume': { available: true, backend: 'native' },
    'input.key': { available: false, reason: 'shizuku-not-authorized' },
    'input.text': { available: false, reason: 'shizuku-not-authorized' },
    'screen.capture': { available: true, backend: 'native' },
    'apps.list': { available: true, backend: 'native' },
    'files.list': { available: false, reason: 'files-access-required' },
    'files.read': { available: false, reason: 'files-access-required' },
    'files.write': { available: false, reason: 'files-access-required' },
    'files.shared': { available: false, reason: 'files-access-required' },
    'files.privileged': { available: false, reason: 'shizuku-not-authorized' },
    ...overrides.operationStates,
  }
  const capabilities = Object.entries(operationStates)
    .filter(([, value]) => value.available === true)
    .map(([name]) => name)
  return {
    online: true,
    scopes: overrides.scopes ?? commonScopes,
    capabilities,
    operationStates,
    backendStates: overrides.backendStates ?? { shizuku: 'not-authorized' },
  }
}

// Catalog covers every operation emitted by the helper.
const helperSource = readFileSync(
  new URL('../helper/src/com/magiccrazyman/dsh/androidcontrol/remote/DeviceCapabilities.java', import.meta.url),
  'utf8',
)
const emitted = new Set(
  [...helperSource.matchAll(/"(?:location|notify|notifications|ui|apps|device|ime|input|screen|shell|scrcpy|files|clipboard)\.[A-Za-z0-9.]+"/g)]
    .map(match => match[0].slice(1, -1)),
)
for (const name of emitted) {
  assert.ok(CAPABILITY_CATALOG[name] !== undefined, `catalog missing helper capability ${name}`)
}
for (const name of Object.keys(CAPABILITY_CATALOG)) {
  assert.ok(emitted.has(name), `helper does not emit catalog capability ${name}`)
}

// Native availability does not require Shizuku.
const native = deviceSnapshot(appDevice())
for (const name of ['location.get', 'notify.post', 'ui.tree', 'input.tap', 'input.global', 'input.volume', 'screen.capture', 'apps.list']) {
  const result = evaluateCapability(native, name)
  assert.equal(result.available, true, `${name} should be available natively`)
  assert.equal(result.backend, 'native')
}

// Shizuku-only capability explains exactly what is missing.
const key = evaluateCapability(native, 'input.key')
assert.equal(key.available, false)
assert.equal(key.reason, 'shizuku-not-authorized')
assert.match(key.text, /Shizuku 授权/)

// Missing scope takes precedence and mentions the grant location.
const observeOnly = deviceSnapshot(appDevice({ scopes: ['observe'] }))
const noInput = evaluateCapability(observeOnly, 'input.tap')
assert.equal(noInput.available, false)
assert.match(noInput.text, /尚未授予“控制”能力/)
const noNotify = evaluateCapability(observeOnly, 'notify.post')
assert.equal(noNotify.available, false)
assert.match(noNotify.text, /尚未授予“推送通知”能力/)

// Native notification availability explains the Android notification permission.
const notifyDenied = evaluateCapability(deviceSnapshot(appDevice({
  operationStates: { 'notify.post': { available: false, reason: 'notification-permission-required' } },
})), 'notify.post')
assert.equal(notifyDenied.available, false)
assert.equal(notifyDenied.reason, 'notification-permission-required')
assert.match(notifyDenied.text, /通知权限/)
assert.match(notifyDenied.text, /允许通知/)

// Native requirement plus Shizuku alternative are both explained.
const noAccessibility = deviceSnapshot(appDevice({
  operationStates: {
    'input.tap': { available: false, reason: 'accessibility-disabled' },
    'screen.capture': { available: false, reason: 'accessibility-disabled' },
  },
}))
const tap = evaluateCapability(noAccessibility, 'input.tap')
assert.equal(tap.available, false)
assert.match(tap.text, /无障碍服务/)
assert.match(tap.text, /Shizuku/)
const screenshot = evaluateCapability(noAccessibility, 'screen.capture')
assert.match(screenshot.text, /Shizuku/)

// Shizuku can be selected as a fallback backend for shared native features.
const shizukuReady = deviceSnapshot(appDevice({
  operationStates: {
    'input.tap': { available: true, backend: 'shizuku' },
    'screen.capture': { available: true, backend: 'shizuku' },
  },
  backendStates: { shizuku: 'ready' },
}))
assert.equal(evaluateCapability(shizukuReady, 'input.tap').backend, 'shizuku')
assert.equal(evaluateCapability(shizukuReady, 'screen.capture').backend, 'shizuku')

// Old helpers without operation states fall back to their capabilities list.
const oldHelper = deviceSnapshot({
  online: true,
  scopes: ['observe', 'input'],
  capabilities: ['input.tap', 'screen.capture'],
  operationStates: null,
  backendStates: null,
})
assert.equal(evaluateCapability(oldHelper, 'input.tap').available, true)
assert.equal(evaluateCapability(oldHelper, 'input.key').available, false)
assert.match(evaluateCapability(oldHelper, 'input.key').text, /升级 helper/)

// Offline devices disable everything with an offline explanation.
const offline = evaluateCapability({ online: false, scopes: [], capabilities: [] }, 'ui.field')
assert.equal(offline.available, false)
assert.match(offline.text, /设备离线/)

// Every catalog capability evaluates without throwing for a full snapshot.
const all = evaluateDeviceCapabilities(native)
assert.equal(Object.keys(all).length, Object.keys(CAPABILITY_CATALOG).length)

// Browser store: neutral state keeps controls enabled; APP info gates them.
let notifications = 0
const unsubscribe = subscribeCapabilities(() => { notifications += 1 })
try {
  resetCapabilityInfo()
  assert.equal(capabilityMode(), 'unknown')
  assert.equal(capabilityGate('input.key').available, true)

  applyCapabilityInfo({
    transport: 'app',
    appConnection: native,
    fileRoots: [
      { path: '/sdcard', available: false, message: '需要所有文件访问权限，或授权 Shizuku' },
      { path: '/data/local/tmp', available: false, message: '需要 Shizuku 授权' },
    ],
  })
  assert.equal(capabilityMode(), 'app')
  assert.equal(capabilityGate('input.tap').available, true)
  assert.equal(capabilityGateAll(['ui.field', 'ui.field.setText']).available, true)
  assert.equal(capabilityGateAll(['ui.field', 'input.key']).available, false)
  const clipboardOff = deviceSnapshot(appDevice({
    operationStates: {
      'clipboard.read': { available: false, reason: 'shizuku-not-authorized' },
      'clipboard.write': { available: false, reason: 'shizuku-not-authorized' },
    },
  }))
  assert.equal(evaluateCapability(clipboardOff, 'clipboard.read').available, false)
  assert.match(evaluateCapability(clipboardOff, 'clipboard.read').text, /Shizuku 授权/)
  applyCapabilityInfo({
    transport: 'app',
    appConnection: clipboardOff,
    fileRoots: [],
  })
  assert.equal(capabilityGate(['clipboard.read', 'clipboard.write']).available, false)
  assert.match(capabilityGate(['clipboard.read', 'clipboard.write']).text, /Shizuku 授权/)
  applyCapabilityInfo({
    transport: 'app',
    appConnection: native,
    fileRoots: [
      { path: '/sdcard', available: false, message: '需要所有文件访问权限，或授权 Shizuku' },
      { path: '/data/local/tmp', available: false, message: '需要 Shizuku 授权' },
    ],
  })
  assert.equal(fileRootGate('/sdcard/Download').available, false)
  assert.match(fileRootGate('/sdcard/Download').text, /所有文件访问/)
  assert.equal(fileRootGate('/data/local/tmp/a').available, false)
  assert.match(fileRootGate('/data/local/tmp/a').text, /Shizuku/)
  assert.equal(fileRootGate('/unknown').available, true)

  const before = notifications
  applyCapabilityInfo({
    transport: 'app',
    appConnection: native,
    fileRoots: [
      { path: '/sdcard', available: false, message: '需要所有文件访问权限，或授权 Shizuku' },
      { path: '/data/local/tmp', available: false, message: '需要 Shizuku 授权' },
    ],
  })
  assert.equal(notifications, before, 'identical capability snapshots must not notify')

  applyCapabilityInfo({ transport: 'usb' })
  assert.equal(capabilityMode(), 'adb')
  assert.equal(capabilityGate('input.key').available, true)
  assert.equal(fileRootGate('/data/local/tmp/a').available, true)
} finally {
  unsubscribe()
  resetCapabilityInfo()
}

console.log('APP capability catalog, reasons and browser gate tests passed')

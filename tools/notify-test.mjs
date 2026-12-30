/**
 * Offline tests for Agent-pushed APP notifications: input validation, scope
 * and capability parity with the helper, and android_notify tool dispatch.
 * No phone or DSH process is needed.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { DEVICE_SCOPES, normalizeScopes } from '../plugin/lib/device-auth.js'
import {
  CAPABILITY_CATALOG,
  SCOPE_LABELS,
  deviceSnapshot,
  evaluateCapability,
} from '../plugin/lib/app-capabilities.js'
import {
  DEFAULT_NOTIFICATION_TITLE,
  MAX_NOTIFICATION_TEXT_CODE_POINTS,
  MAX_NOTIFICATION_TITLE_CODE_POINTS,
  normalizeNotificationInput,
} from '../plugin/lib/notifications.js'
import { createAndroidTools } from '../plugin/lib/tools.js'

// ---- validation and defaults ----

assert.deepEqual(normalizeNotificationInput({ text: '  任务完成\n请查看  ' }), {
  title: DEFAULT_NOTIFICATION_TITLE,
  text: '任务完成\n请查看',
})
assert.deepEqual(normalizeNotificationInput({ title: ' 标题 ', text: '正文' }), {
  title: '标题',
  text: '正文',
})
assert.equal(normalizeNotificationInput({ title: '😀'.repeat(MAX_NOTIFICATION_TITLE_CODE_POINTS), text: 'x' }).title.length,
  MAX_NOTIFICATION_TITLE_CODE_POINTS * 2, 'limits count Unicode code points, not UTF-16 units')
assert.equal(
  normalizeNotificationInput({ text: '😀'.repeat(MAX_NOTIFICATION_TEXT_CODE_POINTS) }).text.length,
  MAX_NOTIFICATION_TEXT_CODE_POINTS * 2,
)
assert.throws(() => normalizeNotificationInput(null), /object/)
assert.throws(() => normalizeNotificationInput([]), /object/)
assert.throws(() => normalizeNotificationInput({}), /text must be a string/)
assert.throws(() => normalizeNotificationInput({ text: '   ' }), /non-empty/)
assert.throws(() => normalizeNotificationInput({ title: 42, text: 'x' }), /title must be a string/)
assert.throws(() => normalizeNotificationInput({ title: '  ', text: 'x' }), /title must not be empty/)
assert.throws(
  () => normalizeNotificationInput({ title: 'a'.repeat(MAX_NOTIFICATION_TITLE_CODE_POINTS + 1), text: 'x' }),
  /title must be at most/,
)
assert.throws(
  () => normalizeNotificationInput({ text: 'a'.repeat(MAX_NOTIFICATION_TEXT_CODE_POINTS + 1) }),
  /text must be at most/,
)

// ---- scope/capability catalog and helper parity ----

assert.deepEqual(DEVICE_SCOPES, ['observe', 'input', 'files', 'location', 'clipboard', 'notify', 'notifications', 'shell'])
assert.deepEqual(normalizeScopes(['shell', 'notify', 'observe', 'notify'], false), ['observe', 'notify', 'shell'])
assert.equal(SCOPE_LABELS.notify, '推送通知')
assert.equal(SCOPE_LABELS.notifications, '读取通知')
assert.deepEqual(CAPABILITY_CATALOG['notify.post'], {
  label: '推送手机通知',
  scopes: ['notify'],
  backends: ['native'],
})

const available = deviceSnapshot({
  online: true,
  scopes: ['notify'],
  capabilities: ['notify.post'],
  operationStates: { 'notify.post': { available: true, backend: 'native' } },
  backendStates: { shizuku: 'not-installed' },
})
assert.deepEqual(evaluateCapability(available, 'notify.post'), {
  available: true,
  reason: null,
  text: '推送手机通知',
  backend: 'native',
})
const missingScope = evaluateCapability(deviceSnapshot({
  online: true,
  scopes: ['observe'],
  operationStates: { 'notify.post': { available: true, backend: 'native' } },
  backendStates: { shizuku: 'not-installed' },
}), 'notify.post')
assert.equal(missingScope.available, false)
assert.match(missingScope.text, /尚未授予“推送通知”能力/)
const permissionDenied = evaluateCapability(deviceSnapshot({
  online: true,
  scopes: ['notify'],
  operationStates: { 'notify.post': { available: false, reason: 'notification-permission-required' } },
  backendStates: { shizuku: 'not-installed' },
}), 'notify.post')
assert.equal(permissionDenied.available, false)
assert.equal(permissionDenied.reason, 'notification-permission-required')
assert.match(permissionDenied.text, /通知权限/)
const oldHelper = evaluateCapability(deviceSnapshot({
  online: true,
  scopes: ['notify'],
  capabilities: ['input.tap'],
  operationStates: null,
  backendStates: null,
}), 'notify.post')
assert.equal(oldHelper.available, false)
assert.equal(oldHelper.reason, 'helper-unsupported')
assert.match(oldHelper.text, /升级 helper/)

const helperRoot = new URL('../helper/', import.meta.url)
const protocolSource = readFileSync(new URL('src/com/magiccrazyman/dsh/androidcontrol/remote/DeviceProtocol.java', helperRoot), 'utf8')
const capabilitiesSource = readFileSync(new URL('src/com/magiccrazyman/dsh/androidcontrol/remote/DeviceCapabilities.java', helperRoot), 'utf8')
const notificationSource = readFileSync(new URL('src/com/magiccrazyman/dsh/androidcontrol/remote/NotificationOperations.java', helperRoot), 'utf8')
const panelSource = readFileSync(new URL('src/com/magiccrazyman/dsh/androidcontrol/remote/RemotePanel.java', helperRoot), 'utf8')
const manifestSource = readFileSync(new URL('AndroidManifest.xml', helperRoot), 'utf8')
assert.match(protocolSource, /Arrays\.asList\("observe", "input", "files", "location", "clipboard", "notify", "notifications", "shell"\)/)
assert.match(capabilitiesSource, /"notify\.post"/)
assert.match(capabilitiesSource, /notification-permission-required/)
assert.match(notificationSource, /CHANNEL_ID = "dsh_agent_notifications"/)
assert.match(notificationSource, /POST_NOTIFICATIONS/)
assert.match(notificationSource, /BigTextStyle/)
assert.match(manifestSource, /android\.permission\.POST_NOTIFICATIONS/)
assert.match(panelSource, /SCOPE_LABELS\.put\("notify", "推送通知"\)/)
assert.match(panelSource, /SCOPE_LABELS\.put\("notifications", "读取通知"\)/)
assert.match(panelSource, /requestNotificationPermission/)
assert.match(panelSource, /notification_auth_button/)

// ---- tool dispatch ----

const calls = []
const appController = {
  async exclusive(task) { return task() },
  async resolve() { return { serial: 'app:device-1', transport: 'app' } },
  async appNotify(serial, input) {
    calls.push({ serial, input })
    return { ok: true, posted: true, serial, notificationId: 'dsh-agent-1', ...input }
  },
}
const tools = createAndroidTools({ get: () => undefined }, appController, { visionHint: 'test' })
assert.equal(tools.length, 19)
const notifyTool = tools.find(item => item.name === 'android_notify')
assert.ok(notifyTool, 'android_notify is registered')
assert.equal(notifyTool.parameters.additionalProperties, false)
assert.deepEqual(notifyTool.parameters.required, ['text'])
assert.equal(notifyTool.parameters.properties.title.type, 'string')
assert.equal(notifyTool.parameters.properties.text.type, 'string')
assert.match(notifyTool.description, /APP/)
assert.match(notifyTool.description, /notify.*scope/)
assert.deepEqual(
  await notifyTool.execute({ title: ' 进度 ', text: ' 已完成 ' }, {}),
  {
    ok: true,
    posted: true,
    serial: 'app:device-1',
    notificationId: 'dsh-agent-1',
    title: '进度',
    text: '已完成',
  },
)
assert.deepEqual(calls, [{ serial: 'app:device-1', input: { title: '进度', text: '已完成' } }])
await assert.rejects(() => notifyTool.execute({ text: '  ' }, {}), /non-empty/)
assert.equal(calls.length, 1, 'invalid input must not reach the device')
const aborted = new AbortController()
aborted.abort()
await assert.rejects(() => notifyTool.execute({ text: 'x' }, { signal: aborted.signal }), /abort/i)

const adbTools = createAndroidTools({ get: () => undefined }, {
  async exclusive(task) { return task() },
  async resolve() { return { serial: 'usb-1', transport: 'adb' } },
  async appNotify() { throw new Error('must not call APP RPC for adb device') },
}, { visionHint: 'test' })
await assert.rejects(
  () => adbTools.find(item => item.name === 'android_notify').execute({ text: 'hello' }, {}),
  /adb mode is not supported/,
)

console.log('ok - notify validation, scope/capability parity and android_notify tool dispatch')

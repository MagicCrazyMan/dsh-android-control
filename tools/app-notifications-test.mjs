/**
 * Offline tests for APP notification reading and notification-triggered
 * Schedule automation. No phone, DSH Host or Schedule service is required.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readFileSync as readSource } from 'node:fs'
import { DEVICE_SCOPES } from '../plugin/lib/device-auth.js'
import {
  CAPABILITY_CATALOG,
  SCOPE_LABELS,
  evaluateCapability,
  deviceSnapshot,
} from '../plugin/lib/app-capabilities.js'
import {
  AppNotificationCenter,
  NOTIFICATIONS_CAPABILITY,
  NOTIFICATIONS_SCOPE,
  normalizeNotificationItem,
  normalizeRuleInput,
} from '../plugin/lib/app-notifications.js'
import { createNotificationRulesAdmin } from '../plugin/lib/notification-rules-admin.js'
import { createAndroidTools } from '../plugin/lib/tools.js'

const delay = ms => new Promise(resolve => setTimeout(resolve, ms))

function item(overrides = {}) {
  return {
    id: 'notif-1',
    package: 'com.example.chat',
    appLabel: '聊天',
    title: '张三',
    text: '你好',
    subText: '',
    postedAt: 1767000000000,
    ongoing: false,
    clearable: true,
    category: 'msg',
    truncated: false,
    contentMayBeRedacted: false,
    images: [],
    ...overrides,
  }
}

// ---- scope/capability catalog ----

assert.ok(DEVICE_SCOPES.includes('notifications'))
assert.ok(DEVICE_SCOPES.includes('notify'))
assert.equal(SCOPE_LABELS.notify, '推送通知')
assert.equal(SCOPE_LABELS.notifications, '读取通知')
assert.deepEqual(CAPABILITY_CATALOG['notifications.read'], {
  label: '读取通知',
  scopes: ['notifications'],
  backends: ['native'],
})

const readCapability = evaluateCapability(deviceSnapshot({
  online: true,
  scopes: ['notifications'],
  capabilities: ['notifications.read'],
  operationStates: { 'notifications.read': { available: true, backend: 'native' } },
  backendStates: { shizuku: 'not-installed' },
}), NOTIFICATIONS_CAPABILITY)
assert.equal(readCapability.available, true)
assert.equal(readCapability.backend, 'native')
const readOnlyPushMissing = evaluateCapability(deviceSnapshot({
  online: true,
  scopes: ['notifications'],
  operationStates: { 'notify.post': { available: true, backend: 'native' } },
  backendStates: { shizuku: 'not-installed' },
}), 'notify.post')
assert.equal(readOnlyPushMissing.available, false)
assert.match(readOnlyPushMissing.text, /推送通知/)
const pushOnlyReadMissing = evaluateCapability(deviceSnapshot({
  online: true,
  scopes: ['notify'],
  operationStates: { 'notifications.read': { available: true, backend: 'native' } },
  backendStates: { shizuku: 'not-installed' },
}), 'notifications.read')
assert.equal(pushOnlyReadMissing.available, false)
assert.match(pushOnlyReadMissing.text, /读取通知/)

const helperRoot = new URL('../helper/', import.meta.url)
const protocolSource = readSource(new URL('src/com/magiccrazyman/dsh/androidcontrol/remote/DeviceProtocol.java', helperRoot), 'utf8')
const capabilitiesSource = readSource(new URL('src/com/magiccrazyman/dsh/androidcontrol/remote/DeviceCapabilities.java', helperRoot), 'utf8')
const manifestSource = readSource(new URL('AndroidManifest.xml', helperRoot), 'utf8')
const panelSource = readSource(new URL('src/com/magiccrazyman/dsh/androidcontrol/remote/RemotePanel.java', helperRoot), 'utf8')
const nativeSource = readSource(new URL('src/com/magiccrazyman/dsh/androidcontrol/remote/NativeDeviceOperations.java', helperRoot), 'utf8')
const imageSource = readSource(new URL('src/com/magiccrazyman/dsh/androidcontrol/remote/NotificationImageOperations.java', helperRoot), 'utf8')
assert.match(protocolSource, /"notify", "notifications", "shell"/)
assert.match(capabilitiesSource, /notifications\.read/)
assert.match(capabilitiesSource, /notification-access-required/)
assert.match(manifestSource, /BIND_NOTIFICATION_LISTENER_SERVICE/)
assert.match(manifestSource, /AppNotificationListenerService/)
assert.match(panelSource, /SCOPE_LABELS\.put\("notify", "推送通知"\)/)
assert.match(panelSource, /SCOPE_LABELS\.put\("notifications", "读取通知"\)/)
assert.match(nativeSource, /notifications\.image/)
assert.match(imageSource, /EXTRA_PICTURE/)
assert.match(imageSource, /getSmallIcon\(\)/)

// ---- payload validation ----

const normalized = normalizeNotificationItem(item())
assert.deepEqual(normalized, item())
assert.equal(normalizeNotificationItem(item({ package: 'bad package' })), null)
assert.equal(normalizeNotificationItem(item({ title: 'x'.repeat(201) })), null)
assert.equal(normalizeNotificationItem(item({ postedAt: -1 })), null)
assert.equal(normalizeNotificationItem(item({ ongoing: 'yes' })), null)
assert.equal(normalizeNotificationItem(null), null)
assert.deepEqual(normalizeNotificationItem(item({ images: ['picture', 'smallIcon'] })).images, ['picture', 'smallIcon'])
assert.equal(normalizeNotificationItem(item({ images: ['bogus'] })), null)
assert.equal(normalizeNotificationItem(item({ images: 'picture' })), null)
assert.equal(normalizeRuleInput({
  deviceId: 'dev', taskId: 'task', packages: ['com.example.chat'],
}).includeText, true)
assert.throws(() => normalizeRuleInput({ deviceId: 'dev', taskId: 'task', packages: [] }), /non-empty/)
assert.throws(() => normalizeRuleInput({ deviceId: 'dev', taskId: 'task', packages: ['com.x'], minIntervalSeconds: 4 }), /5 to 3600/)

// ---- transient inbox ----

const stateDir = mkdtempSync(join(tmpdir(), 'dsh-notifications-'))
let now = 1_000_000
const center = new AppNotificationCenter({
  stateDir,
  now: () => now,
  idGenerator: () => 'rule-test-1',
  retryDelayMs: 10,
  maxRetryDelayMs: 20,
})
try {
  assert.equal(center.ingest('dev-1', item()), true)
  assert.equal(center.ingest('dev-1', item({ title: '李四', text: '新消息' })), true)
  const listed = center.list('dev-1', {})
  assert.equal(listed.length, 1, 'updates replace the same notification id in the inbox')
  assert.equal(listed[0].title, '李四')
  assert.equal(listed[0].receivedAt, now)
  assert.deepEqual(center.list('dev-1', { packages: ['com.other.app'] }), [])
  center.ingest('dev-1', item({ id: 'notif-2', ongoing: true }))
  assert.equal(center.list('dev-1', {}).length, 1, 'ongoing notifications are filtered by default')
  assert.equal(center.list('dev-1', { includeOngoing: true }).length, 2)
  assert.equal(center.list('dev-1', { limit: 1 }).length, 1)
  now += 15 * 60 * 1000 + 1
  assert.deepEqual(center.list('dev-1', { includeOngoing: true }), [], 'inbox entries expire')
} finally {
  center.dispose()
}
const bounded = new AppNotificationCenter({ stateDir: mkdtempSync(join(tmpdir(), 'dsh-notifications-')), maxEntries: 2 })
bounded.ingest('dev-1', item({ id: 'a' }))
bounded.ingest('dev-1', item({ id: 'b' }))
bounded.ingest('dev-1', item({ id: 'c' }))
assert.deepEqual(bounded.list('dev-1', { limit: 10 }).map(entry => entry.id), ['c', 'b'])
bounded.dispose()

// ---- rule matching, delivery, rate limit, retries and persistence ----

const submissions = []
let submitError = null
const fakeSchedule = {
  async submit(taskId, candidate) {
    submissions.push({ taskId, candidate })
    if (submitError !== null) throw submitError
  },
}
const ruleDir = mkdtempSync(join(tmpdir(), 'dsh-notification-rules-'))
let clock = 2_000_000
const rulesCenter = new AppNotificationCenter({
  stateDir: ruleDir,
  now: () => clock,
  idGenerator: () => `rule-${rulesCenter.rules.length + 1}`,
  retryDelayMs: 10,
  maxRetryDelayMs: 20,
})
rulesCenter.setSchedule(fakeSchedule)
try {
  const rule = rulesCenter.createRule({
    deviceId: 'dev-1',
    taskId: 'task-1',
    packages: ['com.example.chat'],
    titleContains: '张',
    textContains: '你好',
    minIntervalSeconds: 5,
  })
  assert.equal(rule.id, 'rule-1')
  assert.equal(rulesCenter.ingest('dev-1', item({ title: '张三', text: '你好' }), {
    id: 'dev-1',
    name: '测试手机',
    model: 'KB2000',
    manufacturer: 'OnePlus',
    androidVersion: '14',
    appVersion: '0.5.0-dev',
  }), true)
  await delay(5)
  assert.equal(submissions.length, 1)
  assert.equal(submissions[0].taskId, 'task-1')
  const observation = JSON.parse(submissions[0].candidate.text)
  assert.equal(observation.source, 'android-control.notification')
  assert.equal(observation.notification.package, 'com.example.chat')
  assert.equal(observation.notification.text, '你好')
  assert.deepEqual(observation.device, {
    id: 'dev-1',
    name: '测试手机',
    model: 'KB2000',
    manufacturer: 'OnePlus',
    androidVersion: '14',
    appVersion: '0.5.0-dev',
  })

  rulesCenter.ingest('dev-1', item({ title: '张三', text: '你好' }))
  await delay(5)
  assert.equal(submissions.length, 1, 'unchanged update must not trigger again')

  rulesCenter.ingest('dev-1', item({ title: '李四', text: '无关' }))
  await delay(5)
  assert.equal(submissions.length, 1, 'non-matching content must not trigger')

  clock += 4_900
  rulesCenter.ingest('dev-1', item({ title: '张三', text: '你好，世界' }))
  await delay(5)
  assert.equal(submissions.length, 1, 'same rule is rate limited within minIntervalSeconds')
  const state = rulesCenter.runtime.get(rule.id)
  assert.ok(state.pending !== null)
  clock += 200
  await delay(150)
  assert.equal(submissions.length, 2, 'latest pending notification is delivered after the interval')
  assert.match(JSON.parse(submissions[1].candidate.text).notification.text, /世界/)

  // Source BUSY keeps one latest pending event and retries.
  const busy = Object.assign(new Error('busy'), { code: 'SOURCE_TASK_BUSY' })
  submitError = busy
  clock += 10_000
  rulesCenter.ingest('dev-1', item({ title: '张三', text: '你好 busy-1' }))
  await delay(40)
  rulesCenter.ingest('dev-1', item({ title: '张三', text: '你好 busy-2' }))
  submitError = null
  await delay(80)
  assert.ok(submissions.length >= 3)
  const last = submissions[submissions.length - 1]
  assert.match(JSON.parse(last.candidate.text).notification.text, /busy-2/)

  // Terminal source failure records the code and clears pending.
  submitError = Object.assign(new Error('inactive'), { code: 'SOURCE_TASK_INACTIVE' })
  clock += 10_000
  rulesCenter.ingest('dev-1', item({ title: '张三', text: '你好 terminal' }))
  await delay(30)
  const afterFailure = rulesCenter.listRules().find(entry => entry.id === rule.id)
  assert.equal(afterFailure.runtime.lastError, 'SOURCE_TASK_INACTIVE')
  assert.equal(afterFailure.runtime.pending, false)
  submitError = null

  const second = rulesCenter.createRule({
    deviceId: 'dev-1',
    taskId: 'task-2',
    packages: ['com.example.chat'],
    textContains: 'secret-only',
    includeText: false,
  })
  clock += 10_000
  rulesCenter.ingest('dev-1', item({ id: 'notif-3', title: '王五', text: 'secret-only body' }))
  await delay(20)
  const lastObservation = JSON.parse(submissions[submissions.length - 1].candidate.text)
  assert.equal(lastObservation.notification.text, undefined)
  assert.equal(lastObservation.notification.subText, undefined)
  assert.equal(second.includeText, false)

  const file = readFileSync(join(ruleDir, 'app-notification-rules.json'), 'utf8')
  assert.match(file, /"taskId": "task-1"/)
  assert.ok(!file.includes('secret-only body'))
  assert.ok(!file.includes('busy-2'))
  assert.equal(statSync(join(ruleDir, 'app-notification-rules.json')).mode & 0o777, 0o600)
  const reloaded = new AppNotificationCenter({ stateDir: ruleDir })
  assert.equal(reloaded.listRules().length, 2)
  reloaded.dispose()

  assert.equal(rulesCenter.deleteRule(rule.id), true)
  assert.equal(rulesCenter.deleteRule('missing'), false)
  assert.equal(rulesCenter.listRules().length, 1)
} finally {
  rulesCenter.dispose()
  rmSync(ruleDir, { recursive: true, force: true })
}

// ---- tool dispatch ----

const toolCalls = []
const appController = {
  async exclusive(task) { return task() },
  async resolve() { return { serial: 'app:dev-1', transport: 'app' } },
  appNotificationsList(serial, options) {
    toolCalls.push({ serial, options, method: 'list' })
    return { ok: true, source: 'buffer', serial, items: [] }
  },
  async appNotificationsActive(serial, options) {
    toolCalls.push({ serial, options, method: 'active' })
    return { ok: true, source: 'active', serial, items: [] }
  },
  appNotificationRules() { return [] },
  appNotificationRuleCreate(serial, input) {
    normalizeRuleInput({ ...input, deviceId: 'dev-1' })
    toolCalls.push({ serial, input, method: 'rule-create' })
    return { id: 'rule-1', ...input }
  },
  appNotificationRuleDelete() { return true },
}
let scheduleTask = { id: 'task-1', status: 'active' }
const fakeScheduleService = {
  async view({ id }) {
    assert.equal(id, 'task-1')
    return scheduleTask
  },
}
const tools = createAndroidTools({ get: () => undefined }, appController, {
  visionHint: 'test',
  getSchedule: () => fakeScheduleService,
})
assert.equal(tools.length, 19)
const readTool = tools.find(entry => entry.name === 'android_notifications')
const watchTool = tools.find(entry => entry.name === 'android_notification_watch')
assert.ok(readTool)
assert.ok(watchTool)
assert.equal(readTool.parameters.additionalProperties, false)
assert.equal(watchTool.parameters.additionalProperties, false)
assert.deepEqual(readTool.parameters.required, ['action'])
assert.deepEqual(watchTool.parameters.required, ['action'])
assert.match(readTool.description, /notifications.*scope/)
assert.match(readTool.description, /history/i)
assert.match(watchTool.description, /Schedule/)

const listed = await readTool.execute({ action: 'list', packages: ['com.example.chat'], limit: 5 }, {})
assert.equal(listed.source, 'buffer')
assert.deepEqual(toolCalls[0], {
  serial: 'app:dev-1',
  options: { packages: ['com.example.chat'], includeOngoing: false, limit: 5 },
  method: 'list',
})
await readTool.execute({ action: 'active' }, {})
assert.equal(toolCalls[1].method, 'active')
await assert.rejects(() => readTool.execute({ action: 'other' }, {}), /action/)
await assert.rejects(() => readTool.execute({ action: 'list', limit: 101 }, {}), /limit/)
await assert.rejects(() => readTool.execute({ action: 'list', packages: ['bad package'] }, {}), /package/)

await watchTool.execute({ action: 'list' }, {})
await watchTool.execute({
  action: 'create',
  taskId: 'task-1',
  packages: ['com.example.chat'],
  titleContains: '张',
  minIntervalSeconds: 10,
}, {})
const created = toolCalls.find(call => call.method === 'rule-create')
assert.deepEqual(created.input, {
  taskId: 'task-1',
  packages: ['com.example.chat'],
  titleContains: '张',
  textContains: undefined,
  includeOngoing: undefined,
  includeText: undefined,
  minIntervalSeconds: 10,
})
await assert.rejects(() => watchTool.execute({ action: 'create', taskId: 'task-1' }, {}), /packages/)
scheduleTask = { id: 'task-1', status: 'paused' }
await assert.rejects(
  () => watchTool.execute({ action: 'create', taskId: 'task-1', packages: ['com.example.chat'] }, {}),
  /active Schedule task/,
)
scheduleTask = { id: 'task-1', status: 'active' }
await watchTool.execute({ action: 'delete', ruleId: 'rule-1' }, {})
await assert.rejects(() => watchTool.execute({ action: 'delete' }, {}), /ruleId/)

const adbTools = createAndroidTools({ get: () => undefined }, {
  async exclusive(task) { return task() },
  async resolve() { return { serial: 'usb-1', transport: 'adb' } },
}, { visionHint: 'test', getSchedule: () => fakeScheduleService })
await assert.rejects(
  () => adbTools.find(entry => entry.name === 'android_notifications').execute({ action: 'list' }, {}),
  /adb mode is not supported/,
)
await assert.rejects(
  () => adbTools.find(entry => entry.name === 'android_notification_watch').execute({ action: 'list' }, {}),
  /adb mode is not supported/,
)

// Notification images are fetched only for candidates and saved as attachments.
const imageCalls = []
const savedImages = []
const imageController = {
  async exclusive(task) { return task() },
  async resolve() { return { serial: 'app:dev-1', transport: 'app' } },
  appNotificationsList() {
    return {
      ok: true,
      source: 'buffer',
      serial: 'app:dev-1',
      items: [item({ images: ['smallIcon', 'picture'] })],
    }
  },
  async appNotificationsActive() {
    return { ok: true, source: 'active', serial: 'app:dev-1', items: [item({ images: ['largeIcon'] })] }
  },
  async appNotificationImage(serial, request) {
    imageCalls.push({ serial, request })
    return {
      ...request,
      mediaType: 'image/png',
      width: 1,
      height: 1,
      bytes: 8,
      data: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    }
  },
}
const imageCtx = {
  get(name) {
    if (name === 'attachments') {
      return {
        async saveImages(entries) {
          savedImages.push(entries)
          return entries.map((_entry, index) => ({ id: `attachment-${index}` }))
        },
      }
    }
    return undefined
  },
}
const imageTools = createAndroidTools(imageCtx, imageController, { visionHint: 'test' })
const imageTool = imageTools.find(entry => entry.name === 'android_notifications')
const imageResult = await imageTool.execute({ action: 'list', imageLimit: 1 }, {})
assert.equal(imageCalls.length, 1, 'only the preferred candidate is fetched')
assert.equal(imageCalls[0].request.kind, 'picture', 'pictures are preferred over icons')
assert.equal(savedImages.length, 1)
assert.equal(savedImages[0][0].mediaType, 'image/png')
assert.equal(imageResult.images.length, 1)
assert.equal(imageResult.images[0].kind, 'picture')
assert.equal(imageResult.attachmentRefs.length, 1)
const rendered = imageTool.output.render({}, imageResult)
assert.equal(rendered[0].type, 'text')
assert.ok(!rendered[0].text.includes('attachmentRefs'))
assert.equal(rendered[1].type, 'image')
assert.deepEqual(rendered[1].attachment, { id: 'attachment-0' })
const metadataOnly = await imageTool.execute({ action: 'list', includeImages: false }, {})
assert.equal(metadataOnly.images.length, 0)
assert.equal(imageCalls.length, 1, 'includeImages=false must not fetch images')
await assert.rejects(() => imageTool.execute({ action: 'list', imageLimit: 9 }, {}), /imageLimit/)

// ---- owner-facing rule view/update adapter ----

const adminDir = mkdtempSync(join(tmpdir(), 'dsh-notification-admin-'))
const adminCenter = new AppNotificationCenter({
  stateDir: adminDir,
  idGenerator: () => 'rule-admin-1',
})
const adminDevice = {
  deviceId: 'dev-1',
  serial: 'app:dev-1',
  name: '测试手机',
  model: 'KB2000',
  manufacturer: 'OnePlus',
  androidVersion: '14',
  appVersion: '0.5.0-dev',
  online: true,
  scopes: ['notifications'],
  grantedScopes: ['notifications'],
}
const adminDevices = {
  list: () => [adminDevice],
  find: id => (id === 'dev-1' ? adminDevice : undefined),
}
const adminTask = {
  id: 'task-1',
  title: '支付记账',
  prompt: '只记录支付通知，不执行支付。',
  status: 'active',
  target: { kind: 'new_once' },
}
const adminSchedule = {
  async view({ id }) {
    return id === adminTask.id ? adminTask : { id, code: 'schedule_not_found' }
  },
  async list() { return { items: [adminTask] } },
}
const admin = createNotificationRulesAdmin({
  center: adminCenter,
  appDevices: adminDevices,
  getSchedule: () => adminSchedule,
})
try {
  adminCenter.ingest('dev-1', item({ package: 'com.example.chat', appLabel: '聊天' }))
  const createdByAdmin = await admin.createRule({
    deviceId: 'dev-1',
    taskId: 'task-1',
    name: '聊天通知记账',
    description: '把聊天通知交给记账任务',
    packages: ['com.example.chat'],
    textContains: '你好',
  })
  assert.equal(createdByAdmin.id, 'rule-admin-1')
  const view = await admin.listRules()
  assert.equal(view.rules.length, 1)
  assert.equal(view.rules[0].name, '聊天通知记账')
  assert.equal(view.rules[0].description, '把聊天通知交给记账任务')
  assert.equal(view.rules[0].packageLabels[0].label, '聊天')
  assert.equal(view.rules[0].task.title, '支付记账')
  assert.equal(view.rules[0].device.name, '测试手机')
  assert.equal(view.devices[0].hasNotificationsScope, true)
  assert.equal(view.tasks[0].id, 'task-1')
  assert.equal(view.scheduleAvailable, true)

  const disabled = admin.updateRule({ id: createdByAdmin.id, enabled: false })
  assert.equal(disabled.enabled, false)
  assert.equal((await admin.listRules()).rules[0].enabled, false)
  assert.throws(() => admin.updateRule({ id: 'missing', enabled: false }), /不存在/)
  await assert.rejects(
    () => admin.createRule({ deviceId: 'missing', taskId: 'task-1', packages: ['com.example.chat'] }),
    /未找到已配对的设备/,
  )
  await assert.rejects(
    () => admin.createRule({ deviceId: 'dev-1', taskId: 'missing', packages: ['com.example.chat'] }),
    /未找到目标 Schedule 任务/,
  )
  assert.deepEqual(admin.deleteRule({ id: createdByAdmin.id }), { deleted: true, id: createdByAdmin.id })
  assert.equal((await admin.listRules()).rules.length, 0)
} finally {
  adminCenter.dispose()
  rmSync(adminDir, { recursive: true, force: true })
}

console.log('ok - notification scope/capability, inbox, rules and tools')

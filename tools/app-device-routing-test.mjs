/**
 * Host routing tests for APP devices: selection, typed input/shell RPCs,
 * status, unsupported-operations guards and model tool dispatch. No Android
 * device or DSH process is needed; the device side of the hub is a stub.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { AppDeviceManager } from '../plugin/lib/app-devices.js'
import { AppNotificationCenter } from '../plugin/lib/app-notifications.js'
import { AndroidController } from '../plugin/lib/device.js'
import { LocationService } from '../plugin/lib/location.js'
import { createAndroidTools } from '../plugin/lib/tools.js'

const deviceId = 'A'.repeat(43)
const appSerial = `app:${deviceId}`
const calls = []
let online = true
const device = {
  deviceId,
  serial: appSerial,
  name: '测试 APP 手机',
  model: 'KB2000',
  manufacturer: 'OnePlus',
  androidVersion: '14',
  appVersion: '0.2.0',
  scopes: ['observe', 'input', 'location', 'notify', 'notifications', 'shell'],
  capabilities: ['apps.current', 'apps.launch', 'apps.list', 'apps.stop', 'ime.get', 'ime.set', 'input.key', 'input.key.repeat', 'input.swipe', 'input.tap', 'input.text', 'input.wake', 'location.get', 'notifications.read', 'notify.post', 'screen.mirror', 'screen.wake', 'shell.exec', 'ui.field'],
  online: true,
  connection: { online: true, scopes: ['observe', 'input', 'location', 'notify', 'notifications', 'shell'], capabilities: ['apps.current', 'apps.launch', 'apps.list', 'apps.stop', 'ime.get', 'ime.set', 'input.key', 'input.key.repeat', 'input.swipe', 'input.tap', 'input.text', 'input.wake', 'location.get', 'notifications.read', 'notify.post', 'screen.mirror', 'screen.wake', 'shell.exec', 'ui.field'] },
}
const pairing = { listDevices: () => [device] }
let notifyError = null
const hub = {
  describe(id) {
    return id === deviceId && online ? device.connection : { online: false, ready: false }
  },
  async request(id, method, params, options) {
    calls.push({ id, method, params, options })
    if (!online) throw Object.assign(new Error('offline'), { code: 'device-offline' })
    if (method === 'device.status') {
      return { model: 'KB2000', androidVersion: '14', shizukuShell: true, capabilities: device.capabilities }
    }
    if (method === 'input.wake') return { locked: false, awake: true }
    if (method === 'input.text') {
      return { method: 'input', characters: [...params.text].length, cleared: params.clear === true }
    }
    if (method === 'apps.list') {
      return { packages: params.all === true
        ? ['com.android.settings', 'com.example.app']
        : ['com.example.app'] }
    }
    if (method === 'apps.current') {
      return { focus: 'mCurrentFocus=Window{abc u0 com.example.app/.MainActivity}' }
    }
    if (method === 'apps.launch' || method === 'apps.stop') {
      return { result: `${method === 'apps.stop' ? 'stopped' : 'launched'} ${params.package}` }
    }
    if (method === 'screen.wake' || method === 'screen.unlock' || method === 'screen.sleep') return {}
    if (method === 'screen.stayAwake') return { requested: params.on, applied: true, on: params.on, value: params.on ? '7' : '0' }
    if (method === 'screen.brightness') return { before: '0.5', after: '0.200', applied: true }
    if (method === 'screen.headless') return { dimmed: true }
    if (method === 'screen.restore') return { restored: true, brightness: '0.5' }
    if (method === 'screen.capture') {
      return {
        binaryData: Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]),
        width: 1080,
        height: 2400,
        mediaType: 'image/png',
      }
    }
    if (method === 'ui.tree') {
      return {
        package: 'com.example.app',
        truncated: false,
        nodes: [
          {
            class: 'android.widget.Button',
            text: 'OK',
            desc: '',
            resourceId: 'com.example.app:id/ok',
            clickable: true,
            editable: false,
            scrollable: false,
            checkable: false,
            checked: false,
            focused: false,
            bounds: [0, 0, 100, 100],
          },
          {
            class: 'android.widget.EditText',
            text: '',
            desc: '搜索',
            resourceId: 'com.example.app:id/search',
            clickable: true,
            editable: true,
            scrollable: false,
            checkable: false,
            checked: false,
            focused: true,
            bounds: [0, 120, 200, 180],
          },
        ],
      }
    }
    if (method === 'ui.field') {
      return {
        ok: true,
        found: true,
        editable: true,
        masked: false,
        text: 'hello',
        hint: '',
        selectionStart: 5,
        selectionEnd: 5,
        packageName: 'com.example.app',
        className: 'EditText',
        resourceId: 'com.example.app:id/search',
        windowId: 1,
        bounds: '0,120,200,180',
        fieldKey: 'com.example.app|com.example.app:id/search|EditText|1',
      }
    }
    if (method === 'ime.get') {
      return {
        shown: true,
        editable: true,
        inputType: 0x1,
        imeOptions: 0x6,
        action: 6,
        confirmable: true,
        multiline: false,
        view: 'com.example.app/.MainActivity',
        ime: 'com.example/.IME',
        fieldId: '0xabc',
        fieldName: 'search',
      }
    }
    if (method === 'ime.set') {
      const use = params.action === 'use-adb-keyboard'
      return {
        ok: true,
        action: params.action,
        installed: true,
        changed: use,
        restored: !use,
        current: use ? 'com.android.adbkeyboard/.AdbIME' : 'com.example/.IME',
        ...(use ? { previous: 'com.example/.IME' } : { previous: 'com.android.adbkeyboard/.AdbIME' }),
      }
    }
    if (method === 'shell.exec') {
      if (params.command === 'fail') return { code: 2, output: 'boom', truncated: false, timedOut: false }
      return { code: 0, output: 'ok\n', truncated: false, timedOut: false }
    }
    if (method === 'location.get') {
      return {
        locationEnabled: true,
        last: [{
          provider: 'fused',
          latitude: 12.345678,
          longitude: 123.456789,
          accuracyMeters: 20,
          timeMs: 1_700_000_000_000,
          ageMs: 1_000,
          mock: false,
        }],
        fresh: null,
        freshAttempted: false,
        freshError: null,
      }
    }
    if (method === 'notify.post') {
      if (notifyError !== null) throw Object.assign(new Error(`notify ${notifyError}`), { code: notifyError })
      return { ok: true, id: 'dsh-agent-test-1' }
    }
    if (method === 'notifications.read') {
      return {
        items: [{
          id: 'notif-active-1',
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
        }],
      }
    }
    return {}
  },
}

const dir = mkdtempSync(join(tmpdir(), 'dsh-app-routing-'))
const controller = new AndroidController({ stateDir: dir })
let adbDevices = []
controller.adb = {
  devices: async () => adbDevices,
}
controller.appDevices = new AppDeviceManager({ pairing, hub })
await controller.ready

const jarPath = fileURLToPath(new URL('../plugin/assets/dsh-location-probe.jar', import.meta.url))
const tools = createAndroidTools({ get: () => undefined }, controller, {
  visionHint: 'test',
  location: new LocationService({ controller, jarPath }),
})
const tool = name => tools.find(item => item.name === name)

try {
  assert.equal(typeof tool('android_connect').execute, 'function')
  const select = await tool('android_connect').execute({ action: 'select', serial: appSerial }, {})
  assert.deepEqual(select, { selected: true, serial: appSerial, transport: 'app' })
  assert.equal(controller.state.appDeviceId, deviceId)
  assert.equal(JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')).appDeviceId, deviceId)
  assert.equal((await controller.resolve()).transport, 'app')
  assert.equal((await controller.resolve()).appDeviceId, deviceId)

  const groups = await controller.listDeviceGroups()
  const appGroup = groups.find(group => group.id === appSerial)
  assert.ok(appGroup, 'APP device must appear in the unified device list')
  assert.equal(appGroup.name, device.name)
  assert.equal(appGroup.active, appSerial)
  assert.equal(appGroup.transports[0].transport, 'app')
  assert.equal(appGroup.transports[0].state, 'device')
  assert.equal(appGroup.transports[0].name, device.name)
  assert.ok(groups.every(group => group.id === appSerial || group.active === null), 'adb transports must not look active while an APP device is selected')

  await controller.ensureAwake(appSerial)
  await controller.inputTap(appSerial, 10, 20)
  await controller.inputSwipe(appSerial, 1, 2, 3, 4, 300)
  await controller.inputKey(appSerial, 4, 2)
  assert.deepEqual(calls.slice(0, 4).map(call => call.method), [
    'input.wake', 'input.tap', 'input.swipe', 'input.key',
  ])
  assert.deepEqual(calls.find(call => call.method === 'input.tap').params, { x: 10, y: 20 })
  assert.deepEqual(calls.find(call => call.method === 'input.swipe').params, {
    fromX: 1, fromY: 2, toX: 3, toY: 4, durationMs: 300,
  })
  assert.ok(calls.find(call => call.method === 'input.tap').options.scopes.includes('input'))
  assert.equal(calls.filter(call => call.method === 'input.key').length, 1)
  assert.deepEqual(calls.find(call => call.method === 'input.key').params, { keycode: 4, repeat: 2 })

  const field = await controller.focusedFieldText(appSerial)
  assert.equal(field.found, true)
  assert.equal(field.text, 'hello')
  assert.equal(field.fieldKey, 'com.example.app|com.example.app:id/search|EditText|1')
  assert.deepEqual(calls.find(call => call.method === 'ui.field').options.scopes, ['observe'])

  const imeState = await controller.appImeState(appSerial)
  assert.equal(imeState.editable, true)
  assert.equal(imeState.confirmable, true)
  assert.equal(imeState.fieldId, '0xabc')
  assert.deepEqual(calls.find(call => call.method === 'ime.get').options.scopes, [])

  const imeSet = await controller.appImeSet(appSerial, 'use-adb-keyboard')
  assert.equal(imeSet.ok, true)
  assert.equal(imeSet.changed, true)
  assert.ok(calls.find(call => call.method === 'ime.set').options.scopes.includes('input'))

  // Older helpers without the repeat capability still receive one RPC per key.
  device.capabilities = device.capabilities.filter(capability => capability !== 'input.key.repeat')
  device.connection.capabilities = device.capabilities.slice()
  const keyCallsBefore = calls.filter(call => call.method === 'input.key').length
  await controller.inputKey(appSerial, 67, 3)
  const fallbackKeyCalls = calls.filter(call => call.method === 'input.key').slice(keyCallsBefore)
  assert.equal(fallbackKeyCalls.length, 3)
  assert.ok(fallbackKeyCalls.every(call => call.params.keycode === 67 && !('repeat' in call.params)))
  device.capabilities = [...device.capabilities, 'input.key.repeat']
  device.connection.capabilities = device.capabilities.slice()

  assert.equal(await controller.rawShell(appSerial, 'echo ok'), 'ok')
  await assert.rejects(() => controller.rawShell(appSerial, 'fail'), /device shell failed: boom/)
  assert.equal(calls.find(call => call.method === 'shell.exec').options.scopes[0], 'shell')

  const status = JSON.parse(await controller.status())
  assert.equal(status.connected, true)
  assert.equal(status.transport, 'app')
  assert.equal(status.serial, appSerial)
  assert.equal(status.device.shizukuShell, true)

  const inspected = await controller.inspect()
  assert.equal(inspected.appDevices.length, 1)
  assert.equal(inspected.appDevices[0].serial, appSerial)
  assert.equal(inspected.appDevices[0].online, true)

  const thirdParty = await tool('android_app').execute({ action: 'list' }, {})
  assert.deepEqual(thirdParty, { packages: ['com.example.app'], count: 1 })
  const allApps = await tool('android_app').execute({ action: 'list', all: true, query: 'settings' }, {})
  assert.deepEqual(allApps, { packages: ['com.android.settings'], count: 1 })
  assert.deepEqual(
    await tool('android_app').execute({ action: 'current' }, {}),
    { foreground: 'com.example.app/.MainActivity' },
  )
  assert.equal(
    (await tool('android_app').execute({ action: 'launch', package: 'com.example.app' }, {})).result,
    'launched com.example.app',
  )
  assert.equal(
    (await tool('android_app').execute({ action: 'stop', package: 'com.example.app' }, {})).result,
    'stopped com.example.app',
  )
  assert.ok(calls.find(call => call.method === 'apps.list').options.scopes.includes('observe'))
  assert.ok(calls.find(call => call.method === 'apps.launch').options.scopes.includes('input'))
  assert.ok(calls.find(call => call.method === 'apps.current').options.scopes.includes('observe'))
  await assert.rejects(
    () => tool('android_app').execute({ action: 'launch', package: 'bad package' }, {}),
    /invalid package name/,
  )

  assert.deepEqual(
    (await tool('android_screen').execute({ action: 'wake' }, {})).result,
    { screen: 'awake' },
  )
  assert.match(
    (await tool('android_screen').execute({ action: 'unlock' }, {})).result.note,
    /cannot be dismissed remotely/,
  )
  assert.equal(
    (await tool('android_screen').execute({ action: 'brightness', value: 20 }, {})).result.applied,
    true,
  )
  assert.deepEqual(
    (await tool('android_screen').execute({ action: 'stay-awake', value: 1 }, {})).result,
    { requested: 'on', applied: true },
  )
  assert.equal((await tool('android_screen').execute({ action: 'headless' }, {})).result.dimmed, true)
  assert.deepEqual(
    (await tool('android_screen').execute({ action: 'restore' }, {})).result,
    { restored: true, brightness: '0.5' },
  )
  assert.ok(calls.find(call => call.method === 'screen.brightness').options.scopes.includes('input'))
  assert.equal(calls.find(call => call.method === 'screen.brightness').params.value, 20)

  const captured = await controller.capture(appSerial)
  assert.equal(captured.width, 1080)
  assert.equal(captured.height, 2400)
  assert.equal(captured.mediaType, 'image/png')
  assert.ok(Buffer.isBuffer(captured.png))
  assert.ok(calls.find(call => call.method === 'screen.capture').options.scopes.includes('observe'))
  const screenshot = await tool('android_screenshot').execute({ source: 'adb' }, {})
  assert.equal(screenshot.source, 'app')
  assert.equal(screenshot.transport, 'app')
  assert.equal(screenshot.deviceWidth, 1080)
  assert.equal(screenshot.deviceHeight, 2400)
  assert.match(screenshot.savedCopy, /shots[\\/]shot-\d+\.png$/)

  const ui = await tool('android_ui').execute({}, {})
  assert.equal(ui.foreground, 'com.example.app/.MainActivity')
  assert.equal(ui.package, 'com.example.app')
  assert.equal(ui.truncated, false)
  assert.match(ui.text, /n1 Button "OK" id=com\.example\.app:id\/ok @\[0,0,100,100\] center=\(50,50\) \[clickable\]/)
  assert.match(ui.text, /n2 EditText desc="搜索" id=com\.example\.app:id\/search @\[0,120,200,180\] center=\(100,150\) \[clickable,editable,focused\]/)
  assert.ok(calls.find(call => call.method === 'ui.tree').options.scopes.includes('observe'))

  const elementTap = await tool('android_tap').execute({ element: 'n1' }, {})
  assert.deepEqual(elementTap.tapped, { x: 50, y: 50 })
  const tapCalls = calls.filter(call => call.method === 'input.tap')
  assert.deepEqual(tapCalls[tapCalls.length - 1].params, { x: 50, y: 50 })

  const wakeCount = calls.length
  const tapped = await tool('android_tap').execute({ x: 5, y: 6, device: true }, {})
  assert.equal(tapped.tapped.x, 5)
  assert.equal(tapped.tapped.y, 6)
  assert.ok(calls.slice(wakeCount).some(call => call.method === 'input.tap'))
  const shellResult = await tool('android_shell').execute({ command: 'echo ok' }, {})
  assert.equal(shellResult.output, 'ok')
  const locationResult = await tool('android_location').execute({ fresh: true, timeoutMs: 3000 }, {})
  assert.equal(locationResult.transport, 'app')
  assert.equal(locationResult.source, 'last-known')
  assert.equal(locationResult.provider, 'fused')
  assert.equal(locationResult.serial, appSerial)
  const locationCall = calls.find(call => call.method === 'location.get')
  assert.deepEqual(locationCall.params, { fresh: true, timeoutMs: 3000 })
  assert.deepEqual(locationCall.options.scopes, ['location'])
  const notifyResult = await tool('android_notify').execute({ title: ' 任务完成 ', text: ' 请查看结果 ' }, {})
  assert.deepEqual(notifyResult, {
    ok: true,
    posted: true,
    serial: appSerial,
    notificationId: 'dsh-agent-test-1',
    title: '任务完成',
    text: '请查看结果',
  })
  const notifyCall = calls.find(call => call.method === 'notify.post')
  assert.deepEqual(notifyCall.params, { title: '任务完成', text: '请查看结果' })
  assert.deepEqual(notifyCall.options.scopes, ['notify'])
  assert.equal(notifyCall.options.timeoutMs, 12_000)
  const defaultNotify = await tool('android_notify').execute({ text: '仅正文' }, {})
  assert.equal(defaultNotify.title, 'DSH 通知')
  assert.equal(defaultNotify.text, '仅正文')
  await assert.rejects(
    () => tool('android_notify').execute({ text: '   ' }, {}),
    /non-empty/,
  )

  notifyError = 'notification-permission-required'
  await assert.rejects(
    () => controller.appNotify(appSerial, { title: 'T', text: 'hello' }),
    /Notification permission is not granted/,
  )
  notifyError = 'missing-scope'
  await assert.rejects(
    () => controller.appNotify(appSerial, { title: 'T', text: 'hello' }),
    /did not accept the "notify" capability/,
  )
  notifyError = 'timeout'
  await assert.rejects(
    () => controller.appNotify(appSerial, { title: 'T', text: 'hello' }),
    /did not answer the notification request in time/,
  )
  notifyError = null

  const notificationCenter = new AppNotificationCenter({ stateDir: join(dir, 'notifications-test') })
  controller.appNotifications = notificationCenter
  const notificationItem = {
    id: 'notif-buffer-1',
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
  }
  assert.equal(notificationCenter.ingest(deviceId, notificationItem), true)
  assert.deepEqual(controller.appDeviceInfo(appSerial), {
    id: deviceId,
    serial: appSerial,
    name: device.name,
    model: device.model,
    manufacturer: device.manufacturer,
    androidVersion: device.androidVersion,
    appVersion: device.appVersion,
    online: true,
  })
  const buffered = await tool('android_notifications').execute({ action: 'list' }, {})
  assert.equal(buffered.source, 'buffer')
  assert.equal(buffered.items[0].id, 'notif-buffer-1')
  assert.equal(buffered.deviceInfo.name, device.name)
  assert.equal(buffered.deviceInfo.model, device.model)
  const activeList = await tool('android_notifications').execute({
    action: 'active', packages: ['com.example.chat'], includeOngoing: false, limit: 5,
  }, {})
  assert.equal(activeList.source, 'active')
  assert.equal(activeList.items[0].title, '张三')
  const notificationListCall = calls.find(call => call.method === 'notifications.read')
  assert.deepEqual(notificationListCall.params, {
    includeOngoing: false,
    packages: ['com.example.chat'],
  })
  assert.deepEqual(notificationListCall.options.scopes, ['notifications'])
  const rule = controller.appNotificationRuleCreate(appSerial, {
    taskId: 'task-test',
    packages: ['com.example.chat'],
  })
  assert.ok(rule.id.startsWith('rule-'))
  assert.equal(controller.appNotificationRules(appSerial).length, 1)
  assert.equal(controller.appNotificationRuleDelete(appSerial, rule.id), true)
  assert.equal(controller.appNotificationRules(appSerial).length, 0)
  controller.appNotifications = null
  notificationCenter.dispose()

  device.capabilities = device.capabilities.filter(capability => capability !== 'notify.post')
  device.connection.capabilities = device.capabilities.slice()
  await assert.rejects(
    () => tool('android_notify').execute({ text: 'hello' }, {}),
    /不支持/,
  )
  device.capabilities = [...device.capabilities, 'notify.post']
  device.connection.capabilities = device.capabilities.slice()
  device.scopes = device.scopes.filter(scope => scope !== 'notify')
  device.connection.scopes = device.scopes.slice()
  await assert.rejects(
    () => tool('android_notify').execute({ text: 'hello' }, {}),
    /尚未授予“推送通知”能力/,
  )
  device.scopes = ['observe', 'input', 'location', 'notify', 'shell']
  device.connection.scopes = device.scopes.slice()
  const typed = await tool('android_text').execute({ text: 'hello', clear: true }, {})
  assert.deepEqual(typed, { method: 'input', characters: 5, cleared: true })
  assert.equal(calls.find(call => call.method === 'input.text').options.scopes[0], 'input')
  assert.deepEqual(calls.find(call => call.method === 'input.text').params, { text: 'hello', clear: true })
  await assert.rejects(
    () => controller.shell(appSerial, 'echo should-not-run'),
    /not supported in APP connection mode/,
  )
  online = false
  await assert.rejects(() => controller.resolve(), /offline/)
  await assert.rejects(
    () => tool('android_tap').execute({ x: 1, y: 2, device: true }, {}),
    /offline/,
  )
  await assert.rejects(() => controller.selectDevice(`app:${'B'.repeat(43)}`), /未配对或已被 DSH 撤销/)
  online = true

  controller.notifyMirrorActivity(appSerial, true)
  assert.equal(calls[calls.length - 1].method, 'screen.mirror')
  assert.deepEqual(calls[calls.length - 1].params, { active: true })
  assert.deepEqual(calls[calls.length - 1].options.scopes, ['observe'])
  controller.notifyMirrorActivity(appSerial, false)
  assert.deepEqual(calls[calls.length - 1].params, { active: false })
  const mirroredCallCount = calls.length
  controller.notifyMirrorActivity('usb1', true)
  assert.equal(calls.length, mirroredCallCount, 'adb serials need no device-side mirror reminder')
  device.capabilities = device.capabilities.filter(capability => capability !== 'screen.mirror')
  device.connection.capabilities = device.capabilities.slice()
  controller.notifyMirrorActivity(appSerial, true)
  assert.equal(calls.length, mirroredCallCount, 'older helpers without screen.mirror are skipped')
  device.capabilities = [...device.capabilities, 'screen.mirror']
  device.connection.capabilities = device.capabilities.slice()

  adbDevices = [{ serial: 'usb1', state: 'device', transport: 'usb', detail: { model: 'ADB Phone' } }]
  const usbSelect = await tool('android_connect').execute({ action: 'select', serial: 'usb1' }, {})
  assert.equal(usbSelect.transport, 'usb')
  assert.equal(Object.hasOwn(controller.state, 'appDeviceId'), false)
  assert.equal((await controller.resolve()).serial, 'usb1')

  console.log('ok - APP device routing, scope checks, tool dispatch and offline guards')
} finally {
  rmSync(dir, { recursive: true, force: true })
}

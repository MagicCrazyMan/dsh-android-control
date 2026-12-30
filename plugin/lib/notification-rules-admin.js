/**
 * Owner-facing view and management of notification-triggered rules.
 *
 * Rules themselves stay in AppNotificationCenter; this adapter adds
 * human-readable device/task/package context for the settings page and
 * validates owner-created rules against the live paired-device and Schedule
 * registries. Notification content never enters these responses.
 * @module dsh-android-control/notification-rules-admin
 */

function fail(status, code, message) {
  throw Object.assign(new Error(message), { status, code })
}

function taskSummary(entry) {
  if (entry === null || entry === undefined) return null
  return {
    id: entry.id,
    title: entry.title,
    prompt: entry.prompt,
    status: entry.status,
    target: entry.target ?? null,
    lastDelivery: entry.lastDelivery ?? null,
  }
}

/**
 * @param {{
 *   center: import('./app-notifications.js').AppNotificationCenter,
 *   appDevices: import('./app-devices.js').AppDeviceManager,
 *   getSchedule: () => any,
 * }} options
 */
export function createNotificationRulesAdmin({ center, appDevices, getSchedule }) {
  const devicesView = () => appDevices.list().map(device => ({
    deviceId: device.deviceId,
    serial: device.serial,
    name: device.name,
    model: device.model,
    manufacturer: device.manufacturer,
    androidVersion: device.androidVersion,
    appVersion: device.appVersion,
    online: device.online === true,
    scopes: device.scopes ?? [],
    grantedScopes: device.grantedScopes ?? [],
    hasNotificationsScope: (device.grantedScopes ?? []).includes('notifications'),
  }))

  const scheduleTasks = async () => {
    const schedule = getSchedule()
    if (!schedule) return []
    try {
      const result = await schedule.list({ active: true, limit: 100 })
      return (result?.items ?? []).map(taskSummary).filter(Boolean)
    } catch {
      return []
    }
  }

  const describeTask = async (taskId, schedule, cache) => {
    if (cache.has(taskId)) return cache.get(taskId)
    let summary = { id: taskId, found: false, available: schedule !== null }
    if (schedule) {
      try {
        const task = await schedule.view({ id: taskId })
        if (task?.code === 'schedule_not_found') {
          summary = { id: taskId, found: false, available: true }
        } else {
          summary = { ...taskSummary(task), found: true, available: true }
        }
      } catch (error) {
        summary = { id: taskId, found: false, available: true, error: String(error?.message ?? error).slice(0, 200) }
      }
    }
    cache.set(taskId, summary)
    return summary
  }

  async function listRules() {
    const schedule = getSchedule()
    const deviceList = devicesView()
    const deviceMap = new Map(deviceList.map(device => [device.deviceId, device]))
    const taskCache = new Map()
    const rules = []
    for (const rule of center.listRules()) {
      const task = await describeTask(rule.taskId, schedule, taskCache)
      rules.push({
        ...rule,
        device: deviceMap.get(rule.deviceId) ?? null,
        task,
        packageLabels: rule.packages.map(packageName => ({
          package: packageName,
          label: center.labelFor(rule.deviceId, packageName),
        })),
      })
    }
    return {
      rules,
      devices: deviceList,
      tasks: await scheduleTasks(),
      scheduleAvailable: schedule !== null,
    }
  }

  async function createRule(body) {
    const deviceId = body?.deviceId
    const device = typeof deviceId === 'string' ? appDevices.find(deviceId) : undefined
    if (device === undefined) fail(404, 'device-not-found', '未找到已配对的设备')
    if (!(device.grantedScopes ?? []).includes('notifications')) {
      fail(400, 'missing-notifications-scope', '该设备未授予「读取通知」能力，请先在配对设置中授权')
    }
    const schedule = getSchedule()
    if (!schedule) fail(503, 'schedule-unavailable', 'Schedule 服务当前不可用，无法创建自动化任务规则')
    if (typeof body?.taskId !== 'string' || body.taskId.trim() === '') {
      fail(400, 'invalid-task', '请选择目标 Schedule 任务')
    }
    const taskId = body.taskId.trim()
    const task = await schedule.view({ id: taskId })
    if (task?.code === 'schedule_not_found') fail(404, 'task-not-found', '未找到目标 Schedule 任务')
    if (task?.status !== 'active') fail(400, 'task-inactive', '只能绑定处于启用状态的 Schedule 任务')
    return center.createRule({ ...body, deviceId: deviceId.trim(), taskId })
  }

  function updateRule(body) {
    const id = body?.id
    if (typeof id !== 'string' || id.trim() === '') fail(400, 'invalid-rule', '规则 ID 无效')
    const patch = {}
    for (const key of ['name', 'description', 'enabled']) {
      if (body[key] !== undefined) patch[key] = body[key]
    }
    if (Object.keys(patch).length === 0) fail(400, 'invalid-rule', '没有可更新的规则字段')
    const rule = center.updateRule(id.trim(), patch)
    if (rule === null) fail(404, 'rule-not-found', '规则不存在')
    return rule
  }

  function deleteRule(body) {
    const id = body?.id
    if (typeof id !== 'string' || id.trim() === '') fail(400, 'invalid-rule', '规则 ID 无效')
    if (!center.deleteRule(id.trim())) fail(404, 'rule-not-found', '规则不存在')
    return { deleted: true, id: id.trim() }
  }

  return { listRules, createRule, updateRule, deleteRule }
}

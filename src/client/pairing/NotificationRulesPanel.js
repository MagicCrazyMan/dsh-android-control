/**
 * Owner-facing notification rule management inside the Android device
 * settings section. Rules are read from the Host; notification content is
 * never returned here, only configuration, target task metadata and runtime
 * counters.
 */

import { APP_OWNER_PATHS } from '../../../plugin/lib/device-paths.js'
import { h, React } from '../ui/runtime.js'
import { requestJson } from './request.js'

const POLL_MS = 5_000

function formatTime(value) {
  if (typeof value !== 'string' || value === '') return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  try {
    return date.toLocaleString('zh-CN', {
      month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
      hour12: false,
    })
  } catch {
    return date.toISOString()
  }
}

function excerpt(text, limit = 160) {
  const value = typeof text === 'string' ? text : ''
  return value.length <= limit ? value : `${value.slice(0, limit)}…`
}

const ERROR_TEXT = {
  'schedule-unavailable': 'Schedule 服务不可用',
  SOURCE_TASK_UNAVAILABLE: '目标任务不存在',
  SOURCE_TASK_INACTIVE: '目标任务已暂停或结束',
  SOURCE_TASK_BUSY: '目标任务正在忙碌',
  SOURCE_INPUT_TOO_LARGE: '观察数据过大',
  'delivery-failed': '投递失败',
}

function errorText(value) {
  return ERROR_TEXT[value] ?? String(value ?? '未知错误')
}

function parsePackages(value) {
  return [...new Set(String(value ?? '').split(/[\s,，、]+/).map(item => item.trim()).filter(Boolean))]
}

function DeviceSelect({ value, devices, disabled, onChange }) {
  return h('select', {
    className: 'dsh-ac-input',
    value,
    disabled,
    onChange: event => onChange(event.currentTarget.value),
  }, [
    value === '' ? h('option', { key: 'empty', value: '' }, '选择设备') : null,
    ...devices.map(device => h('option', {
      key: device.deviceId,
      value: device.deviceId,
      disabled: !device.hasNotificationsScope,
    }, `${device.name} · ${device.model || '未知机型'}${device.online ? '' : ' · 离线'}${device.hasNotificationsScope ? '' : ' · 未授予「读取通知」'}`)),
  ])
}

function TaskSelect({ value, tasks, disabled, onChange }) {
  return h('select', {
    className: 'dsh-ac-input',
    value,
    disabled,
    onChange: event => onChange(event.currentTarget.value),
  }, [
    value === '' ? h('option', { key: 'empty', value: '' }, '选择启用中的任务') : null,
    ...tasks.map(task => h('option', { key: task.id, value: task.id }, `${task.title || '未命名任务'} · ${task.status ?? 'active'}`)),
  ])
}

function RuleCard({ rule, busy, onToggle, onDelete }) {
  const runtime = rule.runtime ?? {}
  const enabled = rule.enabled !== false
  const device = rule.device
  const task = rule.task
  const packages = rule.packageLabels ?? []
  const match = []
  if (rule.titleContains) match.push(`标题包含“${rule.titleContains}”`)
  if (rule.textContains) match.push(`正文包含“${rule.textContains}”`)
  match.push(rule.includeOngoing ? '包含常驻通知' : '忽略常驻通知')
  match.push(rule.includeText ? '投递通知正文' : '只投递标题和元数据')
  match.push(`同一规则最短 ${rule.minIntervalSeconds} 秒一次`)
  const taskText = task?.available === false
    ? 'Schedule 服务不可用'
    : task?.found
      ? `自动化任务「${task.title || task.id}」${task.status && task.status !== 'active' ? `（${task.status}）` : ''}`
      : `任务 ${rule.taskId} 当前不可用`
  const statusText = runtime.lastError
    ? `上次错误：${errorText(runtime.lastError)}`
    : runtime.lastDeliveryAt
      ? `上次投递：${formatTime(runtime.lastDeliveryAt)}`
      : runtime.lastMatchAt
        ? `上次匹配：${formatTime(runtime.lastMatchAt)}`
        : '尚未匹配到通知'
  return h('article', { className: `dsh-ac-card${enabled ? ' is-online' : ''}` }, [
    h('div', { key: 'head', className: 'dsh-ac-card-head' }, [
      h('div', { key: 'title' }, [
        h('div', { key: 'name', className: 'dsh-ac-card-title' }, rule.name || '未命名通知规则'),
        h('div', { key: 'meta', className: 'dsh-ac-muted' }, [
          device ? `${device.name} · ${device.model || '未知机型'}${device.online ? '' : ' · 离线'}` : `设备 ${rule.deviceId}`,
          ' · ',
          rule.id,
        ].join('')),
      ]),
      h('span', { key: 'badge', className: `dsh-ac-badge${enabled ? ' is-online' : ' is-warn'}` }, enabled ? '启用中' : '已暂停'),
    ]),
    rule.description === '' ? null : h('div', { key: 'description', className: 'dsh-ac-muted dsh-ac-small' }, rule.description),
    h('div', { key: 'match', className: 'dsh-ac-rule-summary' }, [
      h('span', { key: 'label', className: 'dsh-ac-field-label' }, '匹配条件'),
      h('div', { key: 'packages', className: 'dsh-ac-chips' }, packages.length === 0
        ? h('span', { key: 'none', className: 'dsh-ac-chip is-danger' }, '无包名')
        : packages.map(item => h('span', { key: item.package, className: 'dsh-ac-chip' },
          item.label ? `${item.label} (${item.package})` : item.package))),
      h('div', { key: 'text' }, match.join('；')),
    ]),
    h('div', { key: 'action', className: 'dsh-ac-rule-summary' }, [
      h('span', { key: 'label', className: 'dsh-ac-field-label' }, '执行动作'),
      h('div', { key: 'target' }, `→ ${taskText}`),
      task?.found && task.prompt
        ? h('details', { key: 'prompt', className: 'dsh-ac-rule-details' }, [
          h('summary', { key: 'summary' }, `查看任务提示词（${excerpt(task.prompt, 90)}）`),
          h('pre', { key: 'text', className: 'dsh-ac-rule-pre' }, task.prompt),
        ])
        : null,
    ]),
    h('div', { key: 'status', className: 'dsh-ac-muted dsh-ac-small' }, [
      statusText,
      runtime.deliveryCount > 0 ? ` · 累计投递 ${runtime.deliveryCount} 次` : '',
      runtime.pending ? ' · 有待投递通知' : '',
    ].join('')),
    h('div', { key: 'actions', className: 'dsh-ac-actions' }, [
      h('span', { key: 'hint', className: 'dsh-ac-hint' }, '修改匹配条件需由 Agent 重新创建规则'),
      h('div', { key: 'buttons', className: 'dsh-ac-button-row' }, [
        h('button', {
          key: 'toggle',
          type: 'button',
          className: 'dsh-ac-button',
          disabled: busy,
          onClick: () => onToggle(rule, !enabled),
        }, busy ? '处理中…' : enabled ? '暂停规则' : '启用规则'),
        h('button', {
          key: 'delete',
          type: 'button',
          className: 'dsh-ac-button is-danger',
          disabled: busy,
          onClick: () => onDelete(rule),
        }, '删除规则'),
      ]),
    ]),
  ])
}

function CreateRuleForm({ devices, tasks, busy, onCreate }) {
  const eligibleDevices = devices.filter(device => device.hasNotificationsScope)
  const [name, setName] = React.useState('')
  const [description, setDescription] = React.useState('')
  const [deviceId, setDeviceId] = React.useState(eligibleDevices[0]?.deviceId ?? '')
  const [taskId, setTaskId] = React.useState(tasks[0]?.id ?? '')
  const [packages, setPackages] = React.useState('')
  const [titleContains, setTitleContains] = React.useState('')
  const [textContains, setTextContains] = React.useState('')
  const [includeOngoing, setIncludeOngoing] = React.useState(false)
  const [includeText, setIncludeText] = React.useState(true)
  const [minIntervalSeconds, setMinIntervalSeconds] = React.useState(30)
  React.useEffect(() => {
    if (deviceId === '' || !eligibleDevices.some(device => device.deviceId === deviceId)) {
      setDeviceId(eligibleDevices[0]?.deviceId ?? '')
    }
  }, [devices])
  React.useEffect(() => {
    if (taskId === '' || !tasks.some(task => task.id === taskId)) {
      setTaskId(tasks[0]?.id ?? '')
    }
  }, [tasks])
  const invalid = deviceId === '' || taskId === '' || parsePackages(packages).length === 0
  return h('div', { className: 'dsh-ac-card' }, [
    h('div', { key: 'form', className: 'dsh-ac-form-grid' }, [
      h('label', { key: 'name', className: 'dsh-ac-input-wrap' }, [
        h('span', { key: 'label', className: 'dsh-ac-field-label' }, '规则名称（可选）'),
        h('input', {
          className: 'dsh-ac-input', type: 'text', value: name, maxLength: 100,
          onChange: event => setName(event.currentTarget.value),
        }),
      ]),
      h('label', { key: 'device', className: 'dsh-ac-input-wrap' }, [
        h('span', { key: 'label', className: 'dsh-ac-field-label' }, '来源设备'),
        h(DeviceSelect, { value: deviceId, devices, disabled: busy, onChange: setDeviceId }),
      ]),
      h('label', { key: 'task', className: 'dsh-ac-input-wrap' }, [
        h('span', { key: 'label', className: 'dsh-ac-field-label' }, '目标自动化任务'),
        h(TaskSelect, { value: taskId, tasks, disabled: busy, onChange: setTaskId }),
      ]),
      h('label', { key: 'interval', className: 'dsh-ac-input-wrap' }, [
        h('span', { key: 'label', className: 'dsh-ac-field-label' }, '最短触发间隔（秒）'),
        h('input', {
          className: 'dsh-ac-input', type: 'number', min: 5, max: 3600, value: minIntervalSeconds,
          onChange: event => setMinIntervalSeconds(Number(event.currentTarget.value)),
        }),
      ]),
      h('label', { key: 'description', className: 'dsh-ac-input-wrap dsh-ac-form-wide' }, [
        h('span', { key: 'label', className: 'dsh-ac-field-label' }, '说明（可选）'),
        h('input', {
          className: 'dsh-ac-input', type: 'text', value: description, maxLength: 500,
          onChange: event => setDescription(event.currentTarget.value),
        }),
      ]),
      h('label', { key: 'packages', className: 'dsh-ac-input-wrap dsh-ac-form-wide' }, [
        h('span', { key: 'label', className: 'dsh-ac-field-label' }, '应用包名（逗号或换行分隔，最多 20 个）'),
        h('input', {
          className: 'dsh-ac-input', type: 'text', value: packages,
          placeholder: '例如 com.tencent.mm, com.eg.android.AlipayGphone',
          onChange: event => setPackages(event.currentTarget.value),
        }),
      ]),
      h('label', { key: 'title', className: 'dsh-ac-input-wrap' }, [
        h('span', { key: 'label', className: 'dsh-ac-field-label' }, '标题包含（可选）'),
        h('input', {
          className: 'dsh-ac-input', type: 'text', value: titleContains, maxLength: 200,
          onChange: event => setTitleContains(event.currentTarget.value),
        }),
      ]),
      h('label', { key: 'text', className: 'dsh-ac-input-wrap' }, [
        h('span', { key: 'label', className: 'dsh-ac-field-label' }, '正文包含（可选）'),
        h('input', {
          className: 'dsh-ac-input', type: 'text', value: textContains, maxLength: 200,
          onChange: event => setTextContains(event.currentTarget.value),
        }),
      ]),
    ]),
    h('div', { key: 'checks', className: 'dsh-ac-check-row' }, [
      h('label', { key: 'ongoing' }, [
        h('input', { type: 'checkbox', checked: includeOngoing, onChange: event => setIncludeOngoing(event.currentTarget.checked) }),
        '包含常驻通知',
      ]),
      h('label', { key: 'text' }, [
        h('input', { type: 'checkbox', checked: includeText, onChange: event => setIncludeText(event.currentTarget.checked) }),
        '投递通知正文',
      ]),
    ]),
    h('div', { key: 'actions', className: 'dsh-ac-actions' }, [
      h('span', { key: 'hint', className: 'dsh-ac-hint' }, eligibleDevices.length === 0
        ? '没有已授予「读取通知」的设备，请先配对并授权。'
        : tasks.length === 0
          ? '没有启用中的 Schedule 任务，请先在自动化任务页面创建。'
          : '创建后规则会立即生效；只会响应设备连接期间的新通知。'),
      h('div', { key: 'buttons', className: 'dsh-ac-button-row' }, [
        h('button', {
          key: 'submit',
          type: 'button',
          className: 'dsh-ac-button is-primary',
          disabled: busy || invalid,
          onClick: () => onCreate({
            deviceId,
            taskId,
            name,
            description,
            packages: parsePackages(packages),
            titleContains,
            textContains,
            includeOngoing,
            includeText,
            minIntervalSeconds,
          }),
        }, busy ? '创建中…' : '创建通知规则'),
      ]),
    ]),
  ])
}

export function NotificationRulesPanel() {
  const [data, setData] = React.useState({ rules: [], devices: [], tasks: [], scheduleAvailable: false })
  const [loaded, setLoaded] = React.useState(false)
  const [error, setError] = React.useState('')
  const [notice, setNotice] = React.useState('')
  const [busy, setBusy] = React.useState('')
  const [showCreate, setShowCreate] = React.useState(false)
  const alive = React.useRef(false)
  const refreshing = React.useRef(false)

  const refresh = React.useCallback(async () => {
    if (refreshing.current || !alive.current) return
    refreshing.current = true
    try {
      const result = await requestJson(APP_OWNER_PATHS.notificationRules)
      if (!alive.current) return
      setData({
        rules: result.rules ?? [],
        devices: result.devices ?? [],
        tasks: result.tasks ?? [],
        scheduleAvailable: result.scheduleAvailable === true,
      })
      setLoaded(true)
      setError('')
    } catch (failure) {
      if (alive.current) {
        setLoaded(true)
        setError(failure.message)
      }
    } finally {
      refreshing.current = false
    }
  }, [])

  React.useEffect(() => {
    alive.current = true
    void refresh()
    const poll = window.setInterval(() => { void refresh() }, POLL_MS)
    return () => {
      alive.current = false
      window.clearInterval(poll)
    }
  }, [refresh])

  const act = async (key, work) => {
    if (busy !== '') return
    setBusy(key)
    setError('')
    try {
      await work()
      await refresh()
    } catch (failure) {
      setError(failure.message)
    } finally {
      setBusy('')
    }
  }

  const toggle = rule => act(`toggle-${rule.id}`, async () => {
    await requestJson(APP_OWNER_PATHS.updateNotificationRule, {
      method: 'POST',
      body: { id: rule.id, enabled: rule.enabled === false },
    })
    setNotice(rule.enabled === false ? `已启用「${rule.name || '未命名通知规则'}」。` : `已暂停「${rule.name || '未命名通知规则'}」。`)
  })

  const remove = rule => {
    if (!window.confirm(`删除通知规则「${rule.name || '未命名通知规则'}」？已投递到会话的内容不会撤回。`)) return
    void act(`delete-${rule.id}`, async () => {
      await requestJson(APP_OWNER_PATHS.deleteNotificationRule, {
        method: 'POST',
        body: { id: rule.id },
      })
      setNotice(`已删除「${rule.name || '未命名通知规则'}」。`)
    })
  }

  const create = input => act('create', async () => {
    const rule = await requestJson(APP_OWNER_PATHS.createNotificationRule, {
      method: 'POST',
      body: input,
    })
    setShowCreate(false)
    setNotice(`已创建「${rule.name || '未命名通知规则'}」。`)
  })

  const rules = data.rules
  return h('div', { key: 'notification-rules', className: 'dsh-ac-pair-block' }, [
    h('div', { key: 'head', className: 'dsh-ac-section-head' }, [
      h('h3', { key: 'title', className: 'dsh-ac-section-title' }, '4. 通知规则'),
      h('span', { key: 'count', className: 'dsh-ac-muted' }, rules.length === 0 ? '暂无规则' : `${rules.length} 条规则`),
    ]),
    h('p', { key: 'hint', className: 'dsh-ac-muted dsh-ac-small' }, '规则监听已连接手机的新通知；命中后把观察数据投递到目标自动化任务。规则只保存匹配条件和任务绑定，不保存通知正文。'),
    error === '' ? null : h('div', { key: 'error', className: 'dsh-ac-banner is-error', role: 'alert' }, error),
    notice === '' ? null : h('div', { key: 'notice', className: 'dsh-ac-banner is-success', role: 'status' }, notice),
    h('div', { key: 'toolbar', className: 'dsh-ac-actions' }, [
      h('span', { key: 'schedule', className: 'dsh-ac-hint' }, data.scheduleAvailable ? 'Schedule 服务可用' : 'Schedule 服务当前不可用，规则无法投递'),
      h('div', { key: 'buttons', className: 'dsh-ac-button-row' }, [
        h('button', {
          key: 'refresh', type: 'button', className: 'dsh-ac-button', disabled: busy !== '', onClick: () => { void refresh() },
        }, '刷新'),
        h('button', {
          key: 'new', type: 'button', className: 'dsh-ac-button is-primary',
          disabled: busy !== '' || !data.scheduleAvailable, onClick: () => setShowCreate(value => !value),
        }, showCreate ? '收起新建' : '新建规则'),
      ]),
    ]),
    showCreate ? h(CreateRuleForm, {
      key: 'create-form', devices: data.devices, tasks: data.tasks, busy: busy !== '', onCreate: create,
    }) : null,
    rules.length === 0
      ? h('div', { key: 'empty', className: 'dsh-ac-empty' }, loaded ? '还没有通知规则。可由 Agent 创建，或点击「新建规则」。' : '正在读取…')
      : rules.map(rule => h(RuleCard, {
        key: rule.id, rule, busy: busy !== '', onToggle: toggle, onDelete: remove,
      })),
  ])
}

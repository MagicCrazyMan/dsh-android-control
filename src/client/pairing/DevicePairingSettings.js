/**
 * Owner-facing Android device pairing and grant management.
 *
 * This is a DSH settings section, available without a connected phone. It
 * creates one-time invitations (the code is shown once), approves pending
 * devices and manages revocable, scoped grants. The Host enforces ownership;
 * this component never handles DSH credentials or puts them in a URL.
 */

import { APP_OWNER_PATHS } from '../../../plugin/lib/device-paths.js'
import { h, React } from '../ui/runtime.js'
import { ListenerStatusCard } from '../settings/ListenerStatusCard.js'

const SCOPES = [
  { id: 'observe', label: '观察', detail: '截图、应用列表与无障碍界面树；原生可用的部分不需要 Shizuku' },
  { id: 'input', label: '控制', detail: '点击、滑动、按键和文字输入；键盘输入、ADBKeyboard 与强制停止需要 Shizuku' },
  { id: 'files', label: '文件', detail: '在允许的目录内浏览、上传和下载；共享存储可原生访问，其他路径需要 Shizuku' },
  { id: 'location', label: '定位', detail: '读取手机当前位置，使用 helper App 的系统定位权限，默认不启用' },
  { id: 'clipboard', label: '剪贴板', detail: '读写手机剪贴板；当前通过 scrcpy 控制通道实现，需要授权 Shizuku，默认不启用' },
  { id: 'notify', label: '通知', detail: '允许 Agent 向手机通知栏推送通知消息；使用 helper App 的系统通知权限，默认不启用' },
  { id: 'shell', label: 'Shell', detail: '以 Shizuku 的 shell 身份执行命令，风险最高' },
]
const SHIZUKU_STATE_TEXT = {
  ready: '已授权（ADB shell 身份）',
  'not-authorized': '运行中，未授权',
  'not-running': '未运行',
  'not-installed': '未安装',
  'unsupported-identity': '版本或身份不受支持',
}
const SCOPE_LABELS = Object.fromEntries(SCOPES.map(scope => [scope.id, scope.label]))
const DEFAULT_SCOPES = ['observe']
const POLL_MS = 3_000

async function requestJson(path, options = {}) {
  let response
  try {
    response = await fetch(path, {
      method: options.method ?? 'GET',
      credentials: 'same-origin',
      headers: options.body === undefined ? {} : { 'content-type': 'application/json' },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    })
  } catch {
    throw new Error('网络请求失败，请确认 DSH 仍在运行')
  }
  let payload = null
  try {
    payload = await response.json()
  } catch {
    // Fall through to the HTTP status message.
  }
  if (!response.ok || payload?.ok === false) {
    const error = new Error(payload?.error?.message ?? `请求失败（HTTP ${response.status}）`)
    error.code = payload?.error?.code ?? null
    throw error
  }
  return payload ?? { ok: true }
}

function formatTime(ms) {
  if (!Number.isFinite(ms)) return '—'
  try {
    return new Date(ms).toLocaleString('zh-CN', {
      month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
      hour12: false,
    })
  } catch {
    return new Date(ms).toISOString()
  }
}

function remaining(ms, now) {
  if (!Number.isFinite(ms)) return ''
  const seconds = Math.max(0, Math.ceil((ms - now) / 1000))
  if (seconds === 0) return '已过期'
  const minutes = Math.floor(seconds / 60)
  return `${minutes}:${String(seconds % 60).padStart(2, '0')}`
}

function scopeText(scopes) {
  return scopes.length === 0 ? '无' : scopes.map(scope => SCOPE_LABELS[scope] ?? scope).join('、')
}

function deviceSummary(device) {
  return [device.model, device.manufacturer, device.androidVersion === '' ? '' : `Android ${device.androidVersion}`]
    .filter(Boolean)
    .join(' · ') || '设备信息未上报'
}

/** Render a checkbox list bounded to a set of allowed scopes. */
function ScopePicker({ allowed, value, onChange, disabled = false, compact = false, labelledBy }) {
  const choices = SCOPES.filter(scope => allowed.includes(scope.id))
  return h('div', { className: `dsh-ac-scopes${compact ? ' is-compact' : ''}`, role: 'group', 'aria-labelledby': labelledBy }, choices.map(scope => {
    const checked = value.includes(scope.id)
    return h('label', { key: scope.id, className: `dsh-ac-scope${checked ? ' is-checked' : ''}` }, [
      h('input', {
        key: 'input',
        type: 'checkbox',
        checked,
        disabled,
        onChange: event => {
          const next = event.currentTarget.checked
            ? SCOPES.map(item => item.id).filter(id => value.includes(id) || id === scope.id)
            : value.filter(id => id !== scope.id)
          onChange(next)
        },
      }),
      h('span', { key: 'body', className: 'dsh-ac-scope-body' }, [
        h('span', { key: 'label', className: 'dsh-ac-scope-label' }, [
          scope.label,
          scope.id === 'shell'
            ? h('span', { key: 'warning', className: 'dsh-ac-scope-warning' }, '高风险')
            : scope.id === 'observe'
              ? null
              : h('span', { key: 'warning', className: 'dsh-ac-scope-warning' }, '敏感'),
        ]),
        h('span', { key: 'detail', className: 'dsh-ac-scope-detail' }, scope.detail),
      ]),
    ])
  }))
}

function ScopeChips({ scopes }) {
  if (scopes.length === 0) return h('span', { className: 'dsh-ac-muted' }, '未授予任何能力')
  return h('span', { className: 'dsh-ac-chips' }, scopes.map(scope => h('span', {
    key: scope,
    className: `dsh-ac-chip${scope === 'shell' ? ' is-danger' : ''}`,
  }, SCOPE_LABELS[scope] ?? scope)))
}

function PendingCard({ request, now, busy, onDecide }) {
  const [selected, setSelected] = React.useState(request.allowedScopes)
  const expired = request.expiresAt <= now
  const approvalDisabled = busy || expired || selected.length === 0
  const id = `pair-${request.pendingId}`
  return h('article', { className: 'dsh-ac-card' }, [
    h('div', { key: 'head', className: 'dsh-ac-card-head' }, [
      h('div', { key: 'title' }, [
        h('div', { key: 'name', className: 'dsh-ac-card-title', id }, request.device.name),
        h('div', { key: 'meta', className: 'dsh-ac-muted' }, `${deviceSummary(request.device)} · 请求于 ${formatTime(request.createdAt)}`),
      ]),
      h('span', { key: 'badge', className: `dsh-ac-badge${expired ? ' is-danger' : ' is-warn'}` }, expired ? '已过期' : `等待批准 ${remaining(request.expiresAt, now)}`),
    ]),
    h('div', { key: 'fingerprint', className: 'dsh-ac-fingerprint' }, [
      h('span', { key: 'label', className: 'dsh-ac-field-label' }, '设备公钥指纹'),
      h('code', { key: 'value' }, request.fingerprint),
    ]),
    h('div', { key: 'scopes' }, [
      h('div', { key: 'label', className: 'dsh-ac-field-label' }, '批准这些能力（不能超过邀请范围）'),
      h(ScopePicker, {
        key: 'picker',
        allowed: request.allowedScopes,
        value: selected,
        onChange: setSelected,
        disabled: busy,
        labelledBy: id,
      }),
    ]),
    h('div', { key: 'actions', className: 'dsh-ac-actions' }, [
      h('span', { key: 'hint', className: 'dsh-ac-hint' }, `邀请范围：${scopeText(request.allowedScopes)}`),
      h('div', { key: 'buttons', className: 'dsh-ac-button-row' }, [
        h('button', {
          key: 'deny',
          type: 'button',
          className: 'dsh-ac-button',
          disabled: busy || expired,
          onClick: () => onDecide(request, false, []),
        }, '拒绝'),
        h('button', {
          key: 'approve',
          type: 'button',
          className: 'dsh-ac-button is-primary',
          disabled: approvalDisabled,
          onClick: () => onDecide(request, true, selected),
        }, '批准设备'),
      ]),
    ]),
  ])
}

function DeviceCard({ device, busy, onUpdate, onRevoke }) {
  const [name, setName] = React.useState(device.name)
  const [scopes, setScopes] = React.useState(device.scopes)
  React.useEffect(() => {
    setName(device.name)
    setScopes(device.scopes)
  }, [device.deviceId, device.name, device.scopes.join(',')])
  const online = device.connection?.online === true
  const shizukuState = online && typeof device.connection?.backendStates?.shizuku === 'string'
    ? device.connection.backendStates.shizuku : null
  const backendText = shizukuState === null
    ? ''
    : `Shizuku（可选）：${SHIZUKU_STATE_TEXT[shizukuState] ?? shizukuState}`
  const dirty = name.trim() !== device.name || scopes.join(',') !== device.scopes.join(',')
  const invalid = name.trim().length === 0 || scopes.length === 0
  return h('article', { className: `dsh-ac-card${online ? ' is-online' : ''}` }, [
    h('div', { key: 'head', className: 'dsh-ac-card-head' }, [
      h('div', { key: 'title' }, [
        h('div', { key: 'name', className: 'dsh-ac-card-title' }, device.name),
        h('div', { key: 'meta', className: 'dsh-ac-muted' }, `${deviceSummary(device)} · App ${device.appVersion || '—'}`),
      ]),
      h('span', { key: 'badge', className: `dsh-ac-badge${online ? ' is-online' : ''}` }, online ? '在线' : '离线'),
    ]),
    h('div', { key: 'fingerprint', className: 'dsh-ac-fingerprint' }, [
      h('span', { key: 'label', className: 'dsh-ac-field-label' }, '设备公钥指纹'),
      h('code', { key: 'value' }, device.fingerprint),
    ]),
    h('div', { key: 'live', className: 'dsh-ac-kv-row' }, [
      h('span', { key: 'label', className: 'dsh-ac-field-label' }, '当前连接'),
      h('span', { key: 'value' }, online
        ? `会话权限：${scopeText(device.connection.scopes)}${device.connection.appVersion ? ` · App ${device.connection.appVersion}` : ''}`
        : `最后使用：${device.lastSeenAt === null ? '尚未连接' : formatTime(device.lastSeenAt)}`),
    ]),
    backendText === '' ? null : h('div', { key: 'backends', className: 'dsh-ac-kv-row' }, [
      h('span', { key: 'label', className: 'dsh-ac-field-label' }, '当前后端'),
      h('span', { key: 'value' }, backendText),
    ]),
    h('div', { key: 'edit', className: 'dsh-ac-device-edit' }, [
      h('label', { key: 'name', className: 'dsh-ac-input-wrap' }, [
        h('span', { key: 'label', className: 'dsh-ac-field-label' }, '显示名称'),
        h('input', {
          key: 'input',
          className: 'dsh-ac-input',
          type: 'text',
          value: name,
          maxLength: 64,
          disabled: busy,
          onChange: event => setName(event.currentTarget.value),
        }),
      ]),
      h('div', { key: 'scopes' }, [
        h('div', { key: 'label', className: 'dsh-ac-field-label' }, '授权能力'),
        h(ScopePicker, {
          key: 'picker',
          compact: true,
          allowed: SCOPES.map(scope => scope.id),
          value: scopes,
          onChange: setScopes,
          disabled: busy,
        }),
      ]),
    ]),
    h('div', { key: 'actions', className: 'dsh-ac-actions' }, [
      h('span', { key: 'hint', className: 'dsh-ac-hint' }, '这里是 DSH 批准范围，手机端还需在本机「管理本机权限」中接受；修改权限或撤销会立即断开当前连接，但不需要重新配对'),
      h('div', { key: 'buttons', className: 'dsh-ac-button-row' }, [
        h('button', {
          key: 'revoke',
          type: 'button',
          className: 'dsh-ac-button is-danger',
          disabled: busy,
          onClick: () => {
            if (window.confirm(`撤销“${device.name}”的访问权？该手机需要重新配对才能再次连接。`)) onRevoke(device)
          },
        }, '撤销设备'),
        h('button', {
          key: 'save',
          type: 'button',
          className: 'dsh-ac-button is-primary',
          disabled: busy || !dirty || invalid,
          onClick: () => onUpdate(device, { name: name.trim(), scopes }),
        }, '保存更改'),
      ]),
    ]),
  ])
}

export function DevicePairingSettings() {
  const [invite, setInvite] = React.useState(null)
  const [selectedScopes, setSelectedScopes] = React.useState(DEFAULT_SCOPES)
  const [pending, setPending] = React.useState([])
  const [devices, setDevices] = React.useState([])
  const [now, setNow] = React.useState(() => Date.now())
  const [busy, setBusy] = React.useState('')
  const [error, setError] = React.useState('')
  const [notice, setNotice] = React.useState('')
  const [loaded, setLoaded] = React.useState(false)
  const alive = React.useRef(false)
  const refreshing = React.useRef(false)
  const inviteTimer = React.useRef(null)

  const refresh = React.useCallback(async () => {
    if (refreshing.current || !alive.current) return
    refreshing.current = true
    try {
      const [pendingResult, devicesResult] = await Promise.all([
        requestJson(APP_OWNER_PATHS.pending),
        requestJson(APP_OWNER_PATHS.devices),
      ])
      if (!alive.current) return
      setPending(pendingResult.requests ?? [])
      setDevices(devicesResult.devices ?? [])
      setError('')
      setLoaded(true)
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
    const tick = window.setInterval(() => { setNow(Date.now()) }, 1_000)
    return () => {
      alive.current = false
      window.clearInterval(poll)
      window.clearInterval(tick)
    }
  }, [refresh])

  React.useEffect(() => () => {
    if (inviteTimer.current !== null) window.clearTimeout(inviteTimer.current)
  }, [])

  const showNotice = (text) => {
    setNotice(text)
    if (inviteTimer.current !== null) window.clearTimeout(inviteTimer.current)
    inviteTimer.current = window.setTimeout(() => {
      if (alive.current) setNotice('')
    }, 6_000)
  }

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

  const createInvitation = () => act('invite', async () => {
    if (selectedScopes.length === 0) throw new Error('至少选择一项能力')
    const result = await requestJson(APP_OWNER_PATHS.createInvitation, {
      method: 'POST',
      body: { scopes: selectedScopes, ttlMs: 5 * 60_000 },
    })
    setInvite(result)
    setNow(Date.now())
    showNotice('邀请已创建。匹配码只显示这一次，请在有效期内到手机上使用。')
  })

  const cancelInvitation = () => act('cancel-invite', async () => {
    if (invite === null) return
    try {
      await requestJson(APP_OWNER_PATHS.cancelInvitation, {
        method: 'POST',
        body: { invitationId: invite.invitationId },
      })
    } catch (failure) {
      if (failure.code === 'invitation-claimed') {
        setInvite(null)
        showNotice('手机已经提交了这份邀请，请在下方待批准请求中处理。')
        return
      }
      throw failure
    }
    setInvite(null)
    showNotice('邀请已取消。')
  })

  const decide = (request, approve, scopes) => act(`decide-${request.pendingId}`, async () => {
    await requestJson(APP_OWNER_PATHS.decide, {
      method: 'POST',
      body: { pendingId: request.pendingId, approve, scopes: approve ? scopes : undefined },
    })
    showNotice(approve ? `已批准“${request.device.name}”。` : `已拒绝“${request.device.name}”的配对请求。`)
  })

  const updateDevice = (device, patch) => act(`update-${device.deviceId}`, async () => {
    await requestJson(APP_OWNER_PATHS.updateDevice, {
      method: 'POST',
      body: { deviceId: device.deviceId, ...patch },
    })
    showNotice('设备信息已更新。权限变化会立即断开现有会话。')
  })

  const revokeDevice = (device) => act(`revoke-${device.deviceId}`, async () => {
    await requestJson(APP_OWNER_PATHS.revokeDevice, {
      method: 'POST',
      body: { deviceId: device.deviceId },
    })
    showNotice(`已撤销“${device.name}”。当前连接已断开。`)
  })

  const inviteExpired = invite !== null && invite.expiresAt <= now
  const origin = typeof window === 'undefined' ? '' : window.location.origin

  return h('section', { className: 'dsh-android-ui dsh-ac-pairing', 'aria-label': 'Android 设备配对' }, [
    h('header', { key: 'header', className: 'dsh-ac-pair-header' }, [
      h('h2', { key: 'title', className: 'dsh-ac-pair-title' }, 'Android 设备'),
      h('p', { key: 'intro', className: 'dsh-ac-muted' }, '为安装了 helper App 的手机建立不依赖 adb 的远程通道。先在这里生成一次性邀请，手机提交后，还需要你在本页明确批准；未批准或已撤销的设备没有控制权限。'),
    ]),
    error === '' ? null : h('div', { key: 'error', className: 'dsh-ac-banner is-error', role: 'alert' }, error),
    notice === '' ? null : h('div', { key: 'notice', className: 'dsh-ac-banner is-success', role: 'status' }, notice),
    h(ListenerStatusCard, { key: 'listener-status' }),

    h('div', { key: 'invite', className: 'dsh-ac-pair-block' }, [
      h('div', { key: 'head', className: 'dsh-ac-section-head' }, [
        h('h3', { key: 'title', className: 'dsh-ac-section-title' }, '1. 生成配对邀请'),
        h('span', { key: 'hint', className: 'dsh-ac-muted' }, '5 分钟内有效 · 仅可使用一次'),
      ]),
      h('p', { key: 'privacy', className: 'dsh-ac-muted dsh-ac-small' }, '邀请能力只是上限。手机端还会显示并再次确认它愿意接受的能力；实际会话权限取双方的交集。除查看外的能力默认不勾选。'),
      h(ScopePicker, {
        key: 'scopes',
        allowed: SCOPES.map(scope => scope.id),
        value: selectedScopes,
        onChange: setSelectedScopes,
        disabled: busy !== '',
        labelledBy: 'ac-invite-scopes',
      }),
      h('div', { key: 'create-row', className: 'dsh-ac-actions' }, [
        h('span', { key: 'hint', className: 'dsh-ac-hint' }, selectedScopes.length === 0 ? '至少选择一项能力' : `将允许：${scopeText(selectedScopes)}`),
        h('button', {
          key: 'create',
          type: 'button',
          className: 'dsh-ac-button is-primary',
          disabled: busy !== '' || selectedScopes.length === 0,
          onClick: createInvitation,
        }, busy === 'invite' ? '正在创建…' : '创建配对邀请'),
      ]),
      invite === null ? null : h('div', { key: 'result', className: `dsh-ac-invite-result${inviteExpired ? ' is-expired' : ''}` }, [
        h('div', { key: 'code-row', className: 'dsh-ac-invite-code-row' }, [
          h('div', { key: 'code' }, [
            h('div', { key: 'label', className: 'dsh-ac-field-label' }, '手机端填写'),
            h('div', { key: 'value', className: 'dsh-ac-pair-code', 'aria-label': '一次性配对码' }, invite.code),
          ]),
          h('div', { key: 'expiry', className: 'dsh-ac-invite-expiry' }, inviteExpired ? '已过期' : `剩余 ${remaining(invite.expiresAt, now)}`),
        ]),
        h('dl', { key: 'details', className: 'dsh-ac-dl' }, [
          h('div', { key: 'origin' }, [h('dt', { key: 'dt' }, 'DSH 地址'), h('dd', { key: 'dd' }, [h('code', { key: 'code' }, origin)])]),
          h('div', { key: 'fingerprint' }, [h('dt', { key: 'dt' }, '主机指纹'), h('dd', { key: 'dd' }, [h('code', { key: 'code' }, invite.host?.fingerprint ?? '—')])]),
          h('div', { key: 'scopes' }, [h('dt', { key: 'dt' }, '允许的能力'), h('dd', { key: 'dd' }, scopeText(invite.allowedScopes ?? []))]),
          h('div', { key: 'expires' }, [h('dt', { key: 'dt' }, '过期时间'), h('dd', { key: 'dd' }, formatTime(invite.expiresAt))]),
        ]),
        h('p', { key: 'help', className: 'dsh-ac-muted dsh-ac-small' }, '在手机 helper App 中填写上面的 DSH 地址和配对码，核对主机指纹与能力范围后提交。若通过反向代理或桌面端打开本页，手机端需填写实际能访问的 HTTPS 地址；若使用上方“独立 HTTPS 设备监听”，请填写监听地址，并在 Helper 中填写对应的“服务器证书公钥指纹（SHA-256，SPKI）”。'),
        h('div', { key: 'actions', className: 'dsh-ac-button-row' }, [
          h('button', {
            key: 'cancel',
            type: 'button',
            className: 'dsh-ac-button',
            disabled: busy !== '' || inviteExpired,
            onClick: cancelInvitation,
          }, '取消邀请'),
        ]),
      ]),
    ]),

    h('div', { key: 'pending', className: 'dsh-ac-pair-block' }, [
      h('div', { key: 'head', className: 'dsh-ac-section-head' }, [
        h('h3', { key: 'title', className: 'dsh-ac-section-title' }, '2. 待批准的设备'),
        h('span', { key: 'count', className: 'dsh-ac-muted' }, pending.length === 0 ? '没有待处理请求' : `${pending.length} 个待处理`),
      ]),
      h('p', { key: 'hint', className: 'dsh-ac-muted dsh-ac-small' }, '请与手机屏幕上显示的公钥指纹核对后再批准。不要批准自己尚未发起或无法核对的请求。'),
      pending.length === 0
        ? h('div', { key: 'empty', className: 'dsh-ac-empty' }, loaded ? '手机提交邀请后会出现在这里。' : '正在读取…')
        : pending.map(request => h(PendingCard, {
          key: request.pendingId,
          request,
          now,
          busy: busy !== '',
          onDecide: decide,
        })),
    ]),

    h('div', { key: 'devices', className: 'dsh-ac-pair-block' }, [
      h('div', { key: 'head', className: 'dsh-ac-section-head' }, [
        h('h3', { key: 'title', className: 'dsh-ac-section-title' }, '3. 已配对的设备'),
        h('span', { key: 'count', className: 'dsh-ac-muted' }, devices.length === 0 ? '尚未配对设备' : `${devices.length} 台设备`),
      ]),
      devices.length === 0
        ? h('div', { key: 'empty', className: 'dsh-ac-empty' }, '完成配对批准后会出现在这里。撤销权限会立即关闭现有连接。')
        : devices.map(device => h(DeviceCard, {
          key: device.deviceId,
          device,
          busy: busy !== '',
          onUpdate: updateDevice,
          onRevoke: revokeDevice,
        })),
    ]),

    h('p', { key: 'limits', className: 'dsh-ac-muted dsh-ac-small dsh-ac-pair-footer' }, '配对只建立控制通道。手机必须正在运行常驻服务并接受相应能力；无障碍、定位、文件访问等按需授予，Shizuku 是可选的增强后端，未授权时仅原生可用的功能可用。本功能不会绕过锁屏、系统截屏保护或后台限制。'),
  ])
}

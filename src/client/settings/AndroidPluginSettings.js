/**
 * DSH Plugins page configuration for the `android-control` row.
 *
 * Two optional executable paths plus the dedicated HTTPS listener settings.
 * The certificate and private key are configured by absolute file path only:
 * private key contents never cross the browser or the plugin config.
 */

import { h, React } from '../ui/runtime.js'
import { ListenerStatusCard } from './ListenerStatusCard.js'
import { fetchListenerStatus } from './listenerStatus.js'

const ADB_FIELD = 'adbPath'
const FFMPEG_FIELD = 'ffmpegPath'
const LISTENER_ENABLED_FIELD = 'listenerEnabled'
const LISTENERS_FIELD = 'listeners'
const CERT_PATH_FIELD = 'tlsCertPath'
const KEY_PATH_FIELD = 'tlsKeyPath'
const MAX_LISTENERS = 16
let nextRowKey = 1

function makeRow(address = '', port = '8443') {
  return { key: `listener-row-${nextRowKey++}`, address, port: String(port ?? '') }
}

function rowsFromServer(listeners) {
  if (!Array.isArray(listeners)) return []
  return listeners.map(item => makeRow(
    typeof item?.address === 'string' ? item.address : '',
    item?.port ?? '8443',
  ))
}

function serverValues(state) {
  const value = state !== null && typeof state === 'object' && state.status === 'ready'
    && state.value !== null && typeof state.value === 'object'
    ? state.value
    : {}
  const listeners = Array.isArray(value[LISTENERS_FIELD])
    ? value[LISTENERS_FIELD].map(item => ({
      address: typeof item?.address === 'string' ? item.address : '',
      port: item?.port === undefined ? '' : String(item.port),
    }))
    : []
  return {
    adbPath: typeof value[ADB_FIELD] === 'string' ? value[ADB_FIELD] : '',
    ffmpegPath: typeof value[FFMPEG_FIELD] === 'string' ? value[FFMPEG_FIELD] : '',
    listenerEnabled: value[LISTENER_ENABLED_FIELD] === true,
    listeners,
    tlsCertPath: typeof value[CERT_PATH_FIELD] === 'string' ? value[CERT_PATH_FIELD] : '',
    tlsKeyPath: typeof value[KEY_PATH_FIELD] === 'string' ? value[KEY_PATH_FIELD] : '',
  }
}

function draftFromServer(server) {
  return {
    adbPath: server.adbPath,
    ffmpegPath: server.ffmpegPath,
    listenerEnabled: server.listenerEnabled,
    listeners: rowsFromServer(server.listeners),
    tlsCertPath: server.tlsCertPath,
    tlsKeyPath: server.tlsKeyPath,
  }
}

function serverSignature(state, server) {
  return JSON.stringify({
    revision: state?.revision ?? '',
    adbPath: server.adbPath,
    ffmpegPath: server.ffmpegPath,
    listenerEnabled: server.listenerEnabled,
    listeners: server.listeners,
    tlsCertPath: server.tlsCertPath,
    tlsKeyPath: server.tlsKeyPath,
  })
}

function isLikelyIpLiteral(address) {
  const value = address.startsWith('[') && address.endsWith(']') ? address.slice(1, -1) : address
  const ipv4 = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/.test(value)
  if (ipv4) return { ok: true, value, family: 4 }
  if (!value.includes(':') || !/^[0-9a-fA-F:]+$/.test(value) || value.split('::').length > 2) {
    return { ok: false }
  }
  try {
    const hostname = new URL(`http://[${value}]/`).hostname
    if (!hostname.startsWith('[') || !hostname.endsWith(']')) return { ok: false }
    return { ok: true, value: hostname.slice(1, -1), family: 6 }
  } catch {
    return { ok: false }
  }
}

function isUnspecifiedAddress(value, family) {
  if (family === 4) return value === '0.0.0.0'
  return value === '::'
}

function isUnsupportedIpv6(value) {
  return value.startsWith('::ffff:') || /^fe[89ab][0-9a-f]:/i.test(value)
}

function isAbsolutePath(value) {
  return value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\')
}

function validateDraft(draft) {
  const errors = []
  if (draft.listeners.length > MAX_LISTENERS) errors.push(`最多配置 ${MAX_LISTENERS} 个监听地址`)
  const seen = new Set()
  for (let index = 0; index < draft.listeners.length; index += 1) {
    const row = draft.listeners[index]
    const address = row.address.trim()
    const portText = String(row.port).trim()
    if (address === '') {
      errors.push(`第 ${index + 1} 个监听地址不能为空`)
      continue
    }
    if (address.includes('/') || address.includes('%') || /\s/.test(address)) {
      errors.push(`第 ${index + 1} 个地址必须是 IPv4 或 IPv6 字面量`)
      continue
    }
    const parsed = isLikelyIpLiteral(address)
    if (!parsed.ok) {
      errors.push(`第 ${index + 1} 个地址必须是 IPv4 或 IPv6 字面量，不能是主机名`)
      continue
    }
    if (isUnspecifiedAddress(parsed.value, parsed.family)) {
      errors.push(`第 ${index + 1} 个地址不能是 0.0.0.0 或 ::；请填写明确网卡地址`)
      continue
    }
    if (parsed.family === 6 && isUnsupportedIpv6(parsed.value)) {
      errors.push(`第 ${index + 1} 个地址不能是 IPv4 映射 IPv6 或链路本地 IPv6 地址`)
      continue
    }
    if (!/^\d+$/.test(portText)) {
      errors.push(`第 ${index + 1} 个端口必须是 1–65535 的整数`)
      continue
    }
    const port = Number(portText)
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      errors.push(`第 ${index + 1} 个端口必须是 1–65535 的整数`)
      continue
    }
    const dedupeKey = `${parsed.value}|${port}`
    if (seen.has(dedupeKey)) {
      errors.push(`存在重复的监听地址和端口：${address}:${port}`)
      continue
    }
    seen.add(dedupeKey)
  }
  if (draft.listenerEnabled) {
    if (draft.listeners.length === 0) errors.push('开启独立监听至少需要一个监听地址')
    if (draft.tlsCertPath.trim() === '') errors.push('开启独立监听需要填写 TLS 证书路径')
    else if (!isAbsolutePath(draft.tlsCertPath.trim())) errors.push('TLS 证书路径必须是绝对路径')
    if (draft.tlsKeyPath.trim() === '') errors.push('开启独立监听需要填写 TLS 私钥路径')
    else if (!isAbsolutePath(draft.tlsKeyPath.trim())) errors.push('TLS 私钥路径必须是绝对路径')
  }
  return errors
}

/**
 * Render the executable paths and dedicated listener settings backed by the
 * Plugins page form.
 * @param {{ view?: string, form?: { state?: object, mutate: Function } }} props
 */
export function AndroidPluginSettings(props) {
  const form = props.form
  const state = form?.state
  const server = serverValues(state)
  const serverKey = serverSignature(state, server)
  const [draft, setDraft] = React.useState(() => draftFromServer(server))
  const [saving, setSaving] = React.useState(false)
  const [message, setMessage] = React.useState(null)
  const [hostAddresses, setHostAddresses] = React.useState([])
  const [statusNonce, setStatusNonce] = React.useState(0)
  const syncedKey = React.useRef(serverKey)

  React.useEffect(() => {
    if (syncedKey.current === serverKey) return
    syncedKey.current = serverKey
    setDraft(draftFromServer(server))
  }, [serverKey])

  React.useEffect(() => {
    let cancelled = false
    fetchListenerStatus()
      .then((status) => {
        if (cancelled) return
        setHostAddresses(Array.isArray(status?.hostAddresses) ? status.hostAddresses : [])
      })
      .catch(() => {
        if (!cancelled) setHostAddresses([])
      })
    return () => { cancelled = true }
  }, [statusNonce])

  if (props.view === 'summary') {
    return '自定义 adb/ffmpeg 路径与独立 HTTPS 设备监听'
  }

  if (!form) {
    return h('section', {
      className: 'dsh-android-ui dsh-ac-pairing dsh-ac-plugin-config',
      'aria-label': 'Android 插件设置',
    }, [
      h('div', { key: 'block', className: 'dsh-ac-pair-block' }, [
        h('p', { key: 'status', className: 'dsh-ac-muted' }, '正在读取插件配置…'),
      ]),
    ])
  }

  const status = state?.status ?? 'loading'
  const writable = state?.writable === true
  const disabled = saving || !writable || status !== 'ready'
  const trimmedAdb = draft.adbPath.trim()
  const trimmedFfmpeg = draft.ffmpegPath.trim()
  const trimmedCert = draft.tlsCertPath.trim()
  const trimmedKey = draft.tlsKeyPath.trim()
  const draftListeners = draft.listeners.map(row => ({
    address: row.address.trim(),
    port: String(row.port).trim(),
  }))
  const listenersDirty = draftListeners.length !== server.listeners.length
    || draftListeners.some((row, index) => (
      row.address !== server.listeners[index].address || row.port !== server.listeners[index].port
    ))
  const dirty = trimmedAdb !== server.adbPath
    || trimmedFfmpeg !== server.ffmpegPath
    || draft.listenerEnabled !== server.listenerEnabled
    || listenersDirty
    || trimmedCert !== server.tlsCertPath
    || trimmedKey !== server.tlsKeyPath
  const validationErrors = validateDraft(draft)
  const canSave = !disabled && dirty && validationErrors.length === 0
  const statusText = status === 'loading'
    ? '正在读取插件配置…'
    : status === 'unavailable'
      ? '插件配置当前不可用。请确认插件已启用并重载后刷新本页。'
      : !writable ? '当前配置为只读，无法保存。' : ''

  const update = field => (event) => {
    const value = event.currentTarget.value
    setDraft(previous => ({ ...previous, [field]: value }))
    setMessage(null)
  }

  const updateListener = (key, field) => (event) => {
    const value = event.currentTarget.value
    setDraft(previous => ({
      ...previous,
      listeners: previous.listeners.map(row => (row.key === key ? { ...row, [field]: value } : row)),
    }))
    setMessage(null)
  }

  const addListener = (address = '', port = '8443') => {
    setDraft(previous => {
      if (previous.listeners.length >= MAX_LISTENERS) return previous
      const blankIndex = previous.listeners.findIndex(row => row.address.trim() === '' && address !== '')
      if (blankIndex >= 0) {
        const nextRows = previous.listeners.slice()
        nextRows[blankIndex] = { ...nextRows[blankIndex], address, port: nextRows[blankIndex].port.trim() === '' ? port : nextRows[blankIndex].port }
        return { ...previous, listeners: nextRows }
      }
      if (address !== '' && previous.listeners.some(row => row.address.trim() === address)) return previous
      return { ...previous, listeners: [...previous.listeners, makeRow(address, port)] }
    })
    setMessage(null)
  }

  const removeListener = (key) => {
    setDraft(previous => ({ ...previous, listeners: previous.listeners.filter(row => row.key !== key) }))
    setMessage(null)
  }

  const discard = () => {
    setDraft(draftFromServer(server))
    setMessage(null)
  }

  const save = async () => {
    if (!canSave) return
    const ops = []
    if (trimmedAdb !== server.adbPath) ops.push({ op: 'set', path: [ADB_FIELD], value: trimmedAdb })
    if (trimmedFfmpeg !== server.ffmpegPath) ops.push({ op: 'set', path: [FFMPEG_FIELD], value: trimmedFfmpeg })
    if (draft.listenerEnabled !== server.listenerEnabled) {
      ops.push({ op: 'set', path: [LISTENER_ENABLED_FIELD], value: draft.listenerEnabled })
    }
    if (listenersDirty) {
      ops.push({
        op: 'set',
        path: [LISTENERS_FIELD],
        value: draft.listeners.map(row => ({
          address: row.address.trim(),
          port: Number(String(row.port).trim()),
        })),
      })
    }
    if (trimmedCert !== server.tlsCertPath) ops.push({ op: 'set', path: [CERT_PATH_FIELD], value: trimmedCert })
    if (trimmedKey !== server.tlsKeyPath) ops.push({ op: 'set', path: [KEY_PATH_FIELD], value: trimmedKey })
    setSaving(true)
    setMessage(null)
    try {
      const accepted = await form.mutate(ops, state?.revision)
      if (accepted) {
        setDraft({
          adbPath: trimmedAdb,
          ffmpegPath: trimmedFfmpeg,
          listenerEnabled: draft.listenerEnabled,
          listeners: draft.listeners.map(row => ({
            ...row,
            address: row.address.trim(),
            port: String(Number(String(row.port).trim())),
          })),
          tlsCertPath: trimmedCert,
          tlsKeyPath: trimmedKey,
        })
        setStatusNonce(value => value + 1)
        setMessage({ tone: 'success', text: '已保存。留空的路径会回退到环境变量；监听配置由宿主校验并即时应用，结果见下方状态。' })
      } else {
        setMessage({ tone: 'error', text: '保存失败：配置未被接受或已被其他窗口修改，已重新读取。' })
      }
    } catch (error) {
      setMessage({ tone: 'error', text: `保存失败：${String(error?.message ?? error)}` })
    } finally {
      setSaving(false)
    }
  }

  return h('section', {
    className: 'dsh-android-ui dsh-ac-pairing dsh-ac-plugin-config',
    'aria-label': 'Android 插件设置',
  }, [
    h('header', { key: 'header', className: 'dsh-ac-pair-header' }, [
      h('h2', { key: 'title', className: 'dsh-ac-pair-title' }, 'Android 插件设置'),
      h('p', { key: 'intro', className: 'dsh-ac-muted' },
        '配置 adb/ffmpeg 路径，以及可选的独立 HTTPS 设备监听。独立监听只提供 App 配对与会话接口，不影响现有公网反向代理接入。'),
    ]),
    statusText === '' ? null : h('div', {
      key: 'status',
      className: 'dsh-ac-banner',
      role: 'status',
    }, statusText),
    message === null ? null : h('div', {
      key: 'message',
      className: `dsh-ac-banner is-${message.tone}`,
      role: message.tone === 'error' ? 'alert' : 'status',
    }, message.text),
    dirty && validationErrors.length > 0 ? h('div', {
      key: 'validation',
      className: 'dsh-ac-banner is-error',
      role: 'alert',
    }, validationErrors.map((error, index) => h('div', { key: `error-${index}` }, error))) : null,

    h('div', { key: 'executables', className: 'dsh-ac-pair-block' }, [
      h('h3', { key: 'title', className: 'dsh-ac-section-title' }, '可执行文件路径'),
      h('p', { key: 'hint', className: 'dsh-ac-muted dsh-ac-small' },
        '留空时使用运行 DSH Host 进程的环境变量 DSH_ANDROID_ADB / DSH_FFMPEG；环境变量也未设置时使用 PATH 中的 adb / ffmpeg。'),
      h('label', { key: 'adb', className: 'dsh-ac-input-wrap', style: { marginTop: '10px' } }, [
        h('span', { key: 'label', className: 'dsh-ac-field-label' }, 'adb 路径'),
        h('input', {
          key: 'input',
          className: 'dsh-ac-input',
          type: 'text',
          value: draft.adbPath,
          placeholder: '留空则使用 DSH_ANDROID_ADB 或 PATH 中的 adb',
          autoComplete: 'off',
          spellCheck: false,
          disabled,
          onChange: update(ADB_FIELD),
        }),
        h('span', { key: 'hint', className: 'dsh-ac-hint dsh-ac-field-hint' },
          '例如 /usr/bin/adb。留空时回退到环境变量 DSH_ANDROID_ADB，再回退到 PATH 中的 adb。'),
      ]),
      h('label', { key: 'ffmpeg', className: 'dsh-ac-input-wrap', style: { marginTop: '10px' } }, [
        h('span', { key: 'label', className: 'dsh-ac-field-label' }, 'ffmpeg 路径'),
        h('input', {
          key: 'input',
          className: 'dsh-ac-input',
          type: 'text',
          value: draft.ffmpegPath,
          placeholder: '留空则使用 DSH_FFMPEG 或 PATH 中的 ffmpeg',
          autoComplete: 'off',
          spellCheck: false,
          disabled,
          onChange: update(FFMPEG_FIELD),
        }),
        h('span', { key: 'hint', className: 'dsh-ac-hint dsh-ac-field-hint' },
          '例如 /usr/bin/ffmpeg。留空时回退到环境变量 DSH_FFMPEG，再回退到 PATH 中的 ffmpeg。'),
      ]),
    ]),

    h('div', { key: 'listener-settings', className: 'dsh-ac-pair-block' }, [
      h('div', { key: 'head', className: 'dsh-ac-section-head' }, [
        h('h3', { key: 'title', className: 'dsh-ac-section-title' }, '独立设备监听设置'),
        h('span', { key: 'hint', className: 'dsh-ac-muted dsh-ac-small' }, '默认关闭 · 仅 HTTPS'),
      ]),
      h('label', { key: 'toggle', style: { display: 'flex', alignItems: 'flex-start', gap: '8px', marginTop: '8px', cursor: disabled ? 'default' : 'pointer' } }, [
        h('input', {
          key: 'checkbox',
          type: 'checkbox',
          checked: draft.listenerEnabled,
          disabled,
          onChange: (event) => {
            const checked = event.currentTarget.checked
            setDraft(previous => ({ ...previous, listenerEnabled: checked }))
            setMessage(null)
          },
        }),
        h('span', { key: 'label', className: 'dsh-ac-field-label', style: { marginBottom: 0 } }, '启用独立 HTTPS 设备监听（首次安装默认关闭）'),
      ]),
      h('p', { key: 'toggle-hint', className: 'dsh-ac-muted dsh-ac-small' },
        '用于没有公网域名的 DSH / 桌面端 DSH：由插件单独监听明确的网卡地址，供 Helper App 直连。不会监听 0.0.0.0，也不会暴露 DSH 页面或所有者接口。建议只绑定局域网、Tailscale 或 VPN 地址。'),
      h('div', { key: 'listeners', style: { display: 'grid', gap: '8px', marginTop: '12px' } }, [
        h('div', { key: 'listeners-head', style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' } }, [
          h('span', { key: 'label', className: 'dsh-ac-field-label', style: { marginBottom: 0 } }, '监听地址与端口'),
          h('button', {
            key: 'add',
            type: 'button',
            className: 'dsh-ac-button',
            disabled: disabled || draft.listeners.length >= MAX_LISTENERS,
            onClick: () => addListener(),
          }, '添加监听地址'),
        ]),
        draft.listeners.length === 0
          ? h('div', { key: 'empty', className: 'dsh-ac-empty' }, '尚未配置监听地址。点击“添加监听地址”或下方本机地址。')
          : draft.listeners.map((row, index) => h('div', {
            key: row.key,
            style: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) 104px auto', gap: '8px', alignItems: 'center' },
          }, [
            h('input', {
              key: 'address',
              className: 'dsh-ac-input',
              type: 'text',
              value: row.address,
              placeholder: `监听地址 ${index + 1}（例如 192.168.1.5 或 100.64.0.10）`,
              'aria-label': `监听地址 ${index + 1}`,
              autoComplete: 'off',
              spellCheck: false,
              disabled,
              onChange: updateListener(row.key, 'address'),
            }),
            h('input', {
              key: 'port',
              className: 'dsh-ac-input',
              type: 'text',
              inputMode: 'numeric',
              value: row.port,
              placeholder: '8443',
              'aria-label': `监听端口 ${index + 1}`,
              autoComplete: 'off',
              spellCheck: false,
              disabled,
              onChange: updateListener(row.key, 'port'),
            }),
            h('button', {
              key: 'remove',
              type: 'button',
              className: 'dsh-ac-button is-danger',
              disabled,
              'aria-label': `移除监听地址 ${index + 1}`,
              onClick: () => removeListener(row.key),
            }, '移除'),
          ])),
        hostAddresses.length === 0 ? null : h('div', { key: 'suggestions', style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '6px', marginTop: '2px' } }, [
          h('span', { key: 'label', className: 'dsh-ac-hint' }, '本机可用地址：'),
          ...hostAddresses.map(item => h('button', {
            key: `${item.name}-${item.address}`,
            type: 'button',
            className: 'dsh-ac-button',
            disabled: disabled || draft.listeners.length >= MAX_LISTENERS,
            title: item.name,
            onClick: () => addListener(item.address, '8443'),
          }, `${item.address}${item.name ? ` · ${item.name}` : ''}`)),
        ]),
      ]),
      h('label', { key: 'cert', className: 'dsh-ac-input-wrap', style: { marginTop: '12px' } }, [
        h('span', { key: 'label', className: 'dsh-ac-field-label' }, 'TLS 证书路径（PEM 证书链，绝对路径）'),
        h('input', {
          key: 'input',
          className: 'dsh-ac-input',
          type: 'text',
          value: draft.tlsCertPath,
          placeholder: '例如 /home/user/.dsh/android-control/listener-cert.pem',
          autoComplete: 'off',
          spellCheck: false,
          disabled,
          onChange: update(CERT_PATH_FIELD),
        }),
      ]),
      h('label', { key: 'key', className: 'dsh-ac-input-wrap', style: { marginTop: '10px' } }, [
        h('span', { key: 'label', className: 'dsh-ac-field-label' }, 'TLS 私钥路径（PEM 私钥，绝对路径，权限 0600）'),
        h('input', {
          key: 'input',
          className: 'dsh-ac-input',
          type: 'text',
          value: draft.tlsKeyPath,
          placeholder: '例如 /home/user/.dsh/android-control/listener-key.pem',
          autoComplete: 'off',
          spellCheck: false,
          disabled,
          onChange: update(KEY_PATH_FIELD),
        }),
        h('span', { key: 'hint', className: 'dsh-ac-hint dsh-ac-field-hint' },
          '仅填写私钥文件路径，不要粘贴私钥内容。私钥不会经过浏览器、配置文件或本页面接口。'),
      ]),
      h('p', { key: 'cert-hint', className: 'dsh-ac-muted dsh-ac-small' },
        '证书必须覆盖每个监听地址的 IP SAN，且未过期；支持自签证书或自建 CA 证书。可使用 openssl req -x509 ... -addext "subjectAltName=IP:192.168.1.5,IP:100.64.0.10" 生成，并在 POSIX 上执行 chmod 600 保护私钥。保存后宿主会校验并启动监听；证书/私钥更换后点击下方“重新加载证书/重试监听”。'),
    ]),

    h('div', { key: 'actions-block', className: 'dsh-ac-pair-block' }, [
      h('div', { key: 'actions', className: 'dsh-ac-actions' }, [
        h('span', { key: 'hint', className: 'dsh-ac-hint' },
          validationErrors.length > 0 && dirty
            ? '请先修正配置错误。'
            : dirty ? '有尚未保存的更改。' : '没有未保存的更改。'),
        h('div', { key: 'buttons', className: 'dsh-ac-button-row' }, [
          h('button', {
            key: 'discard',
            type: 'button',
            className: 'dsh-ac-button',
            disabled: disabled || !dirty,
            onClick: discard,
          }, '还原'),
          h('button', {
            key: 'save',
            type: 'button',
            className: 'dsh-ac-button is-primary',
            disabled: !canSave,
            onClick: save,
          }, saving ? '正在保存…' : '保存'),
        ]),
      ]),
    ]),

    h(ListenerStatusCard, { key: `listener-status-${statusNonce}` }),
  ])
}

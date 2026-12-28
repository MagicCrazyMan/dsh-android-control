/**
 * Read-only owner card for the dedicated HTTPS device listener.
 *
 * Shows the listening endpoints, certificate validity and the two SHA-256
 * fingerprints the native Helper needs. The private key never crosses this
 * interface: it stays in the file configured by the owner.
 */

import { h, React } from '../ui/runtime.js'
import { fetchListenerStatus, formatFingerprintDisplay, listenerStateLabel, reloadListener } from './listenerStatus.js'

function formatDate(value) {
  if (typeof value !== 'string' || value === '') return '—'
  const time = Date.parse(value)
  if (!Number.isFinite(time)) return value
  try {
    return new Date(time).toLocaleString('zh-CN', {
      year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
    })
  } catch {
    return new Date(time).toISOString()
  }
}

function CopyButton({ value, label }) {
  const [state, setState] = React.useState('idle')
  const copy = async () => {
    try {
      if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) throw new Error('clipboard unavailable')
      await navigator.clipboard.writeText(value)
      setState('copied')
    } catch {
      setState('error')
    }
  }
  return h('button', {
    type: 'button',
    className: 'dsh-ac-button',
    disabled: typeof value !== 'string' || value === '',
    'aria-label': label,
    onClick: copy,
  }, state === 'copied' ? '已复制' : state === 'error' ? '复制失败' : '复制')
}

function FingerprintRow({ label, value, hint, copyLabel }) {
  return h('div', { className: 'dsh-ac-fingerprint' }, [
    h('div', { key: 'label', className: 'dsh-ac-field-label' }, label),
    value
      ? h('div', { key: 'value', style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '8px' } }, [
        h('code', { key: 'code', style: { wordBreak: 'break-all' } }, formatFingerprintDisplay(value)),
        h(CopyButton, { key: 'copy', value, label: copyLabel }),
      ])
      : h('span', { key: 'missing', className: 'dsh-ac-muted' }, '—'),
    hint ? h('div', { key: 'hint', className: 'dsh-ac-hint' }, hint) : null,
  ])
}

export function ListenerStatusCard() {
  const [status, setStatus] = React.useState(null)
  const [error, setError] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const alive = React.useRef(false)

  const apply = React.useCallback((data) => {
    if (!alive.current) return
    setStatus(data)
    setError('')
  }, [])

  const load = React.useCallback(async () => {
    try {
      apply(await fetchListenerStatus())
    } catch (failure) {
      if (alive.current) setError(failure.message)
    }
  }, [apply])

  const reload = async () => {
    if (busy) return
    setBusy(true)
    try {
      apply(await reloadListener())
    } catch (failure) {
      if (alive.current) setError(failure.message)
    } finally {
      if (alive.current) setBusy(false)
    }
  }

  React.useEffect(() => {
    alive.current = true
    void load()
    return () => { alive.current = false }
  }, [load])

  const certificate = status?.certificate ?? null
  const listeners = Array.isArray(status?.listeners) ? status.listeners : []
  const errors = Array.isArray(status?.errors) ? status.errors : []
  const days = typeof certificate?.daysRemaining === 'number' ? certificate.daysRemaining : null
  const sanText = certificate === null
    ? ''
    : [...(certificate.ips ?? []), ...(certificate.dnsNames ?? [])].join('、') || '—'

  return h('div', { className: 'dsh-ac-pair-block', 'aria-label': '独立 HTTPS 设备监听状态' }, [
    h('div', { key: 'head', className: 'dsh-ac-section-head' }, [
      h('h3', { key: 'title', className: 'dsh-ac-section-title' }, '独立 HTTPS 设备监听'),
      h('div', { key: 'buttons', className: 'dsh-ac-button-row' }, [
        h('button', {
          key: 'refresh',
          type: 'button',
          className: 'dsh-ac-button',
          disabled: busy,
          onClick: () => { setBusy(true); void load().finally(() => { if (alive.current) setBusy(false) }) },
        }, '刷新状态'),
        h('button', {
          key: 'reload',
          type: 'button',
          className: 'dsh-ac-button',
          disabled: busy || status === null || status.enabled !== true,
          onClick: reload,
        }, busy ? '正在处理…' : '重新加载证书/重试监听'),
      ]),
    ]),
    error === '' ? null : h('div', { key: 'error', className: 'dsh-ac-banner is-error', role: 'alert' }, error),
    status === null
      ? h('p', { key: 'loading', className: 'dsh-ac-muted' }, '正在读取监听状态…')
      : status.enabled !== true
        ? h('p', { key: 'disabled', className: 'dsh-ac-muted dsh-ac-small' }, '独立监听已关闭（默认）。请在插件配置页的“独立设备监听设置”中启用，并配置监听地址、证书和私钥路径。')
        : [
          errors.length === 0 ? null : h('div', { key: 'config-errors', className: 'dsh-ac-banner is-error', role: 'alert' }, [
            h('div', { key: 'title', className: 'dsh-ac-field-label' }, '监听配置错误'),
            ...errors.map((item, index) => h('div', { key: `error-${index}` }, `${item.code ? `[${item.code}] ` : ''}${item.message ?? ''}`)),
          ]),
          listeners.length === 0
            ? h('p', { key: 'none', className: 'dsh-ac-muted dsh-ac-small' }, '已启用监听，但当前没有正在运行的监听器，请检查上方的配置错误。')
            : h('div', { key: 'listeners', style: { display: 'grid', gap: '8px', marginTop: '8px' } }, listeners.map(listener => h('div', {
              key: `${listener.address}:${listener.port}`,
              className: 'dsh-ac-kv-row',
              style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '8px' },
            }, [
              h('span', { key: 'state', className: 'dsh-ac-field-label', style: { marginBottom: 0 } }, listenerStateLabel(listener.state)),
              h('code', { key: 'url', style: { wordBreak: 'break-all' } }, listener.url ?? `${listener.address}:${listener.port}`),
              h(CopyButton, { key: 'copy', value: listener.url ?? '', label: '复制监听地址' }),
              listener.retryScheduled === true ? h('span', { key: 'retry', className: 'dsh-ac-hint' }, '等待重试绑定') : null,
              typeof listener.error === 'string' && listener.error !== ''
                ? h('span', { key: 'error', className: 'dsh-ac-hint', role: 'alert' }, `错误：${listener.error}${listener.code ? ` (${listener.code})` : ''}`)
                : null,
            ]))),
          certificate === null
            ? h('p', { key: 'cert-none', className: 'dsh-ac-muted dsh-ac-small' }, '尚未加载有效的 TLS 证书。')
            : h('div', { key: 'certificate', style: { display: 'grid', gap: '10px', marginTop: '12px' } }, [
              h('div', { key: 'cert-title', className: 'dsh-ac-field-label' }, 'TLS 证书'),
              h('dl', { key: 'cert-details', className: 'dsh-ac-dl' }, [
                h('div', { key: 'subject' }, [h('dt', { key: 'dt' }, '主题'), h('dd', { key: 'dd' }, [h('code', { key: 'code' }, certificate.subject ?? '—')])]),
                h('div', { key: 'san' }, [h('dt', { key: 'dt' }, 'SAN'), h('dd', { key: 'dd' }, [h('code', { key: 'code' }, sanText)])]),
                h('div', { key: 'validity' }, [h('dt', { key: 'dt' }, '有效期'), h('dd', { key: 'dd' }, `${formatDate(certificate.validFrom)} → ${formatDate(certificate.validTo)}`) ]),
                h('div', { key: 'remaining' }, [h('dt', { key: 'dt' }, '剩余天数'), h('dd', { key: 'dd' }, days === null ? '—' : days < 0 ? '已过期' : `${days} 天`) ]),
              ]),
              days !== null && days <= 30
                ? h('div', { key: 'expiry-warning', className: 'dsh-ac-banner is-error', role: 'status' }, days < 0
                  ? '证书已过期：请更新证书文件后点击“重新加载证书/重试监听”，并在手机上核对/更新指纹。'
                  : `证书将在 ${days} 天内过期，请提前续期并重新加载。手机端固定的是证书公钥指纹，同密钥续期无需重新配对。`)
                : null,
              h(FingerprintRow, {
                key: 'cert-fingerprint',
                label: 'TLS 证书指纹（SHA-256，DER）',
                value: certificate.sha256,
                hint: '用于与 openssl x509 -noout -fingerprint -sha256 的结果人工核对。',
                copyLabel: '复制证书指纹',
              }),
              h(FingerprintRow, {
                key: 'spki-fingerprint',
                label: '服务器证书公钥指纹（SHA-256，SPKI）',
                value: certificate.spkiSha256,
                hint: '在手机 Helper APK 的“服务器证书公钥指纹（可选）”中填写此值。它只用于自签/私有证书的 TLS 固定，不会替代 DSH 主机身份指纹核对。',
                copyLabel: '复制证书公钥指纹',
              }),
            ]),
          h('p', { key: 'security-note', className: 'dsh-ac-muted dsh-ac-small' }, '该监听器只提供 App 设备配对与会话接口，不提供 DSH 页面或所有者接口；关闭 Basic Auth 的反向代理外层后，请只绑定到局域网、Tailscale 或 VPN 等可信地址，并自行保管证书私钥（POSIX 权限 0600）。请通过可信渠道把证书公钥指纹交给手机，并在手机上核对后再确认配对。'),
        ],
  ])
}

/**
 * DSH Plugins page configuration for the `android-control` row.
 *
 * Two optional executable paths: blank values fall back to the Host process
 * environment (DSH_ANDROID_ADB / DSH_FFMPEG) and then PATH.
 */

import { h, React } from '../ui/runtime.js'

const ADB_FIELD = 'adbPath'
const FFMPEG_FIELD = 'ffmpegPath'

function serverValues(state) {
  const value = state !== null && typeof state === 'object' && state.status === 'ready'
    && state.value !== null && typeof state.value === 'object'
    ? state.value
    : {}
  return {
    adbPath: typeof value[ADB_FIELD] === 'string' ? value[ADB_FIELD] : '',
    ffmpegPath: typeof value[FFMPEG_FIELD] === 'string' ? value[FFMPEG_FIELD] : '',
  }
}

/**
 * Render the two executable path inputs backed by the Plugins page form.
 * @param {{ view?: string, form?: { state?: object, mutate: Function } }} props
 */
export function AndroidPluginSettings(props) {
  const form = props.form
  const state = form?.state
  const server = serverValues(state)
  const serverKey = `${state?.revision ?? ''}|${server.adbPath}\u0000${server.ffmpegPath}`
  const [draft, setDraft] = React.useState(server)
  const [saving, setSaving] = React.useState(false)
  const [message, setMessage] = React.useState(null)
  const syncedKey = React.useRef(serverKey)

  React.useEffect(() => {
    if (syncedKey.current === serverKey) return
    syncedKey.current = serverKey
    setDraft(server)
  }, [serverKey])

  if (props.view === 'summary') {
    return '自定义 adb 与 ffmpeg 路径（留空时使用环境变量）'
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
  const dirty = trimmedAdb !== server.adbPath || trimmedFfmpeg !== server.ffmpegPath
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

  const discard = () => {
    setDraft(server)
    setMessage(null)
  }

  const save = async () => {
    if (disabled || !dirty) return
    const ops = []
    if (trimmedAdb !== server.adbPath) ops.push({ op: 'set', path: [ADB_FIELD], value: trimmedAdb })
    if (trimmedFfmpeg !== server.ffmpegPath) ops.push({ op: 'set', path: [FFMPEG_FIELD], value: trimmedFfmpeg })
    setSaving(true)
    setMessage(null)
    try {
      const accepted = await form.mutate(ops, state?.revision)
      if (accepted) {
        setDraft({ adbPath: trimmedAdb, ffmpegPath: trimmedFfmpeg })
        setMessage({ tone: 'success', text: '已保存。留空的路径会回退到环境变量。' })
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
    'aria-label': 'Android 插件路径设置',
  }, [
    h('header', { key: 'header', className: 'dsh-ac-pair-header' }, [
      h('h2', { key: 'title', className: 'dsh-ac-pair-title' }, '可执行文件路径'),
      h('p', { key: 'intro', className: 'dsh-ac-muted' },
        '自定义 adb 与 ffmpeg 的可执行文件路径。留空时使用运行 DSH Host 进程的环境变量 DSH_ANDROID_ADB / DSH_FFMPEG；环境变量也未设置时使用 PATH 中的 adb / ffmpeg。保存后立即生效。'),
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
    h('div', { key: 'form', className: 'dsh-ac-pair-block' }, [
      h('label', { key: 'adb', className: 'dsh-ac-input-wrap' }, [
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
      h('label', { key: 'ffmpeg', className: 'dsh-ac-input-wrap' }, [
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
      h('div', { key: 'actions', className: 'dsh-ac-actions' }, [
        h('span', { key: 'hint', className: 'dsh-ac-hint' },
          dirty ? '有尚未保存的更改。' : '没有未保存的更改。'),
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
            disabled: disabled || !dirty,
            onClick: save,
          }, saving ? '正在保存…' : '保存'),
        ]),
      ]),
    ]),
  ])
}

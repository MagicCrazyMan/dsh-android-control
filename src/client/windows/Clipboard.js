/** Clipboard window and its automatic phone/browser sync controller. */

import { MODE, Z_INDEX } from '../constants.js'
import { clampPosition, detailsDefaultPosition, floatingPosition, readPosition, storePosition } from '../platform/geometry.js'
import { Button, Card, IconButton } from '../ui/primitives.js'
import { React, h } from '../ui/runtime.js'
import { clipboardActionError, clipboardApiUsable } from '../clipboard/ClipboardSyncController.js'

export const CLIPBOARD_POS_KEY = 'dsh-android-control-clipboard-pos'

export const CLIPBOARD_WIDTH = 312

/** Cross-window state bridge for the clipboard window and its background controller. */
export const clipboardUi = {
  state: {
    clipboardOpen: false,
    mode: MODE.loading,
    deviceLabel: '未连接',
    serial: null,
    panelBounds: null,
    silentOn: false,
    supported: false,
    supportReason: '',
    busy: false,
    phase: 'off',
    detail: '',
    lastSyncAt: 0,
    lastDirection: '',
  },
  actions: {},
  listeners: new Set(),
  setState(patch) {
    let changed = false
    for (const key of Object.keys(patch)) {
      if (clipboardUi.state[key] !== patch[key]) {
        clipboardUi.state[key] = patch[key]
        changed = true
      }
    }
    if (changed) {
      for (const listener of clipboardUi.listeners) listener()
    }
  },
  subscribe(listener) {
    clipboardUi.listeners.add(listener)
    return () => { clipboardUi.listeners.delete(listener) }
  },
}

export function useClipboardUi() {
  const [, forceRender] = React.useState(0)
  React.useEffect(() => clipboardUi.subscribe(() => forceRender(value => value + 1)), [])
  return clipboardUi
}

export function AndroidClipboard() {
  const ui = useClipboardUi()
  const state = ui.state
  const actions = ui.actions ?? {}
  const [position, setPosition] = React.useState(() => readPosition(CLIPBOARD_POS_KEY))
  const [, setViewportTick] = React.useState(0)
  const windowRef = React.useRef(null)
  const dragRef = React.useRef(null)
  const seqRef = React.useRef(0)
  const [manualBusy, setManualBusy] = React.useState(false)
  const [notice, setNotice] = React.useState('')
  const [pendingCopy, setPendingCopy] = React.useState(null)
  const [manualCopyOpen, setManualCopyOpen] = React.useState(false)
  const [pasteOpen, setPasteOpen] = React.useState(false)
  const [pasteText, setPasteText] = React.useState('')

  React.useEffect(() => {
    const onResize = () => setViewportTick(value => value + 1)
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])

  React.useEffect(() => {
    if (state.clipboardOpen && state.mode === MODE.ready) return
    // Sensitive fallback content must never survive closing or a device change.
    seqRef.current += 1
    setManualBusy(false)
    setNotice('')
    setPendingCopy(null)
    setManualCopyOpen(false)
    setPasteOpen(false)
    setPasteText('')
  }, [state.clipboardOpen, state.mode, state.serial])

  if (!state.clipboardOpen || state.mode !== MODE.ready) return null

  const width = Math.min(CLIPBOARD_WIDTH, Math.max(240, window.innerWidth - 16))
  const effectivePosition = position ?? detailsDefaultPosition(width, 380, state.panelBounds)
  const sessionReady = typeof state.serial === 'string' && state.serial !== ''
  const apiUsable = clipboardApiUsable()

  const onHeaderPointerDown = (event) => {
    if (event.button !== undefined && event.button !== 0) return
    const target = event.target
    if (target instanceof Element && target.closest('button') !== null) return
    const rect = windowRef.current?.getBoundingClientRect()
    if (!rect) return
    dragRef.current = {
      pointerId: event.pointerId,
      offsetX: event.clientX - rect.left,
      offsetY: event.clientY - rect.top,
      moved: false,
    }
    try { event.currentTarget.setPointerCapture(event.pointerId) } catch { /* ignore */ }
    event.preventDefault()
  }
  const onHeaderPointerMove = (event) => {
    const drag = dragRef.current
    if (drag === null || drag.pointerId !== event.pointerId) return
    const height = windowRef.current?.offsetHeight ?? 380
    const next = clampPosition(event.clientX - drag.offsetX, event.clientY - drag.offsetY, width, height)
    drag.moved = true
    setPosition(next)
  }
  const onHeaderPointerUp = (event) => {
    const drag = dragRef.current
    if (drag === null || drag.pointerId !== event.pointerId) return
    dragRef.current = null
    if (drag.moved) {
      const height = windowRef.current?.offsetHeight ?? 380
      const rect = windowRef.current?.getBoundingClientRect()
      if (rect) storePosition(CLIPBOARD_POS_KEY, clampPosition(rect.left, rect.top, width, height))
    }
  }

  const finishManual = (seq, busy, patch) => {
    if (seq !== seqRef.current) return false
    setManualBusy(busy)
    setNotice(patch.notice ?? '')
    if (patch.pendingCopy !== undefined) setPendingCopy(patch.pendingCopy)
    if (patch.manualCopyOpen !== undefined) setManualCopyOpen(patch.manualCopyOpen)
    if (patch.pasteOpen !== undefined) setPasteOpen(patch.pasteOpen)
    if (patch.pasteText !== undefined) setPasteText(patch.pasteText)
    return true
  }

  const toggleSilent = async () => {
    if (state.busy || !state.supported) return
    const next = !state.silentOn
    setNotice('')
    try {
      if (typeof actions.setSilent === 'function') await actions.setSilent(next)
    } catch (error) {
      setNotice(clipboardActionError(error, next ? '无法启用静默同步' : '无法关闭静默同步'))
    }
  }

  const pullFromPhone = async () => {
    if (manualBusy || typeof actions.manualPull !== 'function') return
    const seq = ++seqRef.current
    setManualBusy(true)
    setNotice('')
    let text
    try {
      text = await actions.manualPull()
    } catch (error) {
      finishManual(seq, false, { notice: `读取失败：${clipboardActionError(error, '无法读取手机剪贴板')}` })
      return
    }
    if (seq !== seqRef.current) return
    if (typeof text !== 'string' || text === '') {
      finishManual(seq, false, { notice: '手机剪贴板为空或不是纯文本' })
      return
    }
    if (apiUsable) {
      try {
        await navigator.clipboard.writeText(text)
        finishManual(seq, false, {
          notice: '已同步：手机 → 浏览器',
          pendingCopy: null,
          manualCopyOpen: false,
        })
        return
      } catch {
        if (seq !== seqRef.current) return
        finishManual(seq, false, {
          notice: '已读取手机剪贴板，请点击“再次复制到浏览器”',
          pendingCopy: text,
          manualCopyOpen: false,
        })
        return
      }
    }
    finishManual(seq, false, {
      notice: '已读取手机剪贴板，请手动复制下方文本',
      pendingCopy: text,
      manualCopyOpen: true,
    })
  }

  const retryBrowserCopy = async () => {
    if (pendingCopy === null) return
    if (!apiUsable) {
      setManualCopyOpen(true)
      return
    }
    const seq = seqRef.current
    try {
      await navigator.clipboard.writeText(pendingCopy)
      if (seq !== seqRef.current) return
      setPendingCopy(null)
      setManualCopyOpen(false)
      setNotice('已同步：手机 → 浏览器')
    } catch {
      if (seq !== seqRef.current) return
      setManualCopyOpen(true)
      setNotice('浏览器仍未允许写入，请手动复制下方文本')
    }
  }

  const pushToPhone = async () => {
    if (manualBusy || typeof actions.manualPush !== 'function') return
    setNotice('')
    if (!apiUsable) {
      setPasteOpen(true)
      setNotice('当前页面不能直接读取剪贴板，请在下方粘贴文本后发送')
      return
    }
    const seq = ++seqRef.current
    setManualBusy(true)
    let text
    try {
      text = await navigator.clipboard.readText()
    } catch {
      finishManual(seq, false, {
        notice: '浏览器未允许读取剪贴板，请在下方粘贴文本后发送',
        pasteOpen: true,
      })
      return
    }
    if (seq !== seqRef.current) return
    if (text === '') {
      finishManual(seq, false, { notice: '浏览器剪贴板为空' })
      return
    }
    try {
      await actions.manualPush(text)
    } catch (error) {
      finishManual(seq, false, { notice: `发送失败：${clipboardActionError(error, '无法写入手机剪贴板')}` })
      return
    }
    finishManual(seq, false, { notice: '已发送到手机剪贴板', pasteOpen: false, pasteText: '' })
  }

  const sendPastedText = async () => {
    if (manualBusy || typeof actions.manualPush !== 'function') return
    if (pasteText === '') {
      setNotice('请先粘贴文本')
      return
    }
    const seq = ++seqRef.current
    setManualBusy(true)
    setNotice('')
    try {
      await actions.manualPush(pasteText)
    } catch (error) {
      finishManual(seq, false, { notice: `发送失败：${clipboardActionError(error, '无法写入手机剪贴板')}` })
      return
    }
    finishManual(seq, false, { notice: '已发送到手机剪贴板', pasteOpen: false, pasteText: '' })
  }

  const phaseTitle = state.phase === 'active'
    ? '静默同步中'
    : state.phase === 'waiting'
      ? '等待手势'
      : '自动同步已关闭'
  const lastDirection = state.lastDirection === 'phone-to-browser'
    ? '手机 → 浏览器'
    : state.lastDirection === 'browser-to-phone'
      ? '浏览器 → 手机'
      : ''
  let lastSync = ''
  if (state.lastSyncAt > 0) {
    try {
      lastSync = new Date(state.lastSyncAt).toLocaleTimeString([], { hour12: false })
    } catch {
      lastSync = ''
    }
  }

  return h(Card, {
    ref: windowRef,
    role: 'dialog',
    'aria-label': '剪贴板同步',
    style: {
      zIndex: Z_INDEX.clipboard,
      width,
      ...floatingPosition(effectivePosition, width, 380),
    },
  },
    h('div', {
      style: {
        display: 'flex',
        alignItems: 'center',
        gap: 6,
        marginBottom: 4,
        cursor: 'move',
        touchAction: 'none',
        userSelect: 'none',
      },
      onPointerDown: onHeaderPointerDown,
      onPointerMove: onHeaderPointerMove,
      onPointerUp: onHeaderPointerUp,
      onPointerCancel: () => { dragRef.current = null },
      onLostPointerCapture: () => { dragRef.current = null },
    },
      h('span', { style: { fontWeight: 600, flex: 1 } }, '剪贴板同步'),
      h(IconButton, {
        name: 'x',
        title: '关闭剪贴板同步浮窗',
        ariaLabel: '关闭剪贴板同步浮窗',
        onClick: () => { if (typeof actions.closeClipboardWindow === 'function') actions.closeClipboardWindow() },
      }),
    ),
    h('div', { className: 'dsh-android-clipboard-row' },
      h('span', null,
        '静默同步（纯文本）',
        state.supported ? null : h('span', {
          className: 'dsh-android-clipboard-note',
          style: { display: 'block' },
        }, state.supportReason || '当前浏览器不支持自动同步'),
      ),
      h(Button, {
        variant: 'link',
        active: state.silentOn,
        label: state.busy ? '…' : state.silentOn ? '开' : '关',
        title: state.silentOn ? '关闭静默同步（不影响手动同步）' : '开启静默同步（只在页面处于前台且手势有效时运行）',
        disabled: state.busy || !state.supported,
        onClick: () => { void toggleSilent() },
      }),
    ),
    h('div', { className: `dsh-android-clipboard-status${state.phase === 'active' ? ' is-active' : ''}` },
      h('div', null, phaseTitle),
      state.detail !== '' ? h('div', null, state.detail) : null,
      lastSync !== '' ? h('div', null, `最近同步：${lastDirection}${lastSync === '' ? '' : ` · ${lastSync}`}`) : null,
    ),
    h('div', { className: 'dsh-android-clipboard-note' },
      '仅在页面处于前台且手势有效时自动同步；手势失效立即暂停，暂停期间的变化不会补同步。开关打开本身不会传输已有内容。'),
    h('div', { className: 'dsh-android-clipboard-note' },
      '只支持纯文本；图片、HTML、文件等格式不会同步。内容不保存、不写入日志。'),
    state.supported ? null : h('div', { className: 'dsh-android-clipboard-note dsh-android-warn' },
      '仍可使用下方的手动复制、粘贴操作。'),
    h('div', { className: 'dsh-android-clipboard-section' },
      h('div', { className: 'dsh-android-clipboard-note', style: { marginTop: 0 } },
        sessionReady ? `手动同步 · ${state.deviceLabel}` : '手动同步 · 镜像未连接'),
      h('div', { className: 'dsh-android-clipboard-actions' },
        h(Button, {
          label: '手机 → 浏览器',
          title: '读取手机剪贴板并写入浏览器剪贴板',
          disabled: manualBusy || !sessionReady,
          onClick: () => { void pullFromPhone() },
        }),
        h(Button, {
          label: '浏览器 → 手机',
          title: '读取浏览器剪贴板并写入手机剪贴板（不自动粘贴）',
          disabled: manualBusy || !sessionReady,
          onClick: () => { void pushToPhone() },
        }),
      ),
      pendingCopy !== null && !manualCopyOpen
        ? h('div', { className: 'dsh-android-clipboard-actions' },
          h(Button, {
            label: '再次复制到浏览器',
            className: 'is-accent',
            disabled: manualBusy,
            onClick: () => { void retryBrowserCopy() },
          }),
        )
        : null,
      pendingCopy !== null && manualCopyOpen
        ? h('div', null,
          h('textarea', {
            className: 'dsh-android-input dsh-android-clipboard-textarea',
            readOnly: true,
            value: pendingCopy,
            'aria-label': '待手动复制的剪贴板文本',
            onFocus: event => event.currentTarget.select(),
            onKeyDown: event => event.stopPropagation(),
          }),
          h('div', { className: 'dsh-android-clipboard-actions' },
            h(Button, {
              label: '重试写入浏览器',
              disabled: manualBusy || !apiUsable,
              onClick: () => { void retryBrowserCopy() },
            }),
          ),
        )
        : null,
      pasteOpen
        ? h('div', null,
          h('textarea', {
            className: 'dsh-android-input dsh-android-clipboard-textarea',
            value: pasteText,
            placeholder: '按 Ctrl+V 粘贴文本，再点击发送',
            'aria-label': '要发送到手机的剪贴板文本',
            onChange: event => setPasteText(event.target.value),
            onKeyDown: event => event.stopPropagation(),
          }),
          h('div', { className: 'dsh-android-clipboard-actions' },
            h(Button, {
              label: manualBusy ? '发送中…' : '发送到手机',
              className: 'is-accent',
              disabled: manualBusy || pasteText === '',
              onClick: () => { void sendPastedText() },
            }),
          ),
        )
        : null,
      notice !== '' ? h('div', { className: 'dsh-android-clipboard-note', role: 'status' }, notice) : null,
    ),
  )
}

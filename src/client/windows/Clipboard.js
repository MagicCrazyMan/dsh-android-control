/** Clipboard window and its automatic phone/browser sync controller. */

import { MODE, Z_INDEX } from '../constants.js'
import { clampPosition, detailsDefaultPosition, floatingPosition, readPosition, storePosition } from '../platform/geometry.js'
import { Button, Card, IconButton } from '../ui/primitives.js'
import { Gated, useCapabilities } from '../ui/Capability.js'
import { React, h } from '../ui/runtime.js'
import { emptyClipboardManualState } from '../clipboard/ClipboardManualController.js'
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
    ...emptyClipboardManualState(),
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
  const capabilities = useCapabilities()
  const state = ui.state
  const actions = ui.actions ?? {}
  const [position, setPosition] = React.useState(() => readPosition(CLIPBOARD_POS_KEY))
  const [, setViewportTick] = React.useState(0)
  const windowRef = React.useRef(null)
  const dragRef = React.useRef(null)

  React.useEffect(() => {
    const onResize = () => setViewportTick(value => value + 1)
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])

  React.useEffect(() => {
    if (state.clipboardOpen && state.mode === MODE.ready) return
    // Sensitive fallback content must never survive closing or a device change.
    const resetManual = clipboardUi.actions?.resetManual
    if (typeof resetManual === 'function') resetManual()
  }, [state.clipboardOpen, state.mode, state.serial])

  if (!state.clipboardOpen || state.mode !== MODE.ready) return null

  const readGate = capabilities.gate('clipboard.read')
  const writeGate = capabilities.gate('clipboard.write')
  const syncGate = !readGate.available ? readGate : writeGate

  const width = Math.min(CLIPBOARD_WIDTH, Math.max(240, window.innerWidth - 16))
  const effectivePosition = position ?? detailsDefaultPosition(width, 380, state.panelBounds)
  const sessionReady = typeof state.serial === 'string' && state.serial !== ''
  const apiUsable = clipboardApiUsable()
  const manualBusy = state.manualBusy
  const notice = state.manualNotice
  const pendingCopy = state.pendingCopy
  const manualCopyOpen = state.manualCopyOpen
  const pasteOpen = state.pasteOpen
  const pasteText = state.pasteText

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

  const toggleSilent = async () => {
    if (state.busy || !state.supported || !syncGate.available) return
    const next = !state.silentOn
    if (typeof actions.clearManualNotice === 'function') actions.clearManualNotice()
    try {
      if (typeof actions.setSilent === 'function') await actions.setSilent(next)
    } catch (error) {
      if (typeof actions.setManualNotice === 'function') {
        actions.setManualNotice(clipboardActionError(error, next ? '无法启用静默同步' : '无法关闭静默同步'))
      }
    }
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
      h(Gated, { gate: syncGate }, h(Button, {
        variant: 'link',
        active: state.silentOn,
        label: state.busy ? '…' : state.silentOn ? '开' : '关',
        title: state.silentOn ? '关闭静默同步（不影响手动同步）' : '开启静默同步（只在页面处于前台且手势有效时运行）',
        disabled: state.busy || !state.supported || !syncGate.available,
        onClick: () => { void toggleSilent() },
      })),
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
        h(Gated, { gate: readGate }, h(Button, {
          label: '手机 → 浏览器',
          title: '读取手机剪贴板并写入浏览器剪贴板',
          disabled: manualBusy || !sessionReady || !readGate.available,
          onClick: () => { if (typeof actions.pullFromPhone === 'function') void actions.pullFromPhone() },
        })),
        h(Gated, { gate: writeGate }, h(Button, {
          label: '浏览器 → 手机',
          title: '读取浏览器剪贴板并写入手机剪贴板（不自动粘贴）',
          disabled: manualBusy || !sessionReady || !writeGate.available,
          onClick: () => { if (typeof actions.pushToPhone === 'function') void actions.pushToPhone() },
        })),
      ),
      pendingCopy !== null && !manualCopyOpen
        ? h('div', { className: 'dsh-android-clipboard-actions' },
          h(Button, {
            label: '再次复制到浏览器',
            className: 'is-accent',
            disabled: manualBusy,
            onClick: () => { if (typeof actions.retryBrowserCopy === 'function') void actions.retryBrowserCopy() },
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
              onClick: () => { if (typeof actions.retryBrowserCopy === 'function') void actions.retryBrowserCopy() },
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
            onChange: event => {
              if (typeof actions.setPasteText === 'function') actions.setPasteText(event.target.value)
            },
            onKeyDown: event => event.stopPropagation(),
          }),
          h('div', { className: 'dsh-android-clipboard-actions' },
            h(Gated, { gate: writeGate }, h(Button, {
              label: manualBusy ? '发送中…' : '发送到手机',
              className: 'is-accent',
              disabled: manualBusy || pasteText === '' || !writeGate.available,
              onClick: () => { if (typeof actions.sendPastedText === 'function') void actions.sendPastedText() },
            })),
          ),
        )
        : null,
      notice !== '' ? h('div', { className: 'dsh-android-clipboard-note', role: 'status' }, notice) : null,
    ),
  )
}

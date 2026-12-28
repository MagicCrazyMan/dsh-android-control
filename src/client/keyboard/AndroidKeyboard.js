/** Virtual keyboard and hardware-key capture overlay. */

import { MODE, Z_INDEX } from '../constants.js'
import { KEYBOARD_LAYOUTS, KEYBOARD_POS_KEY, readStoredKeyboardLayout, storeKeyboardLayout } from './layouts.js'
import { clampPosition, floatingPosition, readPosition, storePosition } from '../platform/geometry.js'
import { panelChannel } from '../platform/http.js'
import { InputBarView } from '../ui/InputBar.js'
import { Gated, useCapabilities } from '../ui/Capability.js'
import { Button, Card, IconButton, UiIcon } from '../ui/primitives.js'
import { React, h } from '../ui/runtime.js'

/** Cross-window state bridge: input state stays in AndroidMirror. */
export const keyboardUi = {
  state: {
    keyboardOpen: false,
    inputOpen: false,
    inputValue: '',
    inputLoading: false,
    inputReady: false,
    inputError: '',
    imeState: null,
    mode: MODE.loading,
    status: '',
  },
  actions: {},
  listeners: new Set(),
  setState(patch) {
    let changed = false
    for (const key of Object.keys(patch)) {
      if (keyboardUi.state[key] !== patch[key]) {
        keyboardUi.state[key] = patch[key]
        changed = true
      }
    }
    if (changed) {
      for (const listener of keyboardUi.listeners) listener()
    }
  },
  subscribe(listener) {
    keyboardUi.listeners.add(listener)
    return () => { keyboardUi.listeners.delete(listener) }
  },
}

export function useKeyboardUi() {
  const [, forceRender] = React.useState(0)
  React.useEffect(() => keyboardUi.subscribe(() => forceRender(value => value + 1)), [])
  return keyboardUi
}

/**
 * Physical keyboard mapping for capture mode. `event.code` is layout
 * independent and maps to Android keycodes (US ANSI positions).
 */
export const CAPTURE_KEY_MAP = (() => {
  const map = {
    Backquote: 68, Minus: 69, Equal: 70, BracketLeft: 71, BracketRight: 72,
    Backslash: 73, Semicolon: 74, Quote: 75, Comma: 55, Period: 56, Slash: 76,
    Space: 62, Escape: 111, Tab: 61, Backspace: 67, Enter: 66, Insert: 124,
    Delete: 112, Home: 122, End: 123, PageUp: 92, PageDown: 93,
    ArrowUp: 19, ArrowDown: 20, ArrowLeft: 21, ArrowRight: 22,
    PrintScreen: 120, ScrollLock: 116, Pause: 121, ContextMenu: 82,
    NumpadEnter: 66,
  }
  'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('').forEach((letter, index) => {
    map[`Key${letter}`] = 29 + index
  })
  '123456789'.split('').forEach((digit, index) => {
    map[`Digit${digit}`] = 8 + index
  })
  map.Digit0 = 7
  for (let number = 1; number <= 12; number += 1) map[`F${number}`] = 130 + number
  return map
})()

/** Numpad digits map to [NumLock-on keycode, NumLock-off keycode]. */
export const CAPTURE_NUMPAD_DIGITS = {
  Numpad0: [7, 124],
  Numpad1: [8, 123],
  Numpad2: [9, 20],
  Numpad3: [10, 93],
  Numpad4: [11, 21],
  Numpad5: [12, null],
  Numpad6: [13, 22],
  Numpad7: [14, 122],
  Numpad8: [15, 19],
  Numpad9: [16, 92],
  NumpadDecimal: [56, 112],
}

export const CAPTURE_NUMPAD_OPS = {
  NumpadDivide: { keycode: 76 },
  NumpadMultiply: { keycode: 15, shift: true },
  NumpadSubtract: { keycode: 69 },
  NumpadAdd: { keycode: 70, shift: true },
  NumpadComma: { keycode: 55 },
  NumpadEnter: { keycode: 66 },
}

/** Layout keycode -> physical event codes, used to highlight virtual keys. */
export const CAPTURE_HIGHLIGHT_CODES = {
  ...CAPTURE_KEY_MAP,
  Numpad0: 144, Numpad1: 145, Numpad2: 146, Numpad3: 147, Numpad4: 148,
  Numpad5: 149, Numpad6: 150, Numpad7: 151, Numpad8: 152, Numpad9: 153,
  NumpadDivide: 154, NumpadMultiply: 155, NumpadSubtract: 156,
  NumpadAdd: 157, NumpadDecimal: 158, NumpadComma: 159,
  NumpadEnter: 66,
}

export const CAPTURE_CODES_BY_KEYCODE = (() => {
  const map = new Map()
  for (const [code, keycode] of Object.entries(CAPTURE_HIGHLIGHT_CODES)) {
    const list = map.get(keycode) ?? []
    list.push(code)
    map.set(keycode, list)
  }
  return map
})()

export const CAPTURE_MODIFIER_CODES = new Set([
  'ShiftLeft', 'ShiftRight', 'ControlLeft', 'ControlRight',
  'AltLeft', 'AltRight', 'MetaLeft', 'MetaRight', 'CapsLock', 'NumLock',
])

export const CAPTURE_MODIFIER_CODES_BY_KIND = {
  shift: ['ShiftLeft', 'ShiftRight'],
  ctrl: ['ControlLeft', 'ControlRight'],
  alt: ['AltLeft', 'AltRight'],
  meta: ['MetaLeft', 'MetaRight'],
}

export function captureKeyFor(code, numLock) {
  const digit = CAPTURE_NUMPAD_DIGITS[code]
  if (digit !== undefined) {
    const keycode = digit[numLock ? 0 : 1]
    return keycode === null ? null : { keycode }
  }
  if (CAPTURE_NUMPAD_OPS[code] !== undefined) return CAPTURE_NUMPAD_OPS[code]
  const keycode = CAPTURE_KEY_MAP[code]
  return keycode === undefined ? null : { keycode }
}

export function unlockKeyboardQuietly() {
  const keyboard = typeof navigator !== 'undefined' ? navigator.keyboard : undefined
  if (keyboard === undefined || typeof keyboard.unlock !== 'function') return
  try {
    const result = keyboard.unlock()
    if (result && typeof result.catch === 'function') result.catch(() => {})
  } catch {
    // Keyboard lock is best-effort; the capture surface keeps working.
  }
}

export function AndroidKeyboard() {
  const ui = useKeyboardUi()
  const capabilities = useCapabilities()
  const keyGate = capabilities.gate('input.key')
  const navGate = capabilities.gate(['input.global', 'input.key'])
  const readGate = capabilities.gate('ui.field')
  const writeGate = capabilities.gate(['ui.field.setText', 'input.text'])
  const inputGate = !readGate.available ? readGate : writeGate
  const state = ui.state
  const actions = ui.actions
  const [layoutId, setLayoutId] = React.useState(readStoredKeyboardLayout)
  const layout = KEYBOARD_LAYOUTS[layoutId] ?? KEYBOARD_LAYOUTS['104']
  const [position, setPosition] = React.useState(() => readPosition(KEYBOARD_POS_KEY))
  const [mods, setMods] = React.useState({ shift: false, caps: false, ctrl: false, alt: false, meta: false })
  const [captureActive, setCaptureActive] = React.useState(false)
  const [capturePressed, setCapturePressed] = React.useState(() => new Set())
  const [captureTransport, setCaptureTransport] = React.useState('http')
  const [captureError, setCaptureError] = React.useState('')
  const [captureLock, setCaptureLock] = React.useState({ mode: 'off', message: '' })
  const [, setViewportTick] = React.useState(0)
  const windowRef = React.useRef(null)
  const dragRef = React.useRef(null)
  const captureActiveRef = React.useRef(false)
  const captureWasInputOpenRef = React.useRef(false)
  const captureQueueRef = React.useRef(Promise.resolve())
  const keyboardLockGenerationRef = React.useRef(0)
  const exitCaptureRef = React.useRef(null)
  const enqueueCaptureRef = React.useRef(null)
  const actionsRef = React.useRef(actions)
  actionsRef.current = actions

  React.useEffect(() => {
    const onResize = () => setViewportTick(value => value + 1)
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])

  React.useEffect(() => {
    if (!state.keyboardOpen) {
      setMods({ shift: false, caps: false, ctrl: false, alt: false, meta: false })
      dragRef.current = null
      if (captureActiveRef.current) {
        captureActiveRef.current = false
        setCaptureActive(false)
        setCapturePressed(new Set())
        setCaptureTransport('http')
        setCaptureError('')
        keyboardLockGenerationRef.current += 1
        setCaptureLock({ mode: 'off', message: '' })
        captureWasInputOpenRef.current = false
      }
    }
  }, [state.keyboardOpen])

  React.useEffect(() => {
    if (!state.keyboardOpen) return undefined
    panelChannel.retain()
    return () => panelChannel.release()
  }, [state.keyboardOpen])

  React.useEffect(() => {
    if (!captureActive || !state.keyboardOpen) return undefined
    const root = windowRef.current
    if (!root || typeof root.focus !== 'function') return undefined
    const schedule = typeof requestAnimationFrame === 'function'
      ? requestAnimationFrame
      : callback => setTimeout(callback, 0)
    const cancel = typeof cancelAnimationFrame === 'function'
      ? cancelAnimationFrame
      : clearTimeout
    const handle = schedule(() => {
      if (captureActiveRef.current) {
        try { root.focus({ preventScroll: true }) } catch { root.focus() }
      }
    })
    return () => cancel(handle)
  }, [captureActive, state.keyboardOpen])

  React.useEffect(() => {
    if (!captureActive || !state.keyboardOpen) return undefined
    setCaptureTransport(panelChannel.isOpen() ? 'websocket' : 'http')
    const unsubscribeState = panelChannel.subscribe(() => {
      const open = panelChannel.isOpen()
      setCaptureTransport(open ? 'websocket' : 'http')
      if (open) setCaptureError('')
    })
    const unsubscribeError = panelChannel.subscribeError((message) => {
      setCaptureError(message)
    })
    return () => {
      unsubscribeState()
      unsubscribeError()
    }
  }, [captureActive, state.keyboardOpen])

  React.useEffect(() => {
    if (!captureActive || !state.keyboardOpen) return undefined
    return () => {
      keyboardLockGenerationRef.current += 1
      unlockKeyboardQuietly()
    }
  }, [captureActive, state.keyboardOpen])

  React.useEffect(() => {
    if (!captureActive || !state.keyboardOpen) return undefined
    const root = windowRef.current
    const addPressed = (code) => {
      setCapturePressed((previous) => {
        if (previous.has(code)) return previous
        const next = new Set(previous)
        next.add(code)
        return next
      })
    }
    const removePressed = (code) => {
      setCapturePressed((previous) => {
        if (!previous.has(code)) return previous
        const next = new Set(previous)
        next.delete(code)
        return next
      })
    }
    const stopEvent = (event) => {
      event.preventDefault()
      if (typeof event.stopImmediatePropagation === 'function') event.stopImmediatePropagation()
      event.stopPropagation()
    }
    const onKeyDown = (event) => {
      stopEvent(event)
      const code = event.code
      if (typeof code !== 'string' || code === '') return
      addPressed(code)
      if (CAPTURE_MODIFIER_CODES.has(code)) return
      const getModifier = typeof event.getModifierState === 'function'
        ? name => event.getModifierState(name) === true
        : () => false
      const numLock = getModifier('NumLock')
      const resolved = captureKeyFor(code, numLock)
      if (resolved === null) return
      const caps = getModifier('CapsLock')
      const commandModifier = event.ctrlKey === true || event.altKey === true || event.metaKey === true
      let shift = event.shiftKey === true
      // CapsLock affects ordinary letter input, but must not turn Ctrl+C
      // into Ctrl+Shift+C when the user only means the terminal interrupt.
      if (!commandModifier && /^Key[A-Z]$/.test(code)) {
        shift = (event.shiftKey === true) !== caps
      }
      if (resolved.shift === true) shift = true
      const modifiers = []
      if (shift) modifiers.push('shift')
      if (event.ctrlKey === true) modifiers.push('ctrl')
      if (event.altKey === true) modifiers.push('alt')
      if (event.metaKey === true) modifiers.push('meta')
      if (typeof enqueueCaptureRef.current === 'function') {
        enqueueCaptureRef.current(resolved.keycode, modifiers)
      }
    }
    const onKeyUp = (event) => {
      stopEvent(event)
      const code = event.code
      if (typeof code !== 'string' || code === '') return
      removePressed(code)
    }
    const onPointerDown = (event) => {
      const target = event.target
      if (root && target && typeof root.contains === 'function' && root.contains(target)) return
      if (typeof exitCaptureRef.current === 'function') exitCaptureRef.current(true)
    }
    const onWindowBlur = () => {
      if (typeof exitCaptureRef.current === 'function') exitCaptureRef.current(true)
    }
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden' && typeof exitCaptureRef.current === 'function') {
        exitCaptureRef.current(true)
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('keyup', onKeyUp, true)
    window.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('blur', onWindowBlur)
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => {
      window.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('keyup', onKeyUp, true)
      window.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('blur', onWindowBlur)
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }, [captureActive, state.keyboardOpen])

  if (!state.keyboardOpen) return null

  const width = Math.min(layout.windowWidth, Math.max(280, window.innerWidth - 16))
  const defaultPosition = {
    x: Math.max(8, Math.round((window.innerWidth - width) / 2)),
    y: Math.max(8, window.innerHeight - 470),
  }
  const effectivePosition = position ?? defaultPosition
  const setLayout = (nextId) => {
    setLayoutId(nextId)
    storeKeyboardLayout(nextId)
  }

  const activeModifiers = () => {
    const list = []
    if (mods.shift) list.push('shift')
    if (mods.ctrl) list.push('ctrl')
    if (mods.alt) list.push('alt')
    if (mods.meta) list.push('meta')
    return list
  }
  const clearOneShotModifiers = () => {
    setMods(previous => ({ ...previous, shift: false, ctrl: false, alt: false, meta: false }))
  }
  const enqueueCaptureHttp = (keycode, modifiers = [], repeat = 1) => {
    const currentActions = actionsRef.current
    if (!currentActions || typeof currentActions.sendKey !== 'function') return
    captureQueueRef.current = captureQueueRef.current
      .catch(() => {})
      .then(() => currentActions.sendKey(keycode, modifiers, repeat, { silent: true }))
      .catch(() => {})
  }
  const sendCaptureKey = (keycode, modifiers = [], repeat = 1) => {
    if (captureActiveRef.current && panelChannel.trySend('key', { keycode, modifiers, repeat })) return
    enqueueCaptureHttp(keycode, modifiers, repeat)
  }
  enqueueCaptureRef.current = sendCaptureKey
  const disableCapture = (restoreInput = true) => {
    if (!captureActiveRef.current) return
    captureActiveRef.current = false
    setCaptureActive(false)
    setCapturePressed(new Set())
    setCaptureTransport('http')
    setCaptureError('')
    keyboardLockGenerationRef.current += 1
    setCaptureLock({ mode: 'off', message: '' })
    unlockKeyboardQuietly()
    const shouldRestore = restoreInput && captureWasInputOpenRef.current && state.keyboardOpen
    captureWasInputOpenRef.current = false
    if (shouldRestore && typeof actions.openInputBar === 'function') actions.openInputBar(true)
  }
  exitCaptureRef.current = disableCapture
  const enableCapture = () => {
    if (captureActiveRef.current) return
    captureWasInputOpenRef.current = state.inputOpen === true
    if (state.inputOpen && typeof actions.closeInputBar === 'function') actions.closeInputBar()
    captureActiveRef.current = true
    setCaptureActive(true)
    setCapturePressed(new Set())
    setCaptureTransport(panelChannel.isOpen() ? 'websocket' : 'http')
    setCaptureError('')
    setMods({ shift: false, caps: false, ctrl: false, alt: false, meta: false })
    keyboardLockGenerationRef.current += 1
    const lockGeneration = keyboardLockGenerationRef.current
    const keyboard = typeof navigator !== 'undefined' ? navigator.keyboard : undefined
    if (keyboard === undefined || typeof keyboard.lock !== 'function') {
      setCaptureLock({
        mode: 'unsupported',
        message: '当前浏览器不支持键盘锁定（navigator.keyboard.lock 不可用），仅基础捕获生效',
      })
    } else {
      setCaptureLock({ mode: 'pending', message: '正在请求键盘锁定（完整捕获）…' })
      let lockPromise = null
      try {
        lockPromise = keyboard.lock()
      } catch (error) {
        setCaptureLock({
          mode: 'failed',
          message: `键盘锁定失败：${error?.message ?? error}（仅基础捕获生效）`,
        })
      }
      if (lockPromise && typeof lockPromise.then === 'function') {
        lockPromise.then(() => {
          if (lockGeneration !== keyboardLockGenerationRef.current || !captureActiveRef.current) {
            unlockKeyboardQuietly()
            return
          }
          setCaptureLock({ mode: 'locked', message: '完整捕获已启用（Keyboard Lock）' })
        }).catch((error) => {
          if (lockGeneration !== keyboardLockGenerationRef.current) return
          setCaptureLock({
            mode: 'failed',
            message: `键盘锁定不可用：${error?.message ?? error}（仅基础捕获生效）`,
          })
        })
      }
    }
  }
  const handleKeyDef = (event, keyDef) => {
    event.preventDefault()
    if (event.currentTarget && typeof event.currentTarget.blur === 'function') {
      event.currentTarget.blur()
    }
    if (actions === null || typeof actions.sendKey !== 'function') return
    if (keyDef.type === 'modifier') {
      setMods(previous => ({ ...previous, [keyDef.modifier]: !previous[keyDef.modifier] }))
      return
    }
    if (keyDef.type === 'capslock') {
      setMods(previous => ({ ...previous, caps: !previous.caps }))
      return
    }
    const modifiers = activeModifiers()
    if (keyDef.type === 'char') {
      if (modifiers.some(name => name !== 'shift')) {
        actions.sendKey(keyDef.code, modifiers)
        clearOneShotModifiers()
        return
      }
      let character = mods.shift ? keyDef.shift : keyDef.normal
      if (mods.caps && /^[a-z]$/i.test(keyDef.normal)) {
        character = mods.shift ? keyDef.normal.toLowerCase() : keyDef.normal.toUpperCase()
      }
      actions.typeChar(character, keyDef.code)
      if (mods.shift) clearOneShotModifiers()
      return
    }
    if (keyDef.type === 'backspace') {
      actions.backspace(modifiers)
      clearOneShotModifiers()
      return
    }
    if (keyDef.type === 'enter') {
      actions.enter(modifiers)
      clearOneShotModifiers()
      return
    }
    actions.sendKey(keyDef.code, modifiers)
    clearOneShotModifiers()
  }
  const displayLabelFor = (keyDef) => {
    const shiftActive = captureActive
      ? (capturePressed.has('ShiftLeft') || capturePressed.has('ShiftRight'))
      : mods.shift
    if (keyDef.type === 'char' && shiftActive && keyDef.shift !== keyDef.normal && !/^[a-z]$/i.test(keyDef.normal)) {
      return keyDef.shift
    }
    return keyDef.label ?? keyDef.normal
  }
  const pressToolbarKey = (keycode) => {
    if (!actions || typeof actions.sendKey !== 'function') return
    actions.sendKey(keycode, activeModifiers())
    clearOneShotModifiers()
  }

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
      if (rect) storePosition(KEYBOARD_POS_KEY, clampPosition(rect.left, rect.top, width, height))
    }
  }

  const inputBar = state.inputOpen && state.mode === MODE.ready && !captureActive
    ? h(InputBarView, {
      value: state.inputValue,
      loading: state.inputLoading,
      ready: state.inputReady,
      error: state.inputError,
      imeState: state.imeState,
      onChange: actions.setInputText,
      onCompositionStart: actions.compositionStart,
      onCompositionEnd: actions.compositionEnd,
      onKeyDown: actions.inputKeyDown,
      onSubmit: actions.submitInput,
      onClose: actions.closeInputBar,
      autoFocus: true,
    })
    : null

  return h(Card, {
    ref: windowRef,
    tabIndex: -1,
    className: captureActive ? 'is-capturing' : undefined,
    style: {
      zIndex: Z_INDEX.keyboard,
      width,
      ...floatingPosition(effectivePosition, width, 380),
    },
  },
    h('div', {
      style: {
        display: 'flex',
        alignItems: 'center',
        gap: 6,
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
      h('span', { style: { fontWeight: 600, flex: 1 } }, '虚拟键盘'),
      h(Button, {
        label: '104键',
        active: layout.id === '104',
        onClick: () => setLayout('104'),
        title: '104键标准布局（含数字小键盘）',
      }),
      h(Button, {
        label: '84键',
        active: layout.id === '84',
        onClick: () => setLayout('84'),
        title: '84键标准布局（无数字小键盘）',
      }),
      h(IconButton, {
        name: 'x',
        title: '关闭虚拟键盘',
        ariaLabel: '关闭虚拟键盘',
        onClick: () => actions.closeKeyboardWindow && actions.closeKeyboardWindow(),
      }),
    ),
    inputBar,
    h('div', { style: { display: 'flex', gap: 6, alignItems: 'center', marginTop: 8 } },
      h(Gated, { gate: navGate }, h(Button, {
        label: '返回',
        icon: h(UiIcon, { name: 'arrow-left' }),
        title: '手机返回键',
        disabled: !navGate.available,
        onClick: () => pressToolbarKey(4),
      })),
      h(Gated, { gate: navGate }, h(Button, {
        label: '主页',
        icon: h(UiIcon, { name: 'home' }),
        title: '手机 Home 键',
        disabled: !navGate.available,
        onClick: () => pressToolbarKey(3),
      })),
      h(Gated, { gate: navGate }, h(Button, {
        label: '最近',
        icon: h(UiIcon, { name: 'recents' }),
        title: '手机最近任务键',
        disabled: !navGate.available,
        onClick: () => pressToolbarKey(187),
      })),
      h('span', { style: { flex: 1 } }),
      h(Gated, { gate: state.inputOpen ? null : inputGate }, h(Button, {
        label: '输入框',
        active: state.inputOpen,
        disabled: captureActive || (!state.inputOpen && !inputGate.available),
        title: !state.inputOpen && !inputGate.available
          ? inputGate.text
          : captureActive
          ? '捕获模式下已禁用输入框'
          : state.inputOpen ? '隐藏输入框' : '显示输入框',
        onClick: () => {
          if (captureActive || (!state.inputOpen && !inputGate.available)) return
          if (!actions.openInputBar) return
          if (state.inputOpen) actions.closeInputBar && actions.closeInputBar()
          else actions.openInputBar(true)
        },
      })),
      h(Gated, { gate: captureActive ? null : keyGate }, h(Button, {
        label: captureActive ? '捕获中' : '捕获',
        active: captureActive,
        disabled: !captureActive && !keyGate.available,
        title: !captureActive && !keyGate.available
          ? keyGate.text
          : captureActive
          ? '关闭键盘捕获'
          : '捕获电脑键盘输入，直接发送到手机（Termux 等）',
        onClick: () => {
          if (!captureActive && !keyGate.available) return
          if (captureActiveRef.current) disableCapture(true)
          else enableCapture()
        },
      })),
    ),
    captureActive
      ? h('div', { className: 'dsh-android-caption dsh-android-warn', style: { marginTop: 6, minHeight: 14 } },
        `键盘捕获中 · ${captureTransport === 'websocket' ? 'WebSocket' : 'HTTP'}${captureLock.mode === 'locked' ? ' · 完整捕获' : ''}：按键直接发送到手机（点击「捕获中」退出）`)
      : state.status
        ? h('div', { className: 'dsh-android-caption', style: { marginTop: 6, minHeight: 14 } }, state.status)
        : null,
    captureActive && /失败/.test(state.status)
      ? h('div', { className: 'dsh-android-caption dsh-android-danger', style: { marginTop: 2 } }, state.status)
      : null,
    captureActive && captureError !== ''
      ? h('div', { className: 'dsh-android-caption dsh-android-danger', style: { marginTop: 2 } }, `按键失败：${captureError}`)
      : null,
    captureActive && captureLock.message !== ''
      ? h('div', {
        className: `dsh-android-caption ${captureLock.mode === 'locked'
          ? 'dsh-android-success'
          : captureLock.mode === 'pending' ? 'dsh-android-accent' : 'dsh-android-danger'}`,
        style: { marginTop: 2 },
      }, captureLock.message)
      : null,
    h('div', { style: { marginTop: (captureActive || state.status) ? 2 : 8 } },
      layout.rows.map((row, rowIndex) => h('div', {
        key: `row-${layout.id}-${rowIndex}`,
        style: {
          display: 'grid',
          gridTemplateColumns: `repeat(${layout.columns}, minmax(0, 1fr))`,
          marginBottom: 2,
        },
      }, row.map((item, itemIndex) => {
        if (item.kind === 'gap') {
          return h('div', {
            key: `gap-${rowIndex}-${itemIndex}`,
            style: { gridColumn: `span ${Math.round(item.width * 4)}` },
          })
        }
        const active = captureActive
          ? (item.type === 'modifier'
            ? (CAPTURE_MODIFIER_CODES_BY_KIND[item.modifier] ?? []).some(code => capturePressed.has(code))
            : item.type === 'capslock'
              ? capturePressed.has('CapsLock')
              : item.type === 'key' && item.code === 143
                ? capturePressed.has('NumLock')
                : (CAPTURE_CODES_BY_KEYCODE.get(item.code) ?? []).some(code => capturePressed.has(code)))
          : ((item.type === 'modifier' && mods[item.modifier] === true)
            || (item.type === 'capslock' && mods.caps === true))
        const isFunctionKey = item.type === 'key' && !item.label.startsWith('F')
        const isFn = isFunctionKey || item.type === 'capslock' || item.type === 'modifier'
        const nativeKey = item.type === 'key' && [3, 4, 187, 24, 25, 164].includes(item.code)
        const needsShizukuKey = (item.type === 'key' && !nativeKey)
          || (item.type === 'modifier' && item.modifier !== 'shift')
        const unavailable = needsShizukuKey && !keyGate.available
        const style = {
          gridColumn: `span ${Math.round(item.width * 4)}`,
          fontSize: item.width >= 2 ? 9 : 10,
        }
        const keyButton = h('button', {
          className: `dsh-android-key${isFn ? ' is-fn' : ''}${active ? ' is-active' : ''}`,
          type: 'button',
          tabIndex: -1,
          title: unavailable ? keyGate.text : item.label ?? item.normal,
          'aria-label': item.label ?? item.normal,
          'aria-pressed': item.type === 'modifier' || item.type === 'capslock' ? active : undefined,
          disabled: unavailable,
          onMouseDown: event => event.preventDefault(),
          onFocus: event => event.currentTarget.blur(),
          onClick: event => handleKeyDef(event, item),
          style: unavailable ? { ...style, gridColumn: undefined, width: undefined, flex: 1, minWidth: 0 } : style,
        }, displayLabelFor(item))
        if (unavailable) {
          return h('span', {
            key: `key-${rowIndex}-${itemIndex}`,
            className: 'dsh-ac-gate-wrap',
            title: keyGate.text,
            style: { gridColumn: style.gridColumn, display: 'flex' },
          }, React.cloneElement(keyButton, { key: 'key' }))
        }
        return React.cloneElement(keyButton, { key: `key-${rowIndex}-${itemIndex}` })
      }))),
    ),
  )
}

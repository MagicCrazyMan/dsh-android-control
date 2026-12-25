/** Mirror pointer handling: input-mode menu, long press, mouse/touch gestures and multi-touch sessions. */

import { INPUT_MODE, INPUT_MODE_LABEL, INPUT_MODE_LONG_PRESS_MS, LONG_PRESS_TRIGGER_MS, MAX_TOUCH_POINTERS, MOUSE_BUTTON_NAMES, MOUSE_HOVER_INTERVAL_MS, MOUSE_MOVE_INTERVAL_MS, MULTI_MOVE_INTERVAL_MS, VIEW } from '../constants.js'
import { panelChannel } from '../platform/http.js'
import { detectInputCapabilities, pointerKindOf } from '../platform/inputCapabilities.js'
import { elementPoint, makeTouchPrefix } from '../platform/media.js'
import { storeInputMode } from '../platform/storage.js'
import { React } from '../ui/runtime.js'

export function usePointerControl({
  control,
  setControl,
  inputMode,
  setInputMode,
  setInputModeMenuOpen,
  setInputModeMenuBox,
  setInputCapabilities,
  setLastPointerKind,
  setStatus,
  setMarker,
  setGesture,
  setMultiPoints,
  view,
  inputModeWrapRef,
  inputModePressRef,
  inputModeSuppressClickRef,
  pointerKindRef,
  mouseRef,
  mouseHoverRef,
  mouseBackendRef,
  frameReady,
  panelWidth,
  sendTap,
  beginLiveDrag,
  moveLiveDrag,
  endLiveDrag,
  sendSwipe,
}) {
  const gestureRef = React.useRef(null)
  const liveDragRef = React.useRef(null)
  const multiRef = React.useRef(null)
  const multiNonceRef = React.useRef(null)
  const multiSeqRef = React.useRef(null)

  const notePointerKind = (kind) => {
    if (kind !== 'mouse' && kind !== 'touch') return
    if (pointerKindRef.current === kind) return
    pointerKindRef.current = kind
    setLastPointerKind(kind)
  }

  /**
   * Whether pointer events use the synthetic mouse path. The default touch
   * mode always uses touch gestures; mouse mode is an explicit opt-in.
   */
  const usesMousePointer = () => inputMode === INPUT_MODE.mouse

  const cancelMouseHover = () => {
    const state = mouseHoverRef.current
    if (state.timer !== null) {
      clearTimeout(state.timer)
      state.timer = null
    }
    state.pending = null
  }

  const flushMouseHover = () => {
    const state = mouseHoverRef.current
    state.timer = null
    const pending = state.pending
    state.pending = null
    if (pending === null || mouseRef.current !== null) return
    state.lastSentAt = Date.now()
    panelChannel.trySend('mouse', { action: 'hover', x: pending.x, y: pending.y })
  }

  const queueMouseHover = (x, y) => {
    const state = mouseHoverRef.current
    state.pending = { x, y }
    if (state.timer !== null) return
    const wait = Math.max(0, MOUSE_HOVER_INTERVAL_MS - (Date.now() - state.lastSentAt))
    if (wait === 0) {
      flushMouseHover()
      return
    }
    state.timer = setTimeout(() => {
      if (mouseRef.current !== null) {
        state.timer = null
        state.pending = null
        return
      }
      flushMouseHover()
    }, wait)
  }

  const flushMouseMove = (state) => {
    const pending = state.pending
    state.pending = null
    if (pending === null) return
    state.lastSentAt = Date.now()
    panelChannel.trySend('mouse', { action: 'move', x: pending.x, y: pending.y })
  }

  const queueMouseMove = (state) => {
    if (state.pending === null || state.timer !== null) return
    const wait = Math.max(0, MOUSE_MOVE_INTERVAL_MS - (Date.now() - state.lastSentAt))
    if (wait === 0) {
      flushMouseMove(state)
      return
    }
    state.timer = setTimeout(() => {
      state.timer = null
      if (mouseRef.current === state) flushMouseMove(state)
    }, wait)
  }

  const cancelMouseMove = (state) => {
    if (state.timer !== null) {
      clearTimeout(state.timer)
      state.timer = null
    }
    state.pending = null
  }

  const noteMouseError = (error) => {
    const message = typeof error?.message === 'string' && error.message !== ''
      ? error.message
      : String(error)
    setStatus(`鼠标回控失败：${message}`, 'error')
  }

  /** Ask the Host for its mouse backend before the first mouse event of a
   *  session. UHID is the default; the Host reports an SDK fallback. */
  const ensureMouseBackend = () => {
    const backend = mouseBackendRef.current
    if (backend.state !== 'idle' || !panelChannel.isOpen()) return
    backend.state = 'pending'
    const token = backend.token
    panelChannel.request('mouse', { action: 'enable' }).then(
      (body) => {
        if (mouseBackendRef.current !== backend || backend.token !== token) return
        backend.state = 'enabled'
        backend.mode = body?.mode === 'sdk' ? 'sdk' : 'uhid'
        if (backend.mode === 'sdk') {
          setStatus('鼠标模式（实验性）：当前设备不可用 UHID，已回退 SDK 鼠标注入', 'warning', { toast: '已回退 SDK 鼠标' })
        }
      },
      (error) => {
        if (mouseBackendRef.current !== backend || backend.token !== token) return
        backend.state = 'idle'
        backend.mode = null
        noteMouseError(error)
      },
    )
  }

  const disableMouseBackend = () => {
    const backend = mouseBackendRef.current
    const wasActive = backend.state !== 'idle'
    backend.token += 1
    backend.state = 'idle'
    backend.mode = null
    if (wasActive && panelChannel.isOpen()) {
      panelChannel.request('mouse', { action: 'disable' }).catch(() => {})
    }
  }

  /** Lift every held mouse button, e.g. on cancel, blur or mode switch. */
  const releaseMouseInput = (message = '') => {
    const state = mouseRef.current
    mouseRef.current = null
    if (state === null) return
    cancelMouseMove(state)
    const buttons = [...state.buttons]
    state.buttons.clear()
    if (buttons.length > 0 && panelChannel.isOpen()) {
      panelChannel.request('mouse', { action: 'release' }).catch(() => {})
    }
    try { state.surface?.releasePointerCapture?.(state.pointerId) } catch { /* ignore */ }
    if (message !== '') setStatus(message)
  }

  const cancelInputModePress = () => {
    const press = inputModePressRef.current
    inputModePressRef.current = null
    if (press !== null && press.timer !== null) clearTimeout(press.timer)
  }

  const openInputModeMenu = () => {
    cancelInputModePress()
    const rect = inputModeWrapRef.current?.getBoundingClientRect?.()
    if (rect !== undefined && rect.width > 0) {
      const width = Math.max(120, Math.min(210, panelWidth - 20))
      const left = Math.max(8, Math.min(rect.left, Math.max(8, window.innerWidth - width - 8)))
      const above = Math.max(0, rect.top - 10)
      const below = Math.max(0, window.innerHeight - rect.bottom - 10)
      if (above >= 140 || above >= below) {
        setInputModeMenuBox({ left, width, bottom: window.innerHeight - rect.top + 6, maxHeight: Math.max(80, above) })
      } else {
        setInputModeMenuBox({ left, width, top: rect.bottom + 6, maxHeight: Math.max(80, below) })
      }
    } else {
      setInputModeMenuBox(null)
    }
    setInputCapabilities(detectInputCapabilities())
    setInputModeMenuOpen(true)
  }

  const chooseInputMode = (next) => {
    if (next !== INPUT_MODE.touch && next !== INPUT_MODE.mouse) return
    cancelInputModePress()
    cancelMouseHover()
    releaseMouseInput()
    if (next === INPUT_MODE.touch) disableMouseBackend()
    setInputMode(next)
    storeInputMode(next)
    setInputModeMenuOpen(false)
    if (next === INPUT_MODE.mouse && view !== VIEW.video) {
      setStatus(
        '输入模式：鼠标（实验性）· 需要视频流，当前图片流下点击仍按触摸发送',
        'warning',
        { toast: '鼠标模式需要视频流' },
      )
    } else {
      setStatus(`输入模式：${INPUT_MODE_LABEL[next]}`, 'info', { toast: `输入模式：${INPUT_MODE_LABEL[next]}` })
    }
  }

  // Long press (or the context-menu key / right click) on the control
  // button opens the mode menu; a short click still toggles control.
  const onInputModePointerDown = (event) => {
    if (event.button !== undefined && event.button !== 0) return
    inputModeSuppressClickRef.current = false
    cancelInputModePress()
    const press = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      timer: null,
    }
    press.timer = setTimeout(() => {
      press.timer = null
      if (inputModePressRef.current !== press) return
      inputModePressRef.current = null
      inputModeSuppressClickRef.current = true
      openInputModeMenu()
    }, INPUT_MODE_LONG_PRESS_MS)
    inputModePressRef.current = press
  }

  const onInputModePointerMove = (event) => {
    const press = inputModePressRef.current
    if (press === null || press.pointerId !== event.pointerId) return
    if (Math.hypot(event.clientX - press.startX, event.clientY - press.startY) > 8) cancelInputModePress()
  }

  const onInputModePointerEnd = () => {
    cancelInputModePress()
  }

  const onInputModeClick = (event) => {
    const suppressed = inputModeSuppressClickRef.current
    inputModeSuppressClickRef.current = false
    if (suppressed && event.detail !== 0) return
    setControl(value => !value)
  }

  const onInputModeContextMenu = (event) => {
    event.preventDefault()
    event.stopPropagation()
    inputModeSuppressClickRef.current = true
    openInputModeMenu()
  }

  const armSingleLongPress = (gesture) => {
    if (gesture.longPressTimer !== undefined && gesture.longPressTimer !== null) {
      clearTimeout(gesture.longPressTimer)
    }
    gesture.longPressTimer = setTimeout(() => {
      gesture.longPressTimer = null
      if (gestureRef.current !== gesture || multiRef.current !== null) return
      if (gesture.moved || gesture.longPressSent) return
      gesture.longPressSent = true
      beginLiveDrag(gesture.startNormX, gesture.startNormY, gesture.startX, gesture.startY)
    }, LONG_PRESS_TRIGGER_MS)
  }

  const clearSingleLongPress = (gesture) => {
    if (gesture !== null && gesture !== undefined
      && gesture.longPressTimer !== undefined && gesture.longPressTimer !== null) {
      clearTimeout(gesture.longPressTimer)
      gesture.longPressTimer = null
    }
  }

  const syncMultiMarkers = (session) => {
    if (session === null || session.closed) {
      setMultiPoints([])
      return
    }
    const points = []
    for (const entry of session.pointers.values()) {
      if (entry.lifted) continue
      points.push({ id: entry.browserId, x: entry.localX, y: entry.localY })
    }
    setMultiPoints(points)
  }

  const closeMultiSession = (session, silent = false) => {
    if (session === null || session.closed) return
    session.closed = true
    if (session.timer !== null) {
      clearTimeout(session.timer)
      session.timer = null
    }
    if (multiRef.current === session) multiRef.current = null
    if (!silent) {
      setMultiPoints([])
      setGesture(null)
    }
  }

  const applyRestoredGesture = (gesture) => {
    if (gesture === null || gesture === undefined) {
      gestureRef.current = null
      return
    }
    gestureRef.current = gesture
    clearSingleLongPress(gesture)
    if (gesture.longPressSent !== true && gesture.moved !== true) armSingleLongPress(gesture)
    if (gesture.moved === true) {
      setGesture({
        startX: gesture.startX,
        startY: gesture.startY,
        x: gesture.lastX ?? gesture.startX,
        y: gesture.lastY ?? gesture.startY,
      })
    }
  }

  const finishMultiSession = (session) => {
    if (session === null || session.closed) return
    closeMultiSession(session)
    session.pointers.clear()
    gestureRef.current = null
    setStatus('')
  }

  const restoreVirtualSingle = (session) => {
    if (session === null || session.closed) return
    const gesture = session.backup?.gesture ?? null
    closeMultiSession(session)
    session.pointers.clear()
    applyRestoredGesture(gesture)
    const live = liveDragRef.current
    if (live !== null && live.active === true) setStatus(live.moved ? '拖动中…' : '长按中…')
  }

  /**
   * Drop a multi-touch session and lift everything that may have reached
   * the phone. `releaseEntries` covers an uncertain initial batch: each
   * pointer is released separately so an unknown id cannot reject the
   * whole cleanup batch.
   */
  const abortMultiSession = (session, options = {}) => {
    if (session === null || session.closed) return
    const {
      message = '',
      silent = false,
      tone = 'info',
      toast,
      releaseEntries = [],
      releaseVirtual = true,
    } = options
    const entries = [...session.pointers.values()]
    closeMultiSession(session, silent)
    session.pointers.clear()
    gestureRef.current = null
    const confirmed = []
    const uncertain = []
    for (const entry of entries) {
      if (entry.virtual) continue
      if (entry.down === true) {
        confirmed.push({ pointerId: entry.protocolId, action: 'up', x: entry.x, y: entry.y })
        entry.down = false
        entry.dirty = false
      } else if (releaseEntries.includes(entry)) {
        uncertain.push({ pointerId: entry.protocolId, action: 'up', x: entry.x, y: entry.y })
      }
    }
    if (panelChannel.isOpen()) {
      if (confirmed.length > 0) panelChannel.trySend('touch', { events: confirmed })
      for (const event of uncertain) panelChannel.trySend('touch', { events: [event] })
    }
    if (releaseVirtual) {
      const live = liveDragRef.current
      const virtual = entries.find(entry => entry.virtual === true && entry.lifted !== true)
      if (virtual !== undefined && live !== null && live.active === true) {
        endLiveDrag(
          virtual.x,
          virtual.y,
          session.backup?.gesture?.startNormX ?? virtual.x,
          session.backup?.gesture?.startNormY ?? virtual.y,
          800,
        )
      }
    }
    if (!silent && message !== '') {
      setStatus(message, tone, toast === undefined ? undefined : { toast })
    }
  }

  /** Restore the first pointer's single-finger path after a definite
   *  rejection (nothing was injected for the multi-touch batch). */
  const failInitialMulti = (session, message) => {
    if (session === null || session.closed) return
    const entries = [...session.pointers.values()]
    const gesture = session.backup?.gesture ?? null
    const first = gesture === null
      ? undefined
      : entries.find(entry => entry.browserId === gesture.pointerId)
    closeMultiSession(session)
    session.pointers.clear()
    if (first !== undefined && first.lifted !== true) {
      applyRestoredGesture(gesture)
    } else {
      gestureRef.current = null
    }
    if (message !== '') setStatus(message, 'warning', { toast: '多点触控不可用' })
  }

  const flushMultiMoves = (session) => {
    if (session === null || session.closed || multiRef.current !== session) return
    const events = []
    for (const entry of session.pointers.values()) {
      if (entry.virtual || entry.lifted || entry.down !== true || entry.dirty !== true) continue
      entry.dirty = false
      events.push({ pointerId: entry.protocolId, action: 'move', x: entry.x, y: entry.y })
    }
    if (events.length === 0) return
    if (!panelChannel.trySend('touch', { events })) {
      abortMultiSession(session, { message: '多点触控连接已断开，请重试', tone: 'error' })
    }
  }

  const queueMultiFlush = (session) => {
    if (session === null || session.closed || multiRef.current !== session || session.timer !== null) return
    session.timer = setTimeout(() => {
      session.timer = null
      flushMultiMoves(session)
    }, MULTI_MOVE_INTERVAL_MS)
  }

  const allocateMultiPointerId = (session) => {
    if (session.pointers.size >= MAX_TOUCH_POINTERS) return null
    if (multiNonceRef.current === null) multiNonceRef.current = makeTouchPrefix()
    if (multiSeqRef.current === null) multiSeqRef.current = Math.floor(Math.random() * 0x100000)
    const sequence = multiSeqRef.current
    multiSeqRef.current = (sequence + 1) % 0x100000
    // Prefix is uint32; shifting by 20 bits keeps ids within 2^52.
    return multiNonceRef.current * 0x100000 + sequence
  }

  const newRawEntry = (session, browserId, x, y, localX, localY) => {
    const protocolId = allocateMultiPointerId(session)
    if (protocolId === null) return null
    const entry = {
      browserId,
      protocolId,
      virtual: false,
      x,
      y,
      localX,
      localY,
      down: false,
      downInFlight: false,
      dirty: false,
      lifted: false,
    }
    session.pointers.set(browserId, entry)
    return entry
  }

  const sendPendingDowns = (session) => {
    const batch = []
    for (const entry of session.pointers.values()) {
      if (entry.virtual || entry.lifted || entry.down === true || entry.downInFlight === true) continue
      batch.push(entry)
    }
    if (batch.length === 0) return true
    const events = batch.map(entry => ({
      pointerId: entry.protocolId,
      action: 'down',
      x: entry.x,
      y: entry.y,
    }))
    if (!panelChannel.trySend('touch', { events })) return false
    for (const entry of batch) {
      entry.down = true
      entry.dirty = true
    }
    return true
  }

  const checkMultiAfterChange = (session) => {
    if (session === null || session.closed || multiRef.current !== session) return
    const entries = [...session.pointers.values()]
    const active = entries.filter(entry => entry.lifted !== true)
    const inFlight = entries.some(entry => entry.downInFlight === true)
    if (session.phase === 'active') {
      if (active.length === 0) {
        finishMultiSession(session)
      } else if (active.length === 1 && active[0].virtual) {
        restoreVirtualSingle(session)
      }
      return
    }
    // waiting-hold / arming: the initial-down callback finishes the
    // session when no active pointers remain and nothing is in flight.
    if (active.length === 0) {
      if (!inFlight) finishMultiSession(session)
      return
    }
    if (active.length === 1 && active[0].virtual && !inFlight) {
      restoreVirtualSingle(session)
    }
  }

  const beginInitialDownloads = (session) => {
    if (session === null || session.closed || multiRef.current !== session) return
    const batch = []
    for (const entry of session.pointers.values()) {
      if (entry.virtual || entry.lifted || entry.down === true || entry.downInFlight === true) continue
      batch.push(entry)
    }
    if (batch.length === 0) {
      checkMultiAfterChange(session)
      return
    }
    if (!panelChannel.isOpen()) {
      failInitialMulti(session, '多点触控需要可用的面板 WebSocket')
      return
    }
    session.phase = 'arming'
    for (const entry of batch) entry.downInFlight = true
    const events = batch.map(entry => ({
      pointerId: entry.protocolId,
      action: 'down',
      x: entry.x,
      y: entry.y,
    }))
    panelChannel.request('touch', { events }).then(
      () => {
        for (const entry of batch) entry.downInFlight = false
        if (session.closed) {
          // Cancelled/aborted while the batch was in flight: every
          // pointer in it has now gone down on the phone.
          if (panelChannel.isOpen()) {
            panelChannel.trySend('touch', {
              events: batch.map(entry => ({
                pointerId: entry.protocolId,
                action: 'up',
                x: entry.x,
                y: entry.y,
              })),
            })
          }
          return
        }
        const ups = []
        for (const entry of batch) {
          if (entry.lifted === true) {
            ups.push({ pointerId: entry.protocolId, action: 'up', x: entry.x, y: entry.y })
            session.pointers.delete(entry.browserId)
          } else {
            entry.down = true
            entry.dirty = true
          }
        }
        if (ups.length > 0
          && panelChannel.isOpen()
          && !panelChannel.trySend('touch', { events: ups })) {
          abortMultiSession(session, { message: '多点触控连接已断开，请重试', tone: 'error' })
          return
        }
        session.phase = 'active'
        if (!sendPendingDowns(session)) {
          abortMultiSession(session, { message: '多点触控连接已断开，请重试', tone: 'error' })
          return
        }
        syncMultiMarkers(session)
        checkMultiAfterChange(session)
        if (session.closed) return
        setStatus('多点触控中…')
        queueMultiFlush(session)
      },
      (error) => {
        for (const entry of batch) entry.downInFlight = false
        const definitive = error?.unsent === true || error?.status === 400 || error?.status === 409
        if (session.closed) {
          if (!definitive && panelChannel.isOpen()) {
            for (const entry of batch) {
              panelChannel.trySend('touch', {
                events: [{ pointerId: entry.protocolId, action: 'up', x: entry.x, y: entry.y }],
              })
            }
          }
          return
        }
        if (definitive) {
          failInitialMulti(session, '多点触控需要视频控制通道')
        } else {
          abortMultiSession(session, {
            message: '多点触控失败，请重试',
            tone: 'error',
            releaseEntries: batch,
          })
        }
      },
    )
  }

  const addRawMultiEntry = (session, event, surface) => {
    if (session.pointers.has(event.pointerId)) return false
    const point = elementPoint(event, surface)
    const x = Math.min(1, Math.max(0, point.x / point.width))
    const y = Math.min(1, Math.max(0, point.y / point.height))
    const entry = newRawEntry(session, event.pointerId, x, y, point.localX, point.localY)
    if (entry === null) {
      setStatus(`最多同时支持 ${MAX_TOUCH_POINTERS} 个触点`, 'warning')
      return false
    }
    syncMultiMarkers(session)
    if (session.phase === 'active') {
      if (!sendPendingDowns(session)) {
        abortMultiSession(session, { message: '多点触控连接已断开，请重试', tone: 'error' })
        return false
      }
      queueMultiFlush(session)
    }
    return true
  }

  const moveMultiPointer = (event) => {
    const session = multiRef.current
    if (session === null || session.closed) return
    const entry = session.pointers.get(event.pointerId)
    if (entry === undefined || entry.lifted === true) return
    const point = elementPoint(event, event.currentTarget)
    const x = Math.min(1, Math.max(0, point.x / point.width))
    const y = Math.min(1, Math.max(0, point.y / point.height))
    entry.x = x
    entry.y = y
    entry.localX = point.localX
    entry.localY = point.localY
    const gesture = session.backup?.gesture
    if (gesture !== null && gesture !== undefined && gesture.pointerId === entry.browserId) {
      gesture.lastNormX = x
      gesture.lastNormY = y
      gesture.lastX = point.localX
      gesture.lastY = point.localY
      if (!gesture.moved && Math.hypot(point.localX - gesture.startX, point.localY - gesture.startY) > 8) {
        gesture.moved = true
        clearSingleLongPress(gesture)
      }
    }
    if (entry.virtual) {
      moveLiveDrag(x, y)
    } else {
      entry.dirty = true
      if (entry.down === true) queueMultiFlush(session)
    }
    syncMultiMarkers(session)
  }

  const endMultiPointer = (event) => {
    const session = multiRef.current
    if (session === null || session.closed) return
    const entry = session.pointers.get(event.pointerId)
    if (entry === undefined || entry.lifted === true) return
    const point = elementPoint(event, event.currentTarget)
    entry.x = Math.min(1, Math.max(0, point.x / point.width))
    entry.y = Math.min(1, Math.max(0, point.y / point.height))
    entry.localX = point.localX
    entry.localY = point.localY
    entry.lifted = true
    syncMultiMarkers(session)
    if (entry.virtual) {
      const gesture = session.backup?.gesture
      endLiveDrag(
        entry.x,
        entry.y,
        gesture?.startNormX ?? entry.x,
        gesture?.startNormY ?? entry.y,
        Math.max(200, Date.now() - (gesture?.time ?? Date.now())),
      )
      session.pointers.delete(entry.browserId)
      if (session.phase !== 'active') {
        abortMultiSession(session, { releaseVirtual: false })
        return
      }
      checkMultiAfterChange(session)
      return
    }
    if (entry.down === true) {
      entry.dirty = false
      entry.down = false
      flushMultiMoves(session)
      if (session.closed) return
      const up = { pointerId: entry.protocolId, action: 'up', x: entry.x, y: entry.y }
      if (!panelChannel.trySend('touch', { events: [up] })) {
        session.pointers.delete(entry.browserId)
        abortMultiSession(session, { message: '多点触控连接已断开，请重试', tone: 'error' })
        return
      }
      session.pointers.delete(entry.browserId)
      checkMultiAfterChange(session)
      return
    }
    if (entry.downInFlight === true) return
    session.pointers.delete(entry.browserId)
    checkMultiAfterChange(session)
  }

  const onPointerDown = (event) => {
    if (!control) return
    cancelMouseHover()
    // Side buttons are forwarded by the capture-phase mouse listener
    // below. Never let them also start a touch gesture.
    if (event.button === 3 || event.button === 4) return
    const surface = event.currentTarget
    const pointerKind = pointerKindOf(event.pointerType)
    notePointerKind(pointerKind)
    const buttonName = MOUSE_BUTTON_NAMES[event.button]
    const wantsMouse = usesMousePointer()
    const mouseUsable = view === VIEW.video && frameReady && panelChannel.isOpen()
    if (wantsMouse) {
      if (buttonName !== undefined && mouseUsable) {
        const activeMouse = mouseRef.current
        if (activeMouse !== null) {
          if (activeMouse.pointerId !== event.pointerId || activeMouse.buttons.has(buttonName)) {
            event.preventDefault()
            return
          }
          const point = elementPoint(event, surface)
          const x = Math.min(1, Math.max(0, point.x / point.width))
          const y = Math.min(1, Math.max(0, point.y / point.height))
          activeMouse.buttons.add(buttonName)
          activeMouse.lastX = x
          activeMouse.lastY = y
          activeMouse.pending = null
          cancelMouseHover()
          ensureMouseBackend()
          panelChannel.request('mouse', { action: 'down', x, y, button: buttonName }).catch(noteMouseError)
          event.preventDefault()
          return
        }
        if (gestureRef.current !== null || liveDragRef.current !== null || multiRef.current !== null) {
          event.preventDefault()
          return
        }
        const point = elementPoint(event, surface)
        const x = Math.min(1, Math.max(0, point.x / point.width))
        const y = Math.min(1, Math.max(0, point.y / point.height))
        mouseRef.current = {
          pointerId: event.pointerId,
          surface,
          buttons: new Set([buttonName]),
          startX: point.localX,
          startY: point.localY,
          lastX: x,
          lastY: y,
          moved: false,
          timer: null,
          pending: null,
          lastSentAt: 0,
        }
        cancelMouseHover()
        ensureMouseBackend()
        try { surface.setPointerCapture?.(event.pointerId) } catch { /* ignore */ }
        // A touch point in manual mouse mode has no hover phase: position
        // the remote pointer before pressing so hover-aware apps see it.
        if (event.pointerType !== 'mouse') {
          panelChannel.trySend('mouse', { action: 'hover', x, y })
        }
        panelChannel.request('mouse', { action: 'down', x, y, button: buttonName }).catch(noteMouseError)
        event.preventDefault()
        return
      }
      if (event.button !== 0) {
        setStatus(
          mouseUsable ? '该鼠标按键未处理' : '鼠标回控需要视频流与可用的面板连接',
          mouseUsable ? 'info' : 'error',
          mouseUsable ? undefined : { toast: '鼠标回控不可用' },
        )
        event.preventDefault()
        return
      }
      // Mouse mode without a usable video control channel falls through
      // to the touch path so image mode keeps its adb tap/swipe fallback.
    } else if (event.pointerType === 'mouse' && event.button !== 0) {
      // Touch mode keeps primary clicks on the touch path; other mouse
      // buttons must not start a touch gesture.
      return
    }
    if (mouseRef.current !== null) {
      // Never mix a touch pointer with a held mouse button.
      event.preventDefault()
      return
    }
    const activeMulti = multiRef.current
    if (activeMulti !== null) {
      if (activeMulti.closed) return
      if (activeMulti.pointers.has(event.pointerId)) {
        event.preventDefault()
        return
      }
      try { surface.setPointerCapture?.(event.pointerId) } catch { /* ignore */ }
      addRawMultiEntry(activeMulti, event, surface)
      event.preventDefault()
      return
    }
    const existing = gestureRef.current
    const live = liveDragRef.current
    if (existing !== null || (live !== null && live.active === true)) {
      event.preventDefault()
      if (existing !== null && existing.pointerId === event.pointerId) return
      if (view !== VIEW.video || !panelChannel.isOpen()) {
        setStatus('多点触控需要视频流和可用的面板 WebSocket', 'warning', { toast: '多点触控不可用' })
        return
      }
      if (existing === null) {
        setStatus('多点触控暂不可用', 'warning', { toast: '多点触控不可用' })
        return
      }
      if (live !== null && live.active === true
        && (live.fallback || live.holdFailed || live.release !== null)) {
        setStatus('多点触控需要视频控制通道', 'warning', { toast: '多点触控不可用' })
        return
      }
      try { surface.setPointerCapture?.(event.pointerId) } catch { /* ignore */ }
      const session = {
        closed: false,
        phase: live !== null && live.active === true && !live.holdDone ? 'waiting-hold' : 'arming',
        pointers: new Map(),
        backup: { gesture: existing, live: live !== null && live.active === true ? live : null },
        timer: null,
      }
      const point = elementPoint(event, surface)
      const x = Math.min(1, Math.max(0, point.x / point.width))
      const y = Math.min(1, Math.max(0, point.y / point.height))
      if (live !== null && live.active === true) {
        session.pointers.set(existing.pointerId, {
          browserId: existing.pointerId,
          protocolId: null,
          virtual: true,
          x: live.lastX,
          y: live.lastY,
          localX: existing.lastX ?? existing.startX,
          localY: existing.lastY ?? existing.startY,
          down: true,
          downInFlight: false,
          dirty: false,
          lifted: false,
        })
        if (newRawEntry(session, event.pointerId, x, y, point.localX, point.localY) === null) {
          setStatus(`最多同时支持 ${MAX_TOUCH_POINTERS} 个触点`, 'warning')
          return
        }
      } else {
        newRawEntry(
          session,
          existing.pointerId,
          existing.lastNormX ?? existing.startNormX,
          existing.lastNormY ?? existing.startNormY,
          existing.lastX ?? existing.startX,
          existing.lastY ?? existing.startY,
        )
        if (newRawEntry(session, event.pointerId, x, y, point.localX, point.localY) === null) {
          setStatus(`最多同时支持 ${MAX_TOUCH_POINTERS} 个触点`, 'warning')
          return
        }
      }
      clearSingleLongPress(existing)
      multiRef.current = session
      gestureRef.current = null
      setGesture(null)
      setMarker(null)
      syncMultiMarkers(session)
      if (session.phase === 'waiting-hold') {
        live.holdWaiters.push((ok) => {
          if (multiRef.current !== session || session.closed) return
          if (!ok || live.active !== true || live.fallback || live.holdFailed || live.release !== null) {
            failInitialMulti(session, live.fallback ? '多点触控需要视频控制通道' : '')
            return
          }
          beginInitialDownloads(session)
        })
        return
      }
      beginInitialDownloads(session)
      return
    }
    const point = elementPoint(event, surface)
    gestureRef.current = {
      pointerId: event.pointerId,
      startX: point.localX,
      startY: point.localY,
      startNormX: Math.min(1, Math.max(0, point.x / point.width)),
      startNormY: Math.min(1, Math.max(0, point.y / point.height)),
      lastX: point.localX,
      lastY: point.localY,
      lastNormX: Math.min(1, Math.max(0, point.x / point.width)),
      lastNormY: Math.min(1, Math.max(0, point.y / point.height)),
      time: Date.now(),
      moved: false,
    }
    surface.setPointerCapture?.(event.pointerId)
    setMarker(null)
    setGesture({ startX: point.localX, startY: point.localY, x: point.localX, y: point.localY })
    armSingleLongPress(gestureRef.current)
    event.preventDefault()
  }

  const onPointerMove = (event) => {
    const activeMouse = mouseRef.current
    if (activeMouse !== null) {
      if (activeMouse.pointerId !== event.pointerId) {
        event.preventDefault()
        return
      }
      const point = elementPoint(event, event.currentTarget)
      const x = Math.min(1, Math.max(0, point.x / point.width))
      const y = Math.min(1, Math.max(0, point.y / point.height))
      activeMouse.lastX = x
      activeMouse.lastY = y
      if (!activeMouse.moved
        && Math.hypot(point.localX - activeMouse.startX, point.localY - activeMouse.startY) > 2) {
        activeMouse.moved = true
      }
      activeMouse.pending = { x, y }
      queueMouseMove(activeMouse)
      event.preventDefault()
      return
    }
    if (pointerKindOf(event.pointerType) === 'mouse') notePointerKind('mouse')
    const session = multiRef.current
    if (session !== null) {
      if (!session.closed) moveMultiPointer(event)
      event.preventDefault()
      return
    }
    const gesture = gestureRef.current
    if (gesture === null) {
      // Button-less hover updates the synthetic pointer. Only a real mouse
      // pointer hover is forwarded, and never while a touch gesture or
      // long-press drag owns the control channel.
      if (control && event.pointerType === 'mouse' && usesMousePointer()
        && view === VIEW.video && frameReady && panelChannel.isOpen()
        && liveDragRef.current === null) {
        const point = elementPoint(event, event.currentTarget)
        const x = Math.min(1, Math.max(0, point.x / point.width))
        const y = Math.min(1, Math.max(0, point.y / point.height))
        ensureMouseBackend()
        queueMouseHover(x, y)
      }
      return
    }
    if (gesture.pointerId !== event.pointerId) {
      event.preventDefault()
      return
    }
    const point = elementPoint(event, event.currentTarget)
    const x = Math.min(1, Math.max(0, point.x / point.width))
    const y = Math.min(1, Math.max(0, point.y / point.height))
    gesture.lastNormX = x
    gesture.lastNormY = y
    gesture.lastX = point.localX
    gesture.lastY = point.localY
    if (!gesture.moved && Math.hypot(point.localX - gesture.startX, point.localY - gesture.startY) > 8) {
      gesture.moved = true
      clearSingleLongPress(gesture)
    }
    if (gesture.moved) setGesture({ startX: gesture.startX, startY: gesture.startY, x: point.localX, y: point.localY })
    const live = liveDragRef.current
    if (live !== null && live.active === true) {
      moveLiveDrag(x, y)
    }
    event.preventDefault()
  }

  const onPointerUp = (event) => {
    const activeMouse = mouseRef.current
    if (activeMouse !== null) {
      if (activeMouse.pointerId !== event.pointerId) {
        event.preventDefault()
        return
      }
      const buttonName = MOUSE_BUTTON_NAMES[event.button]
        ?? (activeMouse.buttons.size === 1 ? [...activeMouse.buttons][0] : undefined)
      event.preventDefault()
      if (buttonName === undefined || !activeMouse.buttons.has(buttonName)) return
      const point = elementPoint(event, event.currentTarget)
      const x = Math.min(1, Math.max(0, point.x / point.width))
      const y = Math.min(1, Math.max(0, point.y / point.height))
      activeMouse.lastX = x
      activeMouse.lastY = y
      activeMouse.buttons.delete(buttonName)
      cancelMouseMove(activeMouse)
      panelChannel.request('mouse', { action: 'up', x, y, button: buttonName }).catch(noteMouseError)
      if (activeMouse.buttons.size === 0) {
        mouseRef.current = null
        try { event.currentTarget.releasePointerCapture?.(event.pointerId) } catch { /* ignore */ }
        if (activeMouse.moved) setStatus('已拖动', 'info', { toast: false })
        else if (buttonName === 'left') setStatus('已点击', 'info', { toast: false })
        else if (buttonName === 'right') setStatus('已右键', 'info', { toast: false })
        else setStatus('已中键', 'info', { toast: false })
      }
      return
    }
    const session = multiRef.current
    if (session !== null) {
      if (!session.closed) endMultiPointer(event)
      event.preventDefault()
      return
    }
    const gesture = gestureRef.current
    if (gesture === null) return
    if (gesture.pointerId !== event.pointerId) {
      event.preventDefault()
      return
    }
    gestureRef.current = null
    setGesture(null)
    if (gesture.longPressTimer !== undefined && gesture.longPressTimer !== null) {
      clearTimeout(gesture.longPressTimer)
      gesture.longPressTimer = null
    }
    const surface = event.currentTarget
    const point = elementPoint(event, surface)
    const endX = Math.min(1, Math.max(0, point.x / point.width))
    const endY = Math.min(1, Math.max(0, point.y / point.height))
    if (gesture.longPressSent === true) {
      // The finger went down early: lift it at the release point.
      endLiveDrag(endX, endY, gesture.startNormX, gesture.startNormY, Math.max(200, Date.now() - gesture.time))
      event.preventDefault()
      return
    }
    if (!gesture.moved) {
      sendTap(endX, endY, point.localX, point.localY)
    } else {
      const durationMs = Math.min(1_500, Math.max(80, Date.now() - gesture.time))
      sendSwipe({ x: gesture.startNormX, y: gesture.startNormY }, { x: endX, y: endY }, durationMs)
    }
    event.preventDefault()
  }

  const onPointerCancel = (event) => {
    const activeMouse = mouseRef.current
    if (activeMouse !== null) {
      if (activeMouse.pointerId === event.pointerId) releaseMouseInput()
      event.preventDefault()
      return
    }
    const session = multiRef.current
    if (session !== null) {
      if (!session.closed) abortMultiSession(session, { message: '多点触控已取消', toast: false })
      event.preventDefault()
      return
    }
    const gesture = gestureRef.current
    if (gesture === null || gesture.pointerId !== event.pointerId) return
    clearSingleLongPress(gesture)
    gestureRef.current = null
    setGesture(null)
    const live = liveDragRef.current
    if (live !== null && live.active === true) endLiveDrag(live.lastX, live.lastY, live.lastX, live.lastY, 800)
  }

  const onLostPointerCapture = (event) => {
    const activeMouse = mouseRef.current
    if (activeMouse !== null) {
      if (activeMouse.pointerId === event.pointerId) releaseMouseInput()
      return
    }
    const session = multiRef.current
    if (session !== null) {
      const entry = session.pointers.get(event.pointerId)
      if (!session.closed && entry !== undefined && entry.lifted !== true) {
        abortMultiSession(session, { message: '多点触控已取消', toast: false })
      }
      return
    }
    const gesture = gestureRef.current
    if (gesture === null || gesture.pointerId !== event.pointerId) return
    clearSingleLongPress(gesture)
    gestureRef.current = null
    setGesture(null)
    const live = liveDragRef.current
    if (live !== null && live.active === true) endLiveDrag(live.lastX, live.lastY, live.lastX, live.lastY, 800)
  }

  const onSurfaceContextMenu = (event) => {
    if (!control || inputMode === INPUT_MODE.touch) return
    // Mouse mode turns the right click (or a long press) into a
    // remote action; never open the host page menu over the mirror.
    event.preventDefault()
  }

  const onSurfaceMouseDown = (event) => {
    if (!control || inputMode === INPUT_MODE.touch) return
    if (event.button === 1 || event.button === 2) event.preventDefault()
  }

  const onSurfacePointerLeave = () => {
    cancelMouseHover()
  }

  return {
    abortMultiSession,
    cancelInputModePress,
    cancelMouseHover,
    chooseInputMode,
    disableMouseBackend,
    gestureRef,
    liveDragRef,
    multiRef,
    onInputModeClick,
    onInputModeContextMenu,
    onInputModePointerDown,
    onInputModePointerEnd,
    onInputModePointerMove,
    onLostPointerCapture,
    onPointerCancel,
    onPointerDown,
    onPointerMove,
    onPointerUp,
    onSurfaceContextMenu,
    onSurfaceMouseDown,
    onSurfacePointerLeave,
    releaseMouseInput,
  }
}

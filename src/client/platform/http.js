/** HTTP operations, diagnostics and the single panel WebSocket channel. */

import { DRAG_URL, HOLD_URL, MOVE_URL, PANEL_WS_PATH, RELEASE_URL, SCROLL_URL, SWIPE_URL, TAP_URL, WAKE_URL, WS_RECONNECT_BASE_MS, WS_RECONNECT_MAX_MS, WS_REQUEST_TIMEOUT_MS } from '../constants.js'

/**
 * Absolute WebSocket URL for one of this plugin's Host routes. A browser
 * page uses its own origin; the Desktop shell serves the page from
 * `dsh-app://app/` and publishes the owned Host's loopback HTTP origin as
 * `globalThis.__DSH_TRANSPORT__.streamBaseUrl` (Electron only rewrites
 * Origin and attaches credentials for that Host's `ws://127.0.0.1` URLs).
 * @param {string} path route beginning with `/`
 * @returns {string}
 */
export function websocketUrl(path) {
  const transport = globalThis.__DSH_TRANSPORT__
  const raw = typeof transport?.streamBaseUrl === 'string' && transport.streamBaseUrl !== ''
    ? transport.streamBaseUrl
    : window.location.origin
  let base
  try {
    base = new URL(raw)
  } catch {
    base = new URL(window.location.origin)
  }
  const scheme = base.protocol === 'https:' ? 'wss:' : 'ws:'
  return `${scheme}//${base.host}${path}`
}

/** Replaced with the packaged artwork's data URL after writing this file. */

/** Set from /android/info: diagnostics stay inert unless debug is on. */
export const diagnostics = { enabled: false }

/** Fire-and-forget diagnostics; the host appends them to stream.log. */
export function reportDiag(payload) {
  if (!diagnostics.enabled) return
  try {
    fetch('/android/diag', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    }).catch(() => {})
  } catch {
    // Diagnostics must never affect playback.
  }
}

/** HTTP fallback routes for operations carried by the panel WebSocket. */
export const OP_HTTP = {
  key: { url: '/android/key', method: 'POST' },
  tap: { url: TAP_URL, method: 'POST' },
  swipe: { url: SWIPE_URL, method: 'POST' },
  scroll: { url: SCROLL_URL, method: 'POST' },
  hold: { url: HOLD_URL, method: 'POST' },
  move: { url: MOVE_URL, method: 'POST' },
  release: { url: RELEASE_URL, method: 'POST' },
  drag: { url: DRAG_URL, method: 'POST' },
  wake: { url: WAKE_URL, method: 'POST' },
  text: { url: '/android/text', method: 'POST' },
  input: { url: '/android/input', method: 'POST' },
  'field.prepare': { url: '/android/field', method: 'POST' },
  'field.read': { url: '/android/field', method: 'GET' },
  'ime.get': { url: '/android/ime', method: 'GET' },
  'ime.set': { url: '/android/ime', method: 'POST' },
  'secure.get': { url: '/android/secure', method: 'GET' },
  'clipboard.read': { url: '/android/clipboard/read', method: 'POST' },
  'clipboard.write': { url: '/android/clipboard/write', method: 'POST' },
}

/**
 * Shared panel WebSocket: one connection for the mirror and virtual
 * keyboard overlays, with correlated requests and automatic reconnect.
 * Callers fall back to the original HTTP routes whenever it is not open.
 */
export const panelChannel = (() => {
  let socket = null
  let state = 'closed'
  let refs = 0
  let nextId = 1
  let reconnectAttempt = 0
  let reconnectTimer = null
  const pending = new Map()
  const stateListeners = new Set()
  const errorListeners = new Set()

  function setState(next) {
    if (state === next) return
    state = next
    for (const listener of stateListeners) {
      try { listener(state) } catch { /* listener errors never break the channel */ }
    }
  }

  function rejectPending(message) {
    const entries = [...pending.values()]
    pending.clear()
    for (const entry of entries) {
      if (entry.timer !== null) clearTimeout(entry.timer)
      const error = new Error(message)
      error.status = 503
      error.transport = true
      entry.reject(error)
    }
  }

  function handleMessage(raw) {
    let message
    try { message = JSON.parse(String(raw)) } catch { return }
    if (message === null || typeof message !== 'object') return
    if (typeof message.id === 'number' || typeof message.id === 'string') {
      const entry = pending.get(message.id)
      if (entry === undefined) return
      pending.delete(message.id)
      if (entry.timer !== null) clearTimeout(entry.timer)
      if (message.ok === false) {
        const text = typeof message.message === 'string' && message.message !== ''
          ? message.message
          : `WebSocket 错误 ${message.status ?? ''}`.trim()
        const error = new Error(text)
        error.status = typeof message.status === 'number' ? message.status : 500
        error.body = message
        entry.reject(error)
      } else {
        const { id: _id, ...payload } = message
        entry.resolve(payload)
      }
      return
    }
    if (typeof message.error === 'string' && message.error !== '') {
      for (const listener of errorListeners) {
        try { listener(message.error) } catch { /* ignore listener errors */ }
      }
    }
  }

  function scheduleReconnect() {
    if (reconnectTimer !== null || refs <= 0) return
    const delay = Math.min(WS_RECONNECT_MAX_MS, WS_RECONNECT_BASE_MS * (2 ** reconnectAttempt))
    reconnectAttempt += 1
    setState('connecting')
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null
      if (refs > 0) openSocket()
    }, delay)
  }

  function openSocket() {
    if (socket !== null) return
    if (typeof WebSocket !== 'function') {
      setState('closed')
      return
    }
    let ws
    try {
      ws = new WebSocket(websocketUrl(PANEL_WS_PATH))
    } catch {
      scheduleReconnect()
      return
    }
    socket = ws
    setState('connecting')
    ws.onopen = () => {
      if (socket !== ws) return
      reconnectAttempt = 0
      setState('open')
    }
    ws.onmessage = (event) => {
      if (socket !== ws) return
      handleMessage(event.data)
    }
    ws.onerror = () => {
      // `onclose` rejects pending requests and schedules a reconnect.
    }
    ws.onclose = () => {
      if (socket !== ws) return
      socket = null
      rejectPending('面板 WebSocket 已断开')
      if (refs > 0) scheduleReconnect()
      else setState('closed')
    }
  }

  function retain() {
    refs += 1
    if (refs !== 1) return
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer)
      reconnectTimer = null
    }
    if (socket === null) openSocket()
  }

  function release() {
    if (refs === 0) return
    refs -= 1
    if (refs !== 0) return
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer)
      reconnectTimer = null
    }
    reconnectAttempt = 0
    const ws = socket
    socket = null
    rejectPending('面板 WebSocket 已关闭')
    if (ws !== null) {
      try { ws.close() } catch { /* ignore */ }
    }
    setState('closed')
  }

  function isOpen() {
    return socket !== null && typeof WebSocket === 'function' && socket.readyState === WebSocket.OPEN
  }

  function request(op, params = {}) {
    if (!isOpen()) {
      const error = new Error('面板 WebSocket 不可用')
      error.unsent = true
      error.transport = true
      return Promise.reject(error)
    }
    const id = nextId
    nextId += 1
    let message
    try {
      message = JSON.stringify({ id, op, params })
    } catch (error) {
      const failure = new Error(String(error?.message ?? error))
      failure.unsent = true
      return Promise.reject(failure)
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!pending.has(id)) return
        pending.delete(id)
        const error = new Error(`WebSocket 请求超时（${op}）`)
        error.status = 504
        error.transport = true
        reject(error)
      }, WS_REQUEST_TIMEOUT_MS)
      pending.set(id, { resolve, reject, timer })
      try {
        socket.send(message)
      } catch {
        pending.delete(id)
        clearTimeout(timer)
        const error = new Error('面板 WebSocket 发送失败')
        error.unsent = true
        error.transport = true
        reject(error)
      }
    })
  }

  function trySend(op, params = {}) {
    if (!isOpen()) return false
    try {
      socket.send(JSON.stringify({ op, params }))
      return true
    } catch {
      return false
    }
  }

  function subscribe(listener) {
    stateListeners.add(listener)
    return () => { stateListeners.delete(listener) }
  }

  function subscribeError(listener) {
    errorListeners.add(listener)
    return () => { errorListeners.delete(listener) }
  }

  return { retain, release, isOpen, request, trySend, subscribe, subscribeError }
})()

/** Original HTTP route used whenever the shared WebSocket is not open. */
export async function requestHttpOp(op, params = {}) {
  const spec = OP_HTTP[op]
  if (spec === undefined) throw new Error(`unsupported android operation "${String(op)}"`)
  const init = spec.method === 'GET'
    ? { cache: 'no-store' }
    : {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(params ?? {}),
      }
  const response = await fetch(spec.url, init)
  const data = await response.json().catch(() => ({}))
  if (!response.ok) {
    const text = typeof data.message === 'string' && data.message !== ''
      ? data.message
      : `HTTP ${response.status}`
    const error = new Error(text)
    error.status = response.status
    error.body = data
    throw error
  }
  return data
}

/**
 * Run one panel operation over the shared WebSocket, falling back to the
 * matching HTTP route when the socket is unavailable before sending.
 * Errors received after a frame was sent are never retried over HTTP
 * (duplicating a tap or key press would be worse than surfacing failure).
 */
export async function requestPanelOp(op, params = {}) {
  if (panelChannel.isOpen()) {
    try {
      return await panelChannel.request(op, params)
    } catch (error) {
      if (error?.unsent === true) return requestHttpOp(op, params)
      throw error
    }
  }
  return requestHttpOp(op, params)
}

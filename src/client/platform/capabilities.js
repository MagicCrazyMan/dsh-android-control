/**
 * Browser-side snapshot of APP-mode capability availability.
 *
 * The Host remains the execution authority; this store only drives disabled
 * controls and hover explanations. ADB devices and the initial loading state
 * keep every control enabled so existing behavior and preflight checks are
 * unchanged.
 */

import {
  evaluateCapability,
  evaluateDeviceCapabilities,
} from '../../../plugin/lib/app-capabilities.js'

const listeners = new Set()

/** @type {{ mode: 'unknown'|'adb'|'app', snapshot: any, operations: any, fileRoots: any[] }} */
let state = {
  mode: 'unknown',
  snapshot: null,
  operations: null,
  fileRoots: [],
}

let lastSignature = ''

function notify() {
  for (const listener of listeners) {
    try {
      listener()
    } catch {
      // A UI subscriber must not break other subscribers.
    }
  }
}

/**
 * Update from a GET /android/info payload. Called after every refresh.
 * @param {any} info
 */
export function applyCapabilityInfo(info) {
  if (info === null || info === undefined || typeof info !== 'object') {
    setState({ mode: 'unknown', snapshot: null, operations: null, fileRoots: [] })
    return
  }
  if (info.transport !== 'app') {
    setState({ mode: 'adb', snapshot: null, operations: null, fileRoots: [] })
    return
  }
  const snapshot = info.appConnection && typeof info.appConnection === 'object'
    ? info.appConnection
    : null
  const operations = snapshot === null ? null : evaluateDeviceCapabilities(snapshot)
  const fileRoots = Array.isArray(info.fileRoots) ? info.fileRoots : []
  setState({ mode: 'app', snapshot, operations, fileRoots })
}

function setState(next) {
  const signature = JSON.stringify(next)
  if (signature === lastSignature) return
  lastSignature = signature
  state = next
  notify()
}

/** Reset to the neutral loading state when switching devices. */
export function resetCapabilityInfo() {
  setState({ mode: 'unknown', snapshot: null, operations: null, fileRoots: [] })
}

export function subscribeCapabilities(listener) {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function capabilityMode() {
  return state.mode
}

function unavailable(text) {
  return { available: false, text: text || '当前操作不可用' }
}

function evaluateOne(name) {
  if (state.mode !== 'app') return { available: true, text: '' }
  if (state.operations === null) {
    if (state.snapshot === null) return unavailable('设备能力状态尚未就绪')
    return evaluateCapability(state.snapshot, name)
  }
  return state.operations[name] ?? evaluateCapability(state.snapshot, name)
}

/**
 * Gate one capability, or pass an array for "any of these is available".
 * @param {string|string[]} capability
 */
export function capabilityGate(capability) {
  const names = Array.isArray(capability) ? capability : [capability]
  const missing = []
  for (const name of names) {
    const result = evaluateOne(name)
    if (result.available) return { available: true, text: '' }
    if (result.text && !missing.includes(result.text)) missing.push(result.text)
  }
  if (missing.length === 0) return unavailable('当前操作不可用')
  return unavailable(missing.length === 1 ? missing[0] : missing.join('；或 '))
}

/** Gate requiring every listed capability. */
export function capabilityGateAll(names) {
  for (const name of names) {
    const result = evaluateOne(name)
    if (!result.available) return result
  }
  return { available: true, text: '' }
}

/** Per-root file availability derived from /android/info.fileRoots. */
export function fileRootGate(path) {
  if (state.mode !== 'app') return { available: true, text: '' }
  const value = typeof path === 'string' ? path : ''
  let match = null
  for (const root of state.fileRoots) {
    if (typeof root?.path !== 'string' || root.path === '') continue
    if (value === root.path || value.startsWith(`${root.path}/`)) {
      if (match === null || root.path.length > match.path.length) match = root
    }
  }
  if (match === null) return { available: true, text: '' }
  if (match.available === true) return { available: true, text: '' }
  return unavailable(match.message || '当前根目录不可用')
}

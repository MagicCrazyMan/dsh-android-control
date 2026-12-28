/**
 * Shared owner-route helpers for the dedicated HTTPS device listener UI.
 * These calls stay same-origin against the DSH main server; the dedicated
 * listener itself never serves these owner routes.
 */

import { APP_OWNER_PATHS } from '../../../plugin/lib/device-paths.js'

/** @param {string} path @param {{ method?: string, body?: unknown }} [options] */
export async function requestListenerJson(path, options = {}) {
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

export function fetchListenerStatus() {
  return requestListenerJson(APP_OWNER_PATHS.listenerStatus)
}

export function reloadListener() {
  return requestListenerJson(APP_OWNER_PATHS.listenerReload, { method: 'POST', body: {} })
}

export function listenerStateLabel(state) {
  switch (state) {
    case 'listening': return '监听中'
    case 'pending': return '正在启动'
    case 'error': return '启动失败'
    case 'stopped': return '已停止'
    default: return state ?? '未知'
  }
}

export function formatFingerprintDisplay(value) {
  if (typeof value !== 'string' || value === '') return '—'
  return value.toLowerCase()
}

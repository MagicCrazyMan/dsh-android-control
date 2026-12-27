/** Pure formatting and error-response helpers. */

/**
 * Shorten a status message for a toast: the full text stays available in
 * the details window. Timings, explanatory parentheticals and coordinate
 * tails are dropped; failures keep only their short prefix.
 */
export function compactNotice(text) {
  let value = String(text ?? '').trim()
  if (value === '') return ''
  value = value
    .replace(/\s*·\s*注入\s*\d+(?:\.\d+)?\s*ms\b/g, '')
    .replace(/\s*·\s*\d+(?:\.\d+)?\s*ms\b/g, '')
    .replace(/（[^（）]*）/g, '')
    .replace(/\([^()]*\)/g, '')
  const colon = value.indexOf('：')
  if (colon > 0) value = value.slice(0, colon)
  value = value.replace(/^(已点击|已滑动|已拖放)\s+\S.*$/, '$1')
  return value.replace(/\s+/g, ' ').replace(/[\s，,;；:：]+$/g, '').trim()
}

export function formatBytes(value) {
  const bytes = Number(value)
  if (!Number.isFinite(bytes) || bytes < 0) return '—'
  if (bytes < 1024) return `${bytes} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let size = bytes / 1024
  let index = 0
  while (size >= 1024 && index < units.length - 1) {
    size /= 1024
    index += 1
  }
  return `${size >= 100 ? Math.round(size) : size.toFixed(1)} ${units[index]}`
}

export function formatFileTime(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return ''
  const date = new Date(ms)
  const pad = value => String(value).padStart(2, '0')
  return `${date.getMonth() + 1}/${date.getDate()} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

export function isAbortError(error) {
  return error?.name === 'AbortError' || error?.code === 'ABORTED' || error?.code === 'ERR_CANCELED'
}

/**
 * User-facing label for a device transport. Paired APP devices show the
 * display name configured in the pairing panel instead of `app:<deviceId>`.
 */
export function transportDisplayLabel(transport) {
  const name = transport?.transport === 'app' && typeof transport.name === 'string' ? transport.name.trim() : ''
  if (name !== '') return name
  return typeof transport?.serial === 'string' ? transport.serial : ''
}

/**
 * Group heading label. APP groups use their paired display name rather than
 * exposing the internal `app:<deviceId>` group id.
 */
export function deviceGroupLabel(group) {
  if (group?.kind === 'app') {
    const fromGroup = typeof group.name === 'string' ? group.name.trim() : ''
    if (fromGroup !== '') return fromGroup
    const fromTransport = group.transports?.find(item => typeof item?.name === 'string' && item.name.trim() !== '')
    if (fromTransport !== undefined) return fromTransport.name.trim()
  }
  return typeof group?.id === 'string' ? group.id : ''
}

export async function readErrorResponse(response) {
  let body = {}
  try { body = await response.json() } catch { /* non-JSON error */ }
  const error = new Error(typeof body.message === 'string' && body.message !== '' ? body.message : `请求失败（HTTP ${response.status}）`)
  error.code = body.code
  error.status = response.status
  return error
}

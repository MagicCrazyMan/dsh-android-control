/**
 * Owner-route JSON request helper shared by the device settings panels.
 * The browser session cookie authorizes the request; no credentials are
 * placed in URLs or stored by this module.
 */
export async function requestJson(path, options = {}) {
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

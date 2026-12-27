/**
 * Executable path settings shared by the adb and ffmpeg call sites.
 *
 * The plugin settings panel stores an optional absolute path or command name.
 * An empty value keeps the legacy environment-variable fallback.
 * @module dsh-android-control/executables
 */

/**
 * Normalize one configured executable path; blank means unset.
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeExecutablePath(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * Read an executable path field from plugin config, unwrapping volatile refs.
 * @param {unknown} field
 * @returns {string}
 */
export function readExecutableSetting(field) {
  let value = field
  if (value !== null && typeof value === 'object' && typeof value.get === 'function') {
    try {
      value = value.get()
    } catch {
      value = undefined
    }
  }
  return normalizeExecutablePath(value)
}

/**
 * Resolve one executable: explicit setting, then its environment variable,
 * then the provided fallback (command name or path).
 * @param {unknown} setting
 * @param {string} envName
 * @param {string} fallback
 * @returns {string}
 */
export function resolveExecutablePath(setting, envName, fallback) {
  const configured = readExecutableSetting(setting)
  if (configured !== '') return configured
  const environment = normalizeExecutablePath(process.env[envName])
  if (environment !== '') return environment
  const base = normalizeExecutablePath(fallback)
  return base !== '' ? base : 'adb'
}

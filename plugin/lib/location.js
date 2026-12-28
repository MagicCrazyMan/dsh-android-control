/**
 * Device location queries for both connection modes.
 *
 * - adb: a tiny bundled Android probe runs via app_process as the shell user
 *   and reads LocationManager state (shell already holds location grants).
 * - APP: the helper app reads its own LocationManager with the normal Android
 *   runtime location permission; no shell or Shizuku operation is involved.
 *
 * Both paths produce the same payload shape, which is validated and reduced
 * here before it reaches the model. Coordinates are never logged or persisted.
 * @module dsh-android-control/location
 */

import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'

export const LOCATION_SCOPE = 'location'
export const LOCATION_CAPABILITY = 'location.get'
export const LOCATION_PROBE_MARKER = 'DSH_LOCATION:'
export const LOCATION_PROBE_CLASS = 'com.magiccrazyman.dsh.location.LocationProbe'
export const DEVICE_PROBE_PATH = '/data/local/tmp/dsh-android-control-location.jar'
export const DEVICE_PROBE_TMP = '/data/local/tmp/.dsh-android-control-location.tmp'
export const DEFAULT_LOCATION_TIMEOUT_MS = 10_000
export const MIN_LOCATION_TIMEOUT_MS = 1_000
export const MAX_LOCATION_TIMEOUT_MS = 30_000

const PROVIDER_PATTERN = /^[A-Za-z0-9_.-]{1,64}$/

/** @param {unknown} value @returns {number} */
function finiteOrThrow(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`${label} must be a finite number`)
  }
  return value
}

/** @param {unknown} value @param {number} max @returns {string} */
function cleanMessage(value, max = 300) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max)
}

/**
 * Validate one location record from either the adb probe or the APP helper.
 * Coordinates must be real numbers: redacted dumpsys-style values (`22.57****`)
 * are rejected instead of being treated as approximate locations.
 * @param {unknown} input
 * @returns {{ provider: string, latitude: number, longitude: number, accuracyMeters: number|null, timeMs: number|null, ageMs: number|null, mock: boolean }}
 */
export function normalizeLocationRecord(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('location record must be an object')
  }
  const record = /** @type {Record<string, unknown>} */ (input)
  const provider = typeof record.provider === 'string' ? record.provider.trim() : ''
  if (!PROVIDER_PATTERN.test(provider)) throw new Error('location provider is invalid')
  const latitude = finiteOrThrow(record.latitude, 'latitude')
  const longitude = finiteOrThrow(record.longitude, 'longitude')
  if (latitude < -90 || latitude > 90) throw new Error('latitude is out of range')
  if (longitude < -180 || longitude > 180) throw new Error('longitude is out of range')
  let accuracyMeters = null
  if (record.accuracyMeters !== null && record.accuracyMeters !== undefined) {
    accuracyMeters = finiteOrThrow(record.accuracyMeters, 'accuracyMeters')
    if (accuracyMeters < 0) throw new Error('accuracyMeters is negative')
  }
  let timeMs = null
  if (record.timeMs !== null && record.timeMs !== undefined) {
    timeMs = finiteOrThrow(record.timeMs, 'timeMs')
    if (timeMs <= 0) timeMs = null
  }
  let ageMs = null
  if (record.ageMs !== null && record.ageMs !== undefined) {
    ageMs = finiteOrThrow(record.ageMs, 'ageMs')
    if (ageMs < 0) throw new Error('ageMs is negative')
  }
  return {
    provider,
    latitude,
    longitude,
    accuracyMeters,
    timeMs,
    ageMs,
    mock: record.mock === true,
  }
}

/**
 * Validate the shared probe/helper payload.
 * @param {unknown} raw
 * @returns {{ locationEnabled: boolean, last: Array<ReturnType<typeof normalizeLocationRecord>>, fresh: ReturnType<typeof normalizeLocationRecord>|null, freshAttempted: boolean, freshError: string|null }}
 */
export function parseLocationPayload(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('location payload must be an object')
  }
  const payload = /** @type {Record<string, unknown>} */ (raw)
  if (payload.ok === false) {
    throw new Error(cleanMessage(payload.error, 300) || 'location lookup failed')
  }
  const enabled = payload.locationEnabled === true
  const last = []
  if (Array.isArray(payload.last)) {
    for (const item of payload.last) {
      try {
        last.push(normalizeLocationRecord(item))
      } catch {
        // Ignore malformed/redacted cached records; never guess coordinates.
      }
    }
  }
  let fresh = null
  let freshError = typeof payload.freshError === 'string' && payload.freshError.trim() !== ''
    ? cleanMessage(payload.freshError)
    : null
  if (payload.fresh !== null && payload.fresh !== undefined) {
    try {
      fresh = normalizeLocationRecord(payload.fresh)
    } catch (error) {
      if (freshError === null) freshError = cleanMessage(error?.message ?? error)
    }
  }
  return {
    locationEnabled: enabled,
    last,
    fresh,
    freshAttempted: payload.freshAttempted === true,
    freshError,
  }
}

/**
 * Extract the last `DSH_LOCATION:` JSON line from app_process stdout.
 * @param {string} text
 */
export function parseProbeOutput(text) {
  const lines = String(text ?? '').split(/\r?\n/)
  let line = null
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (lines[index].startsWith(LOCATION_PROBE_MARKER)) {
      line = lines[index].slice(LOCATION_PROBE_MARKER.length).trim()
      break
    }
  }
  if (line === null || line === '') throw new Error('location probe returned no result')
  let parsed
  try {
    parsed = JSON.parse(line)
  } catch {
    throw new Error('location probe returned invalid JSON')
  }
  return parseLocationPayload(parsed)
}

/**
 * Prefer the freshest last-known fix, then the best accuracy, then provider
 * name for deterministic output. Mock locations are kept and flagged.
 * @param {Array<ReturnType<typeof normalizeLocationRecord>>} records
 */
export function selectLastKnown(records) {
  if (!Array.isArray(records) || records.length === 0) return null
  const ranked = [...records].sort((left, right) => {
    const leftAge = left.ageMs ?? Number.POSITIVE_INFINITY
    const rightAge = right.ageMs ?? Number.POSITIVE_INFINITY
    if (leftAge !== rightAge) return leftAge - rightAge
    const leftAccuracy = left.accuracyMeters ?? Number.POSITIVE_INFINITY
    const rightAccuracy = right.accuracyMeters ?? Number.POSITIVE_INFINITY
    if (leftAccuracy !== rightAccuracy) return leftAccuracy - rightAccuracy
    return left.provider.localeCompare(right.provider)
  })
  return ranked[0]
}

/** @param {number|null} value @param {number} digits */
function roundOrNull(value, digits) {
  if (value === null) return null
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

/**
 * Reduce a validated payload to the tool result.
 * @param {{ serial: string, transport: string, payload: ReturnType<typeof parseLocationPayload>, now?: number }} options
 */
export function formatLocationResult({ serial, transport, payload, now = Date.now() }) {
  if (!payload.locationEnabled) {
    throw new Error('Location is disabled on the phone. Ask the user to turn on Location, then retry.')
  }
  const chosen = payload.fresh ?? selectLastKnown(payload.last)
  if (chosen === null) {
    const detail = payload.freshError
      ?? (payload.freshAttempted ? 'fresh lookup returned no location' : 'no cached location is available')
    throw new Error(
      `No location fix is available (${detail}). Ask the user to enable Location and try again, `
      + 'move to an open area or open a maps app on the phone, then retry.',
    )
  }
  const source = payload.fresh !== null ? 'fresh' : 'last-known'
  let ageMs = chosen.ageMs
  if (ageMs === null && chosen.timeMs !== null) {
    ageMs = Math.max(0, now - chosen.timeMs)
  }
  let fixTime = null
  if (chosen.timeMs !== null) {
    try {
      fixTime = new Date(chosen.timeMs).toISOString()
    } catch {
      fixTime = null
    }
  } else if (ageMs !== null) {
    try {
      fixTime = new Date(now - ageMs).toISOString()
    } catch {
      fixTime = null
    }
  }
  /** @type {Record<string, unknown>} */
  const result = {
    serial,
    transport,
    source,
    provider: chosen.provider,
    latitude: roundOrNull(chosen.latitude, 6),
    longitude: roundOrNull(chosen.longitude, 6),
    accuracyMeters: roundOrNull(chosen.accuracyMeters, 1),
    ageMs: ageMs === null ? null : Math.max(0, Math.round(ageMs)),
    fixTime,
    mock: chosen.mock,
  }
  if (source === 'last-known' && payload.freshAttempted) {
    result.freshError = payload.freshError ?? 'fresh fix did not return a location'
  }
  return result
}

/** Remove any probe result line before surfacing an operational error. */
function sanitizeShellError(error) {
  const message = String(error?.message ?? error)
  const marker = message.indexOf(LOCATION_PROBE_MARKER)
  const trimmed = marker >= 0 ? message.slice(0, marker) : message
  return cleanMessage(trimmed, 240) || 'location probe failed'
}

export class LocationService {
  /**
   * @param {{ controller: import('./device.js').AndroidController, jarPath: string, logger?: object }} options
   */
  constructor({ controller, jarPath, logger }) {
    this.controller = controller
    this.jarPath = jarPath
    this.logger = logger
    /** @type {Map<string, Promise<void>>} */
    this.locks = new Map()
    /** @type {{ data: Buffer, size: number, sha256: string }|null} */
    this.jarInfo = null
  }

  /**
   * @param {{ fresh?: boolean, timeoutMs?: number, signal?: AbortSignal }} [options]
   */
  async query(options = {}) {
    const fresh = options.fresh === true
    const timeoutMs = clampTimeout(options.timeoutMs)
    options.signal?.throwIfAborted?.()
    const device = await this.controller.resolve()
    const result = await this.#withLock(device.serial, async () => {
      options.signal?.throwIfAborted?.()
      const result = device.transport === 'app'
        ? await this.#queryApp(device, { fresh, timeoutMs })
        : await this.#queryAdb(device, { fresh, timeoutMs })
      options.signal?.throwIfAborted?.()
      return result
    })
    return result
  }

  /** @param {string} key @param {() => Promise<any>} task */
  async #withLock(key, task) {
    const previous = this.locks.get(key) ?? Promise.resolve()
    const next = previous.then(task, task)
    const settled = next.then(() => undefined, () => undefined)
    this.locks.set(key, settled)
    try {
      return await next
    } finally {
      if (this.locks.get(key) === settled) this.locks.delete(key)
    }
  }

  async #jar() {
    if (this.jarInfo === null) {
      let data
      try {
        data = await readFile(this.jarPath)
      } catch (error) {
        throw new Error(`location probe asset is unavailable: ${cleanMessage(error?.message ?? error)}`)
      }
      if (data.length === 0) throw new Error('location probe asset is empty')
      this.jarInfo = {
        data,
        size: data.length,
        sha256: createHash('sha256').update(data).digest('hex'),
      }
    }
    return this.jarInfo
  }

  /** @param {string} serial */
  async #probeDigest(serial) {
    try {
      const output = await this.controller.shell(
        serial,
        `sha256sum ${DEVICE_PROBE_PATH} 2>/dev/null | awk '{print $1}'`,
        { timeoutMs: 8_000 },
      )
      return output.trim().split(/\s+/)[0] ?? ''
    } catch {
      return ''
    }
  }

  /** @param {string} serial */
  async #ensureAdbProbe(serial) {
    const jar = await this.#jar()
    if (await this.#probeDigest(serial) === jar.sha256) return
    const push = await this.controller.adb.run(
      ['-s', serial, 'push', this.jarPath, DEVICE_PROBE_TMP],
      { timeoutMs: 30_000 },
    )
    if (push.code !== 0) {
      throw new Error(`could not push location probe: ${sanitizeShellError({ message: push.stderr || push.stdout?.toString('utf8') })}`)
    }
    await this.controller.shell(
      serial,
      `chmod 600 ${DEVICE_PROBE_TMP} && mv ${DEVICE_PROBE_TMP} ${DEVICE_PROBE_PATH}`,
      { timeoutMs: 8_000 },
    )
  }

  /**
   * @param {{ serial: string, transport: string }} device
   * @param {{ fresh: boolean, timeoutMs: number }} options
   */
  async #queryAdb(device, { fresh, timeoutMs }) {
    await this.#ensureAdbProbe(device.serial)
    const command = `CLASSPATH=${DEVICE_PROBE_PATH} /system/bin/app_process / ${LOCATION_PROBE_CLASS} `
      + `--timeout-ms ${timeoutMs}${fresh ? ' --fresh' : ''}`
    let output
    try {
      output = await this.controller.shell(device.serial, command, { timeoutMs: timeoutMs + 8_000 })
    } catch (error) {
      const message = String(error?.message ?? error)
      if (message.includes(LOCATION_PROBE_MARKER)) {
        try {
          const payload = parseProbeOutput(message)
          return formatLocationResult({ serial: device.serial, transport: 'adb', payload })
        } catch {
          // Fall through to the sanitized operational error.
        }
      }
      throw new Error(`location probe failed: ${sanitizeShellError(error)}`)
    }
    const payload = parseProbeOutput(output)
    return formatLocationResult({ serial: device.serial, transport: 'adb', payload })
  }

  /**
   * @param {{ serial: string, transport: string, appDeviceId?: string }} device
   * @param {{ fresh: boolean, timeoutMs: number }} options
   */
  async #queryApp(device, { fresh, timeoutMs }) {
    const appDevice = device.appDeviceId
      ? this.controller.appDevices?.find(device.appDeviceId)
      : undefined
    if (!appDevice) {
      throw new Error('The selected APP device is no longer paired or its DSH grant was revoked. Select another device.')
    }
    if (!Array.isArray(appDevice.capabilities) || !appDevice.capabilities.includes(LOCATION_CAPABILITY)) {
      throw new Error(
        'The phone helper app does not support location yet. Update the helper APK and re-pair to grant the "location" capability.',
      )
    }
    if (!Array.isArray(appDevice.scopes) || !appDevice.scopes.includes(LOCATION_SCOPE)) {
      throw new Error(
        'Location in APP connection mode requires the "location" capability. '
        + 'Grant it in DSH Settings → Android devices, accept it on the phone, then retry.',
      )
    }
    let raw
    try {
      raw = await this.controller.appLocation(device.serial, { fresh, timeoutMs })
    } catch (error) {
      const code = error?.code
      if (code === 'location-permission-required') {
        throw new Error(
          'Location permission is not granted to the helper app. Open the DSH helper app on the phone, '
          + 'grant Location access, and retry.',
        )
      }
      if (code === 'missing-scope' || code === 'scope-denied') {
        throw new Error(
          'The phone did not accept the "location" capability. Re-pair with the helper app and enable Location, then retry.',
        )
      }
      if (code === 'timeout') {
        throw new Error('The phone did not answer the location request in time. Check the helper connection and retry.')
      }
      throw new Error(`location request failed: ${cleanMessage(error?.message ?? error)}`)
    }
    const payload = parseLocationPayload(raw)
    return formatLocationResult({ serial: device.serial, transport: 'app', payload })
  }
}

/** @param {unknown} value */
export function clampTimeout(value) {
  if (value === undefined || value === null) return DEFAULT_LOCATION_TIMEOUT_MS
  const number = Number(value)
  if (!Number.isFinite(number)) return DEFAULT_LOCATION_TIMEOUT_MS
  return Math.max(MIN_LOCATION_TIMEOUT_MS, Math.min(MAX_LOCATION_TIMEOUT_MS, Math.round(number)))
}

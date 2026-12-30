/**
 * Host-side notification inbox, validation and notification-triggered
 * automation rules for paired Android APP devices.
 *
 * Notification content is transient remote data: it stays in process memory
 * and is never written to the rules file, state files or logs. Only rule
 * configuration is persisted.
 * @module dsh-android-control/app-notifications
 */

import { createHash, randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export const NOTIFICATIONS_SCOPE = 'notifications'
export const NOTIFICATIONS_CAPABILITY = 'notifications.read'
export const NOTIFICATIONS_LIST_METHOD = 'notifications.read'
export const NOTIFICATION_EVENT_NAME = 'notifications.posted'
export const NOTIFICATION_RULES_FILE = 'app-notification-rules.json'
export const NOTIFICATION_IMAGE_KINDS = Object.freeze(['smallIcon', 'largeIcon', 'picture'])

export const NOTIFICATION_LIMITS = Object.freeze({
  ID_CODE_POINTS: 64,
  PACKAGE_CODE_POINTS: 256,
  APP_LABEL_CODE_POINTS: 100,
  TITLE_CODE_POINTS: 200,
  TEXT_CODE_POINTS: 2000,
  SUBTEXT_CODE_POINTS: 200,
  CATEGORY_CODE_POINTS: 64,
})

export const MAX_RULE_PACKAGES = 20
export const MAX_RULE_TEXT_CODE_POINTS = 200
export const MAX_RULE_NAME_CODE_POINTS = 100
export const MAX_RULE_DESCRIPTION_CODE_POINTS = 500
export const MIN_INTERVAL_SECONDS = 5
export const MAX_INTERVAL_SECONDS = 3600
export const DEFAULT_INTERVAL_SECONDS = 30
export const INBOX_MAX_ENTRIES = 100
export const INBOX_TTL_MS = 15 * 60 * 1000
export const MAX_SEEN_IDS_PER_RULE = 100

const PACKAGE_PATTERN = /^[A-Za-z0-9_.]{1,256}$/
const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/

/** @param {string} value */
function codePointLength(value) {
  return Array.from(value).length
}

/** @param {unknown} value @returns {value is Record<string, any>} */
function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Validate one notification event item from the helper. Returns null for
 * malformed input; callers drop it without failing the device session.
 * @param {unknown} raw
 * @returns {{
 *   id: string, package: string, appLabel: string, title: string, text: string,
 *   subText: string, postedAt: number, ongoing: boolean, clearable: boolean,
 *   category: string, truncated: boolean, contentMayBeRedacted: boolean,
 *   images: string[]
 * } | null}
 */
export function normalizeNotificationItem(raw) {
  if (!isObject(raw)) return null
  const id = raw.id
  if (typeof id !== 'string' || !ID_PATTERN.test(id)) return null
  const packageName = raw.package
  if (typeof packageName !== 'string' || !PACKAGE_PATTERN.test(packageName)) return null
  const fields = {
    appLabel: ['appLabel', NOTIFICATION_LIMITS.APP_LABEL_CODE_POINTS],
    title: ['title', NOTIFICATION_LIMITS.TITLE_CODE_POINTS],
    text: ['text', NOTIFICATION_LIMITS.TEXT_CODE_POINTS],
    subText: ['subText', NOTIFICATION_LIMITS.SUBTEXT_CODE_POINTS],
    category: ['category', NOTIFICATION_LIMITS.CATEGORY_CODE_POINTS],
  }
  const strings = {}
  for (const [name, [key, limit]] of Object.entries(fields)) {
    const value = raw[key]
    if (value === undefined) {
      strings[name] = ''
      continue
    }
    if (typeof value !== 'string' || codePointLength(value) > limit) return null
    strings[name] = value
  }
  const postedAt = raw.postedAt
  if (typeof postedAt !== 'number' || !Number.isFinite(postedAt) || postedAt < 0) return null
  const booleans = ['ongoing', 'clearable', 'truncated', 'contentMayBeRedacted']
  for (const name of booleans) {
    if (raw[name] !== undefined && typeof raw[name] !== 'boolean') return null
  }
  const images = normalizeImageKinds(raw.images)
  if (images === null) return null
  return {
    id,
    package: packageName,
    appLabel: strings.appLabel,
    title: strings.title,
    text: strings.text,
    subText: strings.subText,
    postedAt,
    ongoing: raw.ongoing === true,
    clearable: raw.clearable === true,
    category: strings.category,
    truncated: raw.truncated === true,
    contentMayBeRedacted: raw.contentMayBeRedacted === true,
    images,
  }
}

/** @param {unknown} raw */
function normalizeImageKinds(raw) {
  if (raw === undefined) return []
  if (!Array.isArray(raw) || raw.length > NOTIFICATION_IMAGE_KINDS.length) return null
  const result = []
  for (const kind of raw) {
    if (typeof kind !== 'string' || !NOTIFICATION_IMAGE_KINDS.includes(kind)) return null
    if (!result.includes(kind)) result.push(kind)
  }
  return result
}

/**
 * Validate a rule creation request.
 * @param {unknown} input
 */
export function normalizeRuleInput(input) {
  if (!isObject(input)) throw new Error('notification rule must be an object')
  const deviceId = input.deviceId
  if (typeof deviceId !== 'string' || deviceId.trim() === '' || deviceId.length > 200) {
    throw new Error('deviceId must be a non-empty string')
  }
  const taskId = input.taskId
  if (typeof taskId !== 'string' || taskId.trim() === '' || taskId.length > 200) {
    throw new Error('taskId must be a non-empty schedule task id')
  }
  if (!Array.isArray(input.packages) || input.packages.length === 0) {
    throw new Error('packages must be a non-empty array of package names')
  }
  if (input.packages.length > MAX_RULE_PACKAGES) {
    throw new Error(`packages must contain at most ${MAX_RULE_PACKAGES} package names`)
  }
  const packages = []
  for (const value of input.packages) {
    if (typeof value !== 'string' || !PACKAGE_PATTERN.test(value)) {
      throw new Error('packages must contain valid Android package names')
    }
    if (!packages.includes(value)) packages.push(value)
  }
  const optionalText = (name) => {
    const value = input[name]
    if (value === undefined || value === null) return undefined
    if (typeof value !== 'string') throw new Error(`${name} must be a string`)
    const trimmed = value.trim()
    if (trimmed === '') return undefined
    if (codePointLength(trimmed) > MAX_RULE_TEXT_CODE_POINTS) {
      throw new Error(`${name} must be at most ${MAX_RULE_TEXT_CODE_POINTS} characters`)
    }
    return trimmed
  }
  const titleContains = optionalText('titleContains')
  const textContains = optionalText('textContains')
  const labelText = (name, max) => {
    const value = input[name]
    if (value === undefined || value === null) return ''
    if (typeof value !== 'string') throw new Error(`${name} must be a string`)
    const trimmed = value.trim()
    if (codePointLength(trimmed) > max) throw new Error(`${name} must be at most ${max} characters`)
    return trimmed
  }
  const name = labelText('name', MAX_RULE_NAME_CODE_POINTS)
  const description = labelText('description', MAX_RULE_DESCRIPTION_CODE_POINTS)
  if (input.enabled !== undefined && typeof input.enabled !== 'boolean') {
    throw new Error('enabled must be a boolean')
  }
  const enabled = input.enabled !== false
  const includeOngoing = input.includeOngoing === true
  const includeText = input.includeText !== false
  let minIntervalSeconds = input.minIntervalSeconds ?? DEFAULT_INTERVAL_SECONDS
  if (!Number.isInteger(minIntervalSeconds)
    || minIntervalSeconds < MIN_INTERVAL_SECONDS
    || minIntervalSeconds > MAX_INTERVAL_SECONDS) {
    throw new Error(`minIntervalSeconds must be an integer from ${MIN_INTERVAL_SECONDS} to ${MAX_INTERVAL_SECONDS}`)
  }
  return {
    deviceId: deviceId.trim(),
    taskId: taskId.trim(),
    name,
    description,
    enabled,
    packages,
    ...(titleContains === undefined ? {} : { titleContains }),
    ...(textContains === undefined ? {} : { textContains }),
    includeOngoing,
    includeText,
    minIntervalSeconds,
  }
}

/** @param {ReturnType<typeof normalizeNotificationItem>} item */
function contentHash(item) {
  return createHash('sha256').update(JSON.stringify([
    item.package,
    item.appLabel,
    item.title,
    item.text,
    item.subText,
    item.category,
    item.ongoing,
    item.clearable,
  ])).digest('hex')
}

/** @param {ReturnType<typeof normalizeNotificationItem>} item @param {ReturnType<typeof normalizeRuleInput>} rule */
function matchesRule(item, rule) {
  if (!rule.packages.includes(item.package)) return false
  if (!rule.includeOngoing && item.ongoing) return false
  if (rule.titleContains !== undefined
    && !item.title.toLowerCase().includes(rule.titleContains.toLowerCase())) return false
  if (rule.textContains !== undefined
    && !item.text.toLowerCase().includes(rule.textContains.toLowerCase())) return false
  return true
}

/**
 * Per-device transient inbox plus persisted rules and delivery scheduling.
 */
export class AppNotificationCenter {
  /**
   * @param {{
   *   stateDir: string,
   *   logger?: object,
   *   now?: () => number,
   *   idGenerator?: () => string,
   *   maxEntries?: number,
   *   ttlMs?: number,
   *   retryDelayMs?: number,
   *   maxRetryDelayMs?: number,
   * }} options
   */
  constructor({
    stateDir,
    logger,
    now = () => Date.now(),
    idGenerator = () => `rule-${randomBytes(6).toString('hex')}`,
    maxEntries = INBOX_MAX_ENTRIES,
    ttlMs = INBOX_TTL_MS,
    retryDelayMs = 5000,
    maxRetryDelayMs = 30_000,
  }) {
    if (typeof stateDir !== 'string' || stateDir === '') throw new Error('stateDir is required')
    this.stateDir = stateDir
    this.logger = logger
    this.now = now
    this.idGenerator = idGenerator
    this.maxEntries = maxEntries
    this.ttlMs = ttlMs
    this.retryDelayMs = retryDelayMs
    this.maxRetryDelayMs = maxRetryDelayMs
    this.rulesPath = join(stateDir, NOTIFICATION_RULES_FILE)
    /** @type {Map<string, Array<any>>} */
    this.inboxes = new Map()
    /** @type {Array<any>} */
    this.rules = []
    /** @type {Map<string, any>} */
    this.runtime = new Map()
    /** @type {Map<string, any>} */
    this.devices = new Map()
    /** @type {Map<string, string>} */
    this.packageLabels = new Map()
    this.schedule = null
    this.disposed = false
    this.#loadRules()
  }

  /** @param {any} schedule */
  setSchedule(schedule) {
    this.schedule = schedule ?? null
    if (this.schedule !== null) {
      for (const rule of this.rules) {
        const state = this.#state(rule.id)
        if (state.pending !== null && state.timer === null && !state.inFlight) {
          this.#scheduleFlush(rule, 0, state)
        }
      }
    }
  }

  /** @param {string} deviceId @param {unknown} raw @param {Record<string, unknown>} [deviceInfo] */
  ingest(deviceId, raw, deviceInfo) {
    if (this.disposed || typeof deviceId !== 'string' || deviceId === '') return false
    const item = normalizeNotificationItem(raw)
    if (item === null) return false
    if (isObject(deviceInfo)) {
      const text = name => (typeof deviceInfo[name] === 'string'
        ? deviceInfo[name].slice(0, name === 'name' || name === 'model' || name === 'manufacturer' ? 120 : 40)
        : undefined)
      const name = text('name')
      const model = text('model')
      const manufacturer = text('manufacturer')
      const androidVersion = text('androidVersion')
      const appVersion = text('appVersion')
      this.devices.set(deviceId, {
        id: deviceId,
        ...(name === undefined ? {} : { name }),
        ...(model === undefined ? {} : { model }),
        ...(manufacturer === undefined ? {} : { manufacturer }),
        ...(androidVersion === undefined ? {} : { androidVersion }),
        ...(appVersion === undefined ? {} : { appVersion }),
      })
    }
    if (item.appLabel !== '') this.packageLabels.set(`${deviceId}\0${item.package}`, item.appLabel)
    const now = this.now()
    let inbox = this.inboxes.get(deviceId)
    if (inbox === undefined) {
      inbox = []
      this.inboxes.set(deviceId, inbox)
    }
    this.#prune(inbox, now)
    const existing = inbox.findIndex(entry => entry.id === item.id)
    if (existing >= 0) inbox.splice(existing, 1)
    inbox.push({ ...item, receivedAt: now })
    while (inbox.length > this.maxEntries) inbox.shift()
    for (const rule of this.rules) {
      if (rule.deviceId !== deviceId || rule.enabled === false) continue
      if (!matchesRule(item, rule)) continue
      const state = this.#state(rule.id)
      const hash = contentHash(item)
      if (state.seen.get(item.id) === hash) continue
      state.seen.delete(item.id)
      state.seen.set(item.id, hash)
      while (state.seen.size > MAX_SEEN_IDS_PER_RULE) {
        const first = state.seen.keys().next().value
        state.seen.delete(first)
      }
      state.lastMatchAt = now
      void this.#tryDeliver(rule, item, state)
    }
    return true
  }

  /**
   * @param {string} deviceId
   * @param {{ packages?: string[], includeOngoing?: boolean, limit?: number }} options
   */
  list(deviceId, options = {}) {
    const inbox = this.inboxes.get(deviceId)
    if (inbox === undefined) return []
    this.#prune(inbox, this.now())
    const packages = Array.isArray(options.packages) && options.packages.length > 0
      ? new Set(options.packages)
      : null
    const includeOngoing = options.includeOngoing === true
    const limit = Number.isInteger(options.limit) ? Math.max(1, Math.min(100, options.limit)) : 20
    const result = []
    for (let index = inbox.length - 1; index >= 0 && result.length < limit; index -= 1) {
      const item = inbox[index]
      if (!includeOngoing && item.ongoing) continue
      if (packages !== null && !packages.has(item.package)) continue
      result.push({ ...item, receivedAt: item.receivedAt })
    }
    return result
  }

  /** @param {string} deviceId */
  clearDevice(deviceId) {
    this.inboxes.delete(deviceId)
    this.devices.delete(deviceId)
    for (const rule of this.rules) {
      if (rule.deviceId !== deviceId) continue
      this.#resetRuntime(rule.id)
    }
  }

  listRules() {
    return this.rules.map((rule) => {
      const state = this.#state(rule.id)
      return {
        ...rule,
        runtime: {
          pending: state.pending !== null,
          lastMatchAt: state.lastMatchAt === null ? null : new Date(state.lastMatchAt).toISOString(),
          lastDeliveryAt: state.lastDeliveryAt === null ? null : new Date(state.lastDeliveryAt).toISOString(),
          deliveryCount: state.deliveryCount,
          lastError: state.lastError,
        },
      }
    })
  }

  /** @param {unknown} input */
  createRule(input) {
    const normalized = normalizeRuleInput(input)
    const rule = {
      id: this.idGenerator(),
      ...normalized,
      createdAt: new Date(this.now()).toISOString(),
    }
    this.rules.push(rule)
    try {
      this.#persistRules()
    } catch (error) {
      this.rules.pop()
      throw error
    }
    this.#state(rule.id)
    return rule
  }

  /** @param {string} deviceId @param {string} packageName */
  labelFor(deviceId, packageName) {
    return this.packageLabels.get(`${deviceId}\0${packageName}`) ?? ''
  }

  /**
   * Update metadata/enabled state only. Match conditions and task binding are
   * immutable here; create a new rule to change them.
   * @param {string} id @param {Record<string, unknown>} patch
   */
  updateRule(id, patch) {
    const index = this.rules.findIndex(rule => rule.id === id)
    if (index < 0) return null
    if (!isObject(patch)) throw new Error('rule update must be an object')
    const current = this.rules[index]
    const next = { ...current }
    if (patch.name !== undefined) {
      if (typeof patch.name !== 'string') throw new Error('name must be a string')
      const name = patch.name.trim()
      if (codePointLength(name) > MAX_RULE_NAME_CODE_POINTS) {
        throw new Error(`name must be at most ${MAX_RULE_NAME_CODE_POINTS} characters`)
      }
      next.name = name
    }
    if (patch.description !== undefined) {
      if (typeof patch.description !== 'string') throw new Error('description must be a string')
      const description = patch.description.trim()
      if (codePointLength(description) > MAX_RULE_DESCRIPTION_CODE_POINTS) {
        throw new Error(`description must be at most ${MAX_RULE_DESCRIPTION_CODE_POINTS} characters`)
      }
      next.description = description
    }
    if (patch.enabled !== undefined) {
      if (typeof patch.enabled !== 'boolean') throw new Error('enabled must be a boolean')
      next.enabled = patch.enabled
    }
    this.rules[index] = next
    try {
      this.#persistRules()
    } catch (error) {
      this.rules[index] = current
      throw error
    }
    return next
  }

  /** @param {string} id */
  deleteRule(id) {
    const index = this.rules.findIndex(rule => rule.id === id)
    if (index < 0) return false
    const [removed] = this.rules.splice(index, 1)
    this.#resetRuntime(removed.id)
    try {
      this.#persistRules()
    } catch (error) {
      this.rules.splice(index, 0, removed)
      throw error
    }
    return true
  }

  dispose() {
    this.disposed = true
    for (const state of this.runtime.values()) {
      if (state.timer !== null) clearTimeout(state.timer)
      state.timer = null
    }
    this.runtime.clear()
    this.inboxes.clear()
    this.devices.clear()
    this.packageLabels.clear()
  }

  /** @param {any} rule @param {any} item @param {any} state */
  async #tryDeliver(rule, item, state) {
    if (this.disposed) return
    if (state.inFlight) {
      state.pending = item
      return
    }
    if (this.schedule === null) {
      state.lastError = 'schedule-unavailable'
      return
    }
    const now = this.now()
    const intervalMs = rule.minIntervalSeconds * 1000
    if (state.lastDeliveryAt !== null && now - state.lastDeliveryAt < intervalMs) {
      state.pending = item
      this.#scheduleFlush(rule, intervalMs - (now - state.lastDeliveryAt), state)
      return
    }
    state.inFlight = true
    try {
      await this.schedule.submit(rule.taskId, { text: this.#observation(rule, item, now) })
      state.lastDeliveryAt = this.now()
      state.deliveryCount += 1
      state.lastError = null
      state.retryDelay = this.retryDelayMs
      this.logger?.info?.(`[android-control] notification rule ${rule.id} delivered to schedule task ${rule.taskId}`)
    } catch (error) {
      const code = typeof error?.code === 'string' ? error.code : 'delivery-failed'
      if (code === 'SOURCE_TASK_BUSY') {
        state.pending = item
        const delay = state.retryDelay
        state.retryDelay = Math.min(state.retryDelay * 2, this.maxRetryDelayMs)
        this.#scheduleFlush(rule, delay, state)
      } else {
        state.pending = null
        state.lastError = code
        this.logger?.warn?.(`[android-control] notification rule ${rule.id} delivery failed: ${code}`)
      }
    } finally {
      state.inFlight = false
      if (state.pending !== null && state.timer === null && this.schedule !== null && !this.disposed) {
        const elapsed = state.lastDeliveryAt === null ? intervalMs : this.now() - state.lastDeliveryAt
        this.#scheduleFlush(rule, Math.max(0, intervalMs - elapsed), state)
      }
    }
  }

  /** @param {any} rule @param {number} delayMs @param {any} state */
  #scheduleFlush(rule, delayMs, state) {
    if (this.disposed || state.timer !== null) return
    state.timer = setTimeout(() => {
      state.timer = null
      if (this.disposed) return
      const next = state.pending
      state.pending = null
      if (next !== null) void this.#tryDeliver(rule, next, state)
    }, Math.max(0, Math.floor(delayMs)))
    state.timer.unref?.()
  }

  /** @param {any} rule @param {any} item @param {number} now */
  #observation(rule, item, now) {
    const notification = {
      id: item.id,
      package: item.package,
      appLabel: item.appLabel,
      title: item.title,
      ...(rule.includeText ? { text: item.text, subText: item.subText } : {}),
      postedAt: item.postedAt,
      ongoing: item.ongoing,
      clearable: item.clearable,
      category: item.category,
      truncated: item.truncated,
      contentMayBeRedacted: item.contentMayBeRedacted,
      images: item.images,
    }
    return JSON.stringify({
      source: 'android-control.notification',
      ruleId: rule.id,
      receivedAt: new Date(now).toISOString(),
      deviceId: rule.deviceId,
      device: this.devices.get(rule.deviceId) ?? { id: rule.deviceId },
      notification,
    })
  }

  /** @param {string} id */
  #state(id) {
    let state = this.runtime.get(id)
    if (state === undefined) {
      state = {
        seen: new Map(),
        lastMatchAt: null,
        lastDeliveryAt: null,
        deliveryCount: 0,
        lastError: null,
        pending: null,
        timer: null,
        retryDelay: this.retryDelayMs,
        inFlight: false,
      }
      this.runtime.set(id, state)
    }
    return state
  }

  /** @param {string} id */
  #resetRuntime(id) {
    const state = this.runtime.get(id)
    if (state !== undefined) {
      if (state.timer !== null) clearTimeout(state.timer)
      this.runtime.delete(id)
    }
  }

  /** @param {any[]} inbox @param {number} now */
  #prune(inbox, now) {
    const cutoff = now - this.ttlMs
    while (inbox.length > 0 && inbox[0].receivedAt <= cutoff) inbox.shift()
  }

  #loadRules() {
    if (!existsSync(this.rulesPath)) return
    let parsed
    try {
      parsed = JSON.parse(readFileSync(this.rulesPath, 'utf8'))
    } catch (error) {
      this.logger?.warn?.(`[android-control] notification rules could not be read: ${error?.message ?? error}`)
      return
    }
    if (!isObject(parsed) || parsed.version !== 1 || !Array.isArray(parsed.rules)) {
      this.logger?.warn?.('[android-control] notification rules file has an unsupported format; automation disabled')
      return
    }
    for (const raw of parsed.rules) {
      try {
        const normalized = normalizeRuleInput(raw)
        if (!isObject(raw) || typeof raw.id !== 'string' || raw.id.length === 0 || raw.id.length > 64) {
          throw new Error('invalid rule id')
        }
        this.rules.push({
          id: raw.id,
          ...normalized,
          createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : new Date(this.now()).toISOString(),
        })
      } catch (error) {
        this.logger?.warn?.(`[android-control] skipped invalid notification rule: ${error?.message ?? error}`)
      }
    }
  }

  #persistRules() {
    try {
      mkdirSync(dirname(this.rulesPath), { recursive: true, mode: 0o700 })
      const temp = `${this.rulesPath}.${process.pid}.${Date.now()}.tmp`
      writeFileSync(temp, `${JSON.stringify({ version: 1, rules: this.rules }, null, 2)}\n`, { mode: 0o600 })
      renameSync(temp, this.rulesPath)
      try {
        chmodSync(this.rulesPath, 0o600)
      } catch {
        // Best effort on platforms without POSIX modes.
      }
    } catch (error) {
      this.logger?.warn?.(`[android-control] notification rules could not be saved: ${error?.message ?? error}`)
      throw error
    }
  }
}

export { PACKAGE_PATTERN, ID_PATTERN }

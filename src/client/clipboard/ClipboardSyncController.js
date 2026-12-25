/** React-free clipboard gesture-window state machine shared by the mirror and tests. */

import { CLIPBOARD_COPY_DEFER_MS, CLIPBOARD_POLL_MS, GESTURE_WINDOW_MS } from '../constants.js'

/** Capability check for automatic clipboard access (manual actions still have textarea fallbacks). */
export function clipboardAutoSupport() {
  if (window.isSecureContext !== true) {
    return { supported: false, reason: '自动同步需要 HTTPS 或 localhost 安全上下文' }
  }
  if (typeof navigator.clipboard?.readText !== 'function' || typeof navigator.clipboard?.writeText !== 'function') {
    return { supported: false, reason: '当前浏览器未提供异步剪贴板 API' }
  }
  if (typeof globalThis.crypto?.subtle?.digest !== 'function') {
    return { supported: false, reason: '当前页面无法安全摘要剪贴板内容' }
  }
  return { supported: true, reason: '' }
}

export function clipboardApiUsable() {
  return window.isSecureContext === true
    && typeof navigator.clipboard?.readText === 'function'
    && typeof navigator.clipboard?.writeText === 'function'
}

export async function digestClipboardText(text) {
  const bytes = new TextEncoder().encode(text)
  const hash = await globalThis.crypto.subtle.digest('SHA-256', bytes)
  return Array.from(new Uint8Array(hash), value => value.toString(16).padStart(2, '0')).join('')
}

export function clipboardErrorCode(error) {
  if (typeof error?.body?.code === 'string') return error.body.code
  if (typeof error?.code === 'string') return error.code
  return ''
}

export function clipboardErrorName(error) {
  return typeof error?.name === 'string' ? error.name : ''
}

export function clipboardActionError(error, fallback) {
  const name = clipboardErrorName(error)
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    return '浏览器未允许访问剪贴板，请检查站点权限'
  }
  if (typeof error?.message === 'string' && error.message !== '') return error.message
  return fallback
}

/**
 * Explicitly invoked from the "enable silent sync" click. It may trigger a
 * browser permission prompt once, and the read value is discarded: it is
 * only a permission check and never a transfer.
 */
export async function prepareAutoClipboardAccess() {
  const support = clipboardAutoSupport()
  if (!support.supported) throw new Error(support.reason)
  const permissionState = async (name) => {
    try {
      if (typeof navigator.permissions?.query !== 'function') return 'unknown'
      return (await navigator.permissions.query({ name })).state
    } catch {
      return 'unknown'
    }
  }
  const readState = await permissionState('clipboard-read')
  if (readState === 'denied') throw new Error('浏览器已拒绝读取剪贴板，请检查站点权限')
  const writeState = await permissionState('clipboard-write')
  if (writeState === 'denied') throw new Error('浏览器已拒绝写入剪贴板，请检查站点权限')
  if (readState !== 'granted') {
    // Running inside the enabling click lets Chromium prompt once.
    await navigator.clipboard.readText()
  }
}

/**
 * Browser-only synchronization state machine.
 *
 * Automatic access is limited to a "gesture window" (epoch): a new epoch
 * is only started by a trusted page gesture while the switch is on. The
 * phone is polled only inside that window. Ending an epoch clears the
 * baseline; the first phone observation of the next epoch is never
 * written to the browser, and only fresh copy events are sent to the
 * phone, so content changed while paused is never drained on resume.
 */
export class ClipboardSyncController {
  constructor(deps) {
    this.deps = deps
    this.enabled = false
    this.available = false
    this.serial = null
    this.epoch = null
    this.epochSeq = 0
    this.pollTimer = null
    this.expiryTimer = null
    this.chain = Promise.resolve()
    this.primed = false
    this.phoneDigest = null
    /** Fresh page copies waiting to be read; phone polls must not overwrite them meanwhile. */
    this.copyPending = 0
    this.lastGestureAt = Number.NEGATIVE_INFINITY
    this.view = { phase: 'off', detail: '', lastSyncAt: 0, lastDirection: '' }
  }

  _now() {
    return this.deps.now()
  }

  _emit(patch) {
    this.view = { ...this.view, ...patch }
    this.deps.onState({ ...this.view })
  }

  _phase(phase, detail = '') {
    if (this.view.phase === phase && this.view.detail === detail) return
    this._emit({ phase, detail })
  }

  _foreground() {
    try { return this.deps.isForeground() === true } catch { return false }
  }

  _activation() {
    try { return this.deps.isActivationActive() !== false } catch { return false }
  }

  _withinWindow() {
    return this._now() - this.lastGestureAt < GESTURE_WINDOW_MS
  }

  _clearTimers() {
    if (this.pollTimer !== null) {
      this.deps.clearTimeout(this.pollTimer)
      this.pollTimer = null
    }
    if (this.expiryTimer !== null) {
      this.deps.clearTimeout(this.expiryTimer)
      this.expiryTimer = null
    }
  }

  _stopEpoch(phase, detail) {
    this.epoch = null
    this._clearTimers()
    this.primed = false
    this.phoneDigest = null
    this.copyPending = 0
    if (this.enabled) this._phase(phase, detail)
  }

  _inactiveDetail() {
    if (!this._foreground()) return '页面不在前台，等待新的页面手势'
    if (!this._withinWindow() || !this._activation()) return '手势已过期，等待新的页面手势'
    if (!this.available || this.serial === null) return '镜像未连接'
    return ''
  }

  _canAuto(epoch) {
    return this.enabled && this.epoch === epoch && this.available && this.serial !== null
      && this._foreground() && this._withinWindow() && this._activation()
  }

  _syncErrorDetail(error) {
    const code = clipboardErrorCode(error)
    if (code === 'no_session' || code === 'clipboard_unavailable') return '镜像控制通道不可用，等待新的页面手势'
    if (code === 'device_changed') return '手机已切换，等待新的页面手势'
    if (code === 'clipboard_timeout') return '手机未确认剪贴板写入，等待新的页面手势'
    return '剪贴板同步失败，等待新的页面手势'
  }

  _recordSync(direction) {
    this._emit({ phase: 'active', detail: '', lastSyncAt: this._now(), lastDirection: direction })
  }

  setEnabled(on) {
    const next = on === true
    if (this.enabled === next) return
    this.enabled = next
    if (!next) {
      this.epoch = null
      this._clearTimers()
      this.primed = false
      this.phoneDigest = null
      this.copyPending = 0
      this._phase('off', '')
      return
    }
    this._phase('waiting', this.available ? '等待页面手势' : '镜像未连接')
  }

  setTarget({ serial, available }) {
    const nextSerial = typeof serial === 'string' && serial !== '' ? serial : null
    const nextAvailable = available === true && nextSerial !== null
    const serialChanged = this.serial !== nextSerial
    const changed = serialChanged || this.available !== nextAvailable
    this.serial = nextSerial
    this.available = nextAvailable
    if (!changed) return
    if (this.epoch !== null) {
      this._stopEpoch('waiting', nextAvailable ? '等待新的页面手势' : '镜像未连接')
    } else if (this.enabled) {
      this._phase('waiting', nextAvailable ? '等待页面手势' : '镜像未连接')
    }
    if (serialChanged) this._emit({ lastSyncAt: 0, lastDirection: '' })
  }

  /**
   * @param {boolean} [trusted] true only when called synchronously from a
   * trusted browser input event. A programmatic call may start a window
   * from an already-recorded gesture but must never extend its deadline.
   */
  noteGesture(trusted = false) {
    const now = this._now()
    if (trusted) {
      if (!this.enabled) {
        this.lastGestureAt = now
        return
      }
      if (this.epoch !== null && now - this.lastGestureAt >= GESTURE_WINDOW_MS) {
        this._stopEpoch('waiting', '等待新的页面手势')
      }
      this.lastGestureAt = now
    } else if (!this.enabled) {
      return
    }
    if (this.epoch === null) {
      if (!this.available || this.serial === null || !this._foreground()
        || !this._withinWindow() || !this._activation()) {
        this._phase('waiting', !this.available || this.serial === null ? '镜像未连接' : '等待页面手势')
        return
      }
      this._startEpoch()
      return
    }
    if (trusted) this._armExpiry()
  }

  _startEpoch() {
    const epoch = ++this.epochSeq
    this.epoch = epoch
    this.primed = false
    this.phoneDigest = null
    this.copyPending = 0
    this._phase('active', '')
    this._armExpiry()
    this._schedulePoll(0, epoch)
  }

  _armExpiry() {
    if (this.expiryTimer !== null) {
      this.deps.clearTimeout(this.expiryTimer)
      this.expiryTimer = null
    }
    if (this.epoch === null) return
    const remaining = GESTURE_WINDOW_MS - (this._now() - this.lastGestureAt)
    if (remaining <= 0) {
      this._stopEpoch('waiting', '等待新的页面手势')
      return
    }
    const epoch = this.epoch
    this.expiryTimer = this.deps.setTimeout(() => {
      this.expiryTimer = null
      if (this.epoch === epoch) this._stopEpoch('waiting', '手势已过期，等待新的页面手势')
    }, remaining)
  }

  handleEnvironmentChange() {
    if (!this.enabled || this.epoch === null) return
    if (!this._foreground() || !this._withinWindow() || !this._activation()) {
      this._stopEpoch('waiting', this._inactiveDetail() || '等待新的页面手势')
    }
  }

  _enqueue(task) {
    const run = this.chain.then(task, task)
    this.chain = run.then(() => undefined, () => undefined)
    return run
  }

  _schedulePoll(delay, epoch) {
    if (this.pollTimer !== null) {
      this.deps.clearTimeout(this.pollTimer)
      this.pollTimer = null
    }
    this.pollTimer = this.deps.setTimeout(() => {
      this.pollTimer = null
      if (this.epoch !== epoch) return
      void this._enqueue(() => this._poll(epoch))
    }, delay)
  }

  _scheduleNextPoll(epoch) {
    if (!this._canAuto(epoch)) {
      this._stopEpoch('waiting', this._inactiveDetail() || '等待新的页面手势')
      return
    }
    this._schedulePoll(CLIPBOARD_POLL_MS, epoch)
  }

  _deferForCopy(epoch) {
    if (this.copyPending <= 0) return false
    this._schedulePoll(CLIPBOARD_COPY_DEFER_MS, epoch)
    return true
  }

  async _poll(epoch) {
    if (!this._canAuto(epoch)) {
      if (this.epoch === epoch) this._stopEpoch('waiting', this._inactiveDetail() || '等待新的页面手势')
      return
    }
    if (this._deferForCopy(epoch)) return
    let result
    try {
      result = await this.deps.readPhone(this.serial)
    } catch (error) {
      if (this.epoch !== epoch) return
      if (!this._canAuto(epoch)) {
        this._stopEpoch('waiting', this._inactiveDetail() || '等待新的页面手势')
        return
      }
      const code = clipboardErrorCode(error)
      if (code === 'clipboard_empty' || code === 'clipboard_too_large') {
        this.primed = true
        this.phoneDigest = null
        this._phase('active', code === 'clipboard_too_large' ? '手机剪贴板内容过大或不是纯文本，已跳过' : '')
        this._scheduleNextPoll(epoch)
        return
      }
      this._stopEpoch('waiting', this._syncErrorDetail(error))
      return
    }
    if (this.epoch !== epoch) return
    if (!this._canAuto(epoch)) {
      this._stopEpoch('waiting', this._inactiveDetail() || '等待新的页面手势')
      return
    }
    if (this._deferForCopy(epoch)) return
    const text = typeof result?.text === 'string' ? result.text : ''
    if (text === '') {
      this.primed = true
      this.phoneDigest = null
      this._phase('active', '')
      this._scheduleNextPoll(epoch)
      return
    }
    let digest
    try {
      digest = await this.deps.digest(text)
    } catch {
      if (this.epoch === epoch) this._stopEpoch('waiting', '无法摘要手机剪贴板内容，等待新的页面手势')
      return
    }
    if (this.epoch !== epoch) return
    if (!this._canAuto(epoch)) {
      this._stopEpoch('waiting', this._inactiveDetail() || '等待新的页面手势')
      return
    }
    if (this._deferForCopy(epoch)) return
    if (!this.primed) {
      this.primed = true
      this.phoneDigest = digest
      this._phase('active', '')
      this._scheduleNextPoll(epoch)
      return
    }
    if (digest === this.phoneDigest) {
      this._phase('active', '')
      this._scheduleNextPoll(epoch)
      return
    }
    try {
      await this.deps.writeBrowserText(text)
    } catch (error) {
      if (this.epoch !== epoch) return
      const name = clipboardErrorName(error)
      this._stopEpoch('waiting', name === 'NotAllowedError' || name === 'SecurityError'
        ? '浏览器未允许写入剪贴板，等待新的页面手势'
        : '写入浏览器剪贴板失败，等待新的页面手势')
      return
    }
    if (this.epoch !== epoch) return
    if (!this._canAuto(epoch)) {
      this._stopEpoch('waiting', this._inactiveDetail() || '等待新的页面手势')
      return
    }
    this.phoneDigest = digest
    this._recordSync('phone-to-browser')
    this._scheduleNextPoll(epoch)
  }

  scheduleCopiedTextSync() {
    if (!this.enabled || this.epoch === null) return
    this.copyPending += 1
    const epoch = this.epoch
    this.deps.setTimeout(() => {
      if (this.epoch !== epoch) return
      void this._enqueue(async () => {
        try {
          await this._copyTask(epoch)
        } finally {
          if (this.epoch === epoch) {
            this.copyPending = Math.max(0, this.copyPending - 1)
            if (this.copyPending === 0 && this.pollTimer === null && this._canAuto(epoch)) {
              this._schedulePoll(CLIPBOARD_POLL_MS, epoch)
            }
          }
        }
      })
    }, 0)
  }

  async _copyTask(epoch) {
    if (!this._canAuto(epoch)) {
      if (this.epoch === epoch) this._stopEpoch('waiting', this._inactiveDetail() || '等待新的页面手势')
      return
    }
    let text
    try {
      text = await this.deps.readBrowserText()
    } catch (error) {
      if (this.epoch !== epoch) return
      const name = clipboardErrorName(error)
      this._stopEpoch('waiting', name === 'NotAllowedError' || name === 'SecurityError'
        ? '浏览器未允许读取剪贴板，等待新的页面手势'
        : '读取浏览器剪贴板失败，等待新的页面手势')
      return
    }
    if (this.epoch !== epoch) return
    if (!this._canAuto(epoch)) {
      this._stopEpoch('waiting', this._inactiveDetail() || '等待新的页面手势')
      return
    }
    if (typeof text !== 'string' || text === '') return
    let digest
    try {
      digest = await this.deps.digest(text)
    } catch {
      if (this.epoch === epoch) this._stopEpoch('waiting', '无法摘要浏览器剪贴板内容，等待新的页面手势')
      return
    }
    if (this.epoch !== epoch) return
    if (!this._canAuto(epoch)) {
      this._stopEpoch('waiting', this._inactiveDetail() || '等待新的页面手势')
      return
    }
    if (digest === this.phoneDigest) return
    try {
      await this.deps.writePhone(this.serial, text)
    } catch (error) {
      if (this.epoch !== epoch) return
      this._stopEpoch('waiting', this._syncErrorDetail(error))
      return
    }
    if (this.epoch !== epoch) return
    if (!this._canAuto(epoch)) {
      this._stopEpoch('waiting', this._inactiveDetail() || '等待新的页面手势')
      return
    }
    this.primed = true
    this.phoneDigest = digest
    this._recordSync('browser-to-phone')
  }

  async prepareEnable() {
    await this.deps.prepareAccess()
  }

  manualReadPhone() {
    return this._enqueue(async () => {
      if (this.serial === null) throw new Error('镜像未连接')
      const result = await this.deps.readPhone(this.serial)
      const text = typeof result?.text === 'string' ? result.text : ''
      if (text === '') throw new Error('手机剪贴板为空或不是纯文本')
      try {
        this.phoneDigest = await this.deps.digest(text)
        this.primed = true
      } catch {
        // Manual sync must still work in insecure contexts without Web Crypto.
      }
      return text
    })
  }

  manualWritePhone(text) {
    return this._enqueue(async () => {
      if (this.serial === null) throw new Error('镜像未连接')
      await this.deps.writePhone(this.serial, text)
      try {
        this.phoneDigest = await this.deps.digest(text)
        this.primed = true
      } catch {
        // The write already succeeded; the next automatic epoch re-baselines.
      }
    })
  }
}

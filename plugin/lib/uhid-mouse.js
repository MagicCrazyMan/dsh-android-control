/**
 * UHID virtual mouse with absolute-coordinate mapping.
 *
 * Android's CursorInputMapper applies pointer acceleration based on a
 * per-device VelocityTracker, and clears the tracker after 40 ms without
 * movement. A UHID mouse only reports relative motion, so mapping browser
 * coordinates exactly means sending one report only after each device has
 * been idle long enough that Android treats it as a fresh single sample
 * (scale 1). We therefore register a small pool of identical 16-bit
 * relative-motion mouse devices and rotate hover moves across them (50 Hz
 * with a 100 ms gap per device), while a separate button device carries
 * clicks and drags. Drag moves are rate-limited to 50 ms so the same device
 * also stays unaccelerated. If Android ever accelerates a report anyway,
 * tracking can drift; a new display geometry (rotation) recalibrates by
 * clamping the pointer to the top-left corner.
 *
 * The 16-bit report descriptor is required because a screen-sized jump does
 * not fit in the 8-bit ±127 report used by scrcpy's regular UHID mouse.
 * @module dsh-android-control/uhid-mouse
 */

/** Number of hover devices rotated to keep every device idle > 40 ms. */
const HOVER_DEVICE_COUNT = 6
const BUTTON_DEVICE_ID = HOVER_DEVICE_COUNT + 1
/** Wait for Android's InputReader to notice freshly created UHID devices. */
const REGISTRATION_WAIT_MS = 260
/** Minimum gap between any two hover reports. */
const HOVER_INTERVAL_MS = 16
/** Android's VelocityTracker resets after 40 ms without movement. */
const DEVICE_IDLE_MS = 50
/** Drag reports on the button device must also stay unaccelerated. */
const BUTTON_MOVE_INTERVAL_MS = 50
const MAX_DELTA = 32767
const REPORT_SIZE = 7

/**
 * Mouse report descriptor: 5 buttons + 3-bit padding, 16-bit relative X/Y,
 * 8-bit wheel, 8-bit AC Pan (horizontal scroll).
 */
export const UHID_MOUSE_REPORT_DESC = Buffer.from([
  0x05, 0x01, 0x09, 0x02, 0xA1, 0x01, 0x09, 0x01, 0xA1, 0x00,
  0x05, 0x09, 0x19, 0x01, 0x29, 0x05, 0x15, 0x00, 0x25, 0x01,
  0x95, 0x05, 0x75, 0x01, 0x81, 0x02, 0x95, 0x01, 0x75, 0x03, 0x81, 0x01,
  0x05, 0x01, 0x09, 0x30, 0x09, 0x31,
  0x16, 0x01, 0x80, 0x26, 0xFF, 0x7F,
  0x75, 0x10, 0x95, 0x02, 0x81, 0x06,
  0x09, 0x38, 0x15, 0x81, 0x25, 0x7F, 0x75, 0x08, 0x95, 0x01, 0x81, 0x06,
  0x05, 0x0C, 0x0A, 0x38, 0x02, 0x15, 0x81, 0x25, 0x7F, 0x75, 0x08, 0x95, 0x01, 0x81, 0x06,
  0xC0, 0xC0,
])

const BUTTON_BITS = Object.freeze({ left: 1, right: 2, middle: 4 })

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value))
}

function clampDelta(value) {
  const number = Math.round(Number(value) || 0)
  return clamp(number, -MAX_DELTA, MAX_DELTA)
}

function stateError(message) {
  const error = new Error(message)
  error.status = 409
  return error
}

function mouseReport(dx, dy, buttons = 0, wheel = 0, pan = 0) {
  const report = Buffer.alloc(REPORT_SIZE)
  report.writeUInt8(buttons & 0x1f, 0)
  report.writeInt16LE(clampDelta(dx), 1)
  report.writeInt16LE(clampDelta(dy), 3)
  report.writeInt8(clamp(Math.round(Number(wheel) || 0), -127, 127), 5)
  report.writeInt8(clamp(Math.round(Number(pan) || 0), -127, 127), 6)
  return report
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

export class UhidMouse {
  /**
   * @param {{
   *   control: import('./control.js').ScrcpyControl,
   *   getDisplaySize: () => { width: number, height: number },
   *   logger?: object,
   *   diag?: (record: object) => void,
   *   registrationWaitMs?: number,
   * }} options
   */
  constructor(options) {
    this.control = options.control
    this.getDisplaySize = options.getDisplaySize
    this.logger = options.logger
    this.diag = options.diag ?? (() => {})
    this.registrationWaitMs = Math.max(0, Number(options.registrationWaitMs ?? REGISTRATION_WAIT_MS) || 0)
    this.hoverIds = Array.from({ length: HOVER_DEVICE_COUNT }, (_, index) => index + 1)
    this.buttonId = BUTTON_DEVICE_ID
    this.enabled = false
    this.display = null
    this.cursor = { x: 0, y: 0 }
    this.buttons = 0
    this.hoverTarget = null
    this.hoverTimer = null
    this.hoverIndex = 0
    this.hoverLastSent = new Map()
    this.lastHoverSentAt = 0
    this.dragTarget = null
    this.dragTimer = null
    this.lastButtonMoveAt = 0
  }

  /**
   * Register the UHID devices and clamp the pointer to a known (0,0) origin.
   */
  async enable() {
    if (this.enabled) return
    if (!this.control?.ready) throw new Error('scrcpy control channel is not available')
    for (const id of [...this.hoverIds, this.buttonId]) {
      this.control.uhidCreate(id, `dsh-mouse-${id}`, UHID_MOUSE_REPORT_DESC)
    }
    if (this.registrationWaitMs > 0) await sleep(this.registrationWaitMs)
    if (!this.control?.ready) throw new Error('scrcpy control channel closed while creating the UHID mouse')
    this.hoverLastSent.clear()
    this.hoverIndex = 0
    this.lastHoverSentAt = 0
    this.lastButtonMoveAt = 0
    this.cursor = { x: 0, y: 0 }
    this.buttons = 0
    this.display = null
    this.enabled = true
    try {
      // #syncDisplay sees display === null, registers the current geometry and
      // sends the clamping report (a huge negative delta always clamps to 0,0).
      await this.#syncDisplay()
    } catch (error) {
      this.enabled = false
      throw error
    }
    this.diag({ event: 'uhid-mouse-enable', display: this.display })
  }

  /** Lift held buttons, clear timers, and remove the UHID devices. */
  disable() {
    this.release()
    if (this.enabled && this.control?.ready) {
      for (const id of [...this.hoverIds, this.buttonId]) {
        try {
          this.control.uhidDestroy(id)
        } catch {
          // Control channel closed; the server removes the devices on exit.
        }
      }
    }
    this.enabled = false
    this.display = null
    this.cursor = { x: 0, y: 0 }
    this.buttons = 0
    this.hoverLastSent.clear()
    this.hoverIndex = 0
    this.lastHoverSentAt = 0
    this.lastButtonMoveAt = 0
    this.diag({ event: 'uhid-mouse-disable' })
  }

  /** @param {number} normalizedX @param {number} normalizedY */
  async hoverTo(normalizedX, normalizedY) {
    if (!this.enabled || !this.#ready()) return
    await this.#syncDisplay()
    if (!this.#ready() || this.buttons !== 0) return
    this.hoverTarget = this.#target(normalizedX, normalizedY)
    if (this.hoverTimer === null) this.#pumpHover()
  }

  /**
   * Press a mouse button at a target position. The cursor is first moved with
   * a hover device (which is idle by rotation), then the button device reports
   * only the button transition.
   * @param {number} normalizedX @param {number} normalizedY
   * @param {'left'|'right'|'middle'} [button]
   */
  async down(normalizedX, normalizedY, button = 'left') {
    const bit = this.#buttonBit(button)
    if (!this.enabled || !this.#ready()) throw stateError('UHID mouse is not ready')
    if ((this.buttons & bit) !== 0) throw stateError('mouse button is already down')
    await this.#syncDisplay()
    if (!this.#ready()) throw stateError('UHID mouse is not ready')
    if ((this.buttons & bit) !== 0) throw stateError('mouse button is already down')
    const target = this.#target(normalizedX, normalizedY)
    if (!(await this.#hoverExact(target))) throw stateError('could not position the UHID mouse')
    this.buttons |= bit
    this.dragTarget = null
    if (!this.#sendButtonReport(0, 0, this.buttons)) {
      this.buttons &= ~bit
      throw stateError('could not write the UHID mouse report')
    }
    this.diag({ event: 'uhid-mouse-down', button, x: target.x, y: target.y })
  }

  /**
   * Move the pointer. Without a held button this behaves like hover; with a
   * button held it becomes a drag on the button device, throttled to 50 ms so
   * Android does not accelerate the relative motion.
   * @param {number} normalizedX @param {number} normalizedY
   */
  async move(normalizedX, normalizedY) {
    if (!this.enabled || !this.#ready()) return
    await this.#syncDisplay()
    if (!this.#ready()) return
    const target = this.#target(normalizedX, normalizedY)
    if (this.buttons === 0) {
      this.hoverTarget = target
      if (this.hoverTimer === null) this.#pumpHover()
      return
    }
    this.dragTarget = target
    if (this.dragTimer === null) this.#pumpDrag()
  }

  /**
   * Release one button. The final target is applied with the button still
   * held (respecting the 50 ms drag interval) before the release report.
   * @param {number} [normalizedX] @param {number} [normalizedY]
   * @param {'left'|'right'|'middle'} [button]
   */
  async up(normalizedX, normalizedY, button = 'left') {
    const bit = this.#buttonBit(button)
    if (!this.enabled || !this.#ready()) throw stateError('UHID mouse is not ready')
    if ((this.buttons & bit) === 0) throw stateError('mouse button is not down')
    await this.#syncDisplay()
    if (!this.#ready()) throw stateError('UHID mouse is not ready')
    if ((this.buttons & bit) === 0) throw stateError('mouse button is not down')
    this.#clearDragTimer()
    this.dragTarget = null
    const hasPoint = typeof normalizedX === 'number' && Number.isFinite(normalizedX)
      && typeof normalizedY === 'number' && Number.isFinite(normalizedY)
    const target = hasPoint ? this.#target(normalizedX, normalizedY) : { ...this.cursor }
    const dx = target.x - this.cursor.x
    const dy = target.y - this.cursor.y
    if (dx !== 0 || dy !== 0) {
      const wait = BUTTON_MOVE_INTERVAL_MS - (Date.now() - this.lastButtonMoveAt)
      if (wait > 0) await sleep(wait)
      if (!this.#ready()) throw stateError('UHID mouse is not ready')
      if (!this.#sendButtonReport(dx, dy, this.buttons)) throw stateError('could not write the UHID mouse report')
    }
    this.buttons &= ~bit
    if (!this.#sendButtonReport(0, 0, this.buttons)) throw stateError('could not write the UHID mouse report')
    this.diag({ event: 'uhid-mouse-up', button, x: target.x, y: target.y })
  }

  /** Lift every held button and drop pending motion (cancel/blur/cleanup). */
  release() {
    this.#clearHoverTimer()
    this.#clearDragTimer()
    this.hoverTarget = null
    this.dragTarget = null
    if (!this.enabled) {
      this.buttons = 0
      return
    }
    if (this.buttons !== 0) {
      this.buttons = 0
      if (this.#ready()) this.#sendButtonReport(0, 0, 0)
    }
  }

  #ready() {
    return this.enabled && this.control !== null && this.control !== undefined && this.control.ready === true
  }

  #readDisplay() {
    let size = null
    try {
      size = this.getDisplaySize()
    } catch {
      size = null
    }
    const width = Math.round(Number(size?.width))
    const height = Math.round(Number(size?.height))
    if (Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0) {
      return { width, height }
    }
    return { width: 1080, height: 2400 }
  }

  async #syncDisplay() {
    if (!this.#ready()) return
    const next = this.#readDisplay()
    if (this.display !== null && next.width === this.display.width && next.height === this.display.height) return
    const changed = this.display !== null
    this.#clearTimers()
    this.hoverTarget = null
    this.dragTarget = null
    if (this.buttons !== 0) {
      this.buttons = 0
      this.#sendButtonReport(0, 0, 0)
    }
    const index = this.hoverIndex
    const id = this.hoverIds[index]
    try {
      this.control.uhidInput(id, mouseReport(-MAX_DELTA, -MAX_DELTA, 0))
      const now = Date.now()
      this.hoverLastSent.set(id, now)
      this.lastHoverSentAt = now
      this.hoverIndex = (index + 1) % this.hoverIds.length
    } catch {
      // #ready() was checked above; a concurrent close is handled on the next call.
    }
    this.cursor = { x: 0, y: 0 }
    this.display = next
    this.lastButtonMoveAt = 0
    if (changed) {
      // Let every VelocityTracker reset before the next exact move.
      await sleep(DEVICE_IDLE_MS + 5)
    }
  }

  #target(normalizedX, normalizedY) {
    const display = this.display ?? this.#readDisplay()
    return {
      x: Math.round(clamp(Number(normalizedX) || 0, 0, 1) * (display.width - 1)),
      y: Math.round(clamp(Number(normalizedY) || 0, 0, 1) * (display.height - 1)),
    }
  }

  #buttonBit(button) {
    if (button !== 'left' && button !== 'right' && button !== 'middle') {
      throw new Error(`unknown mouse button "${String(button)}"`)
    }
    return BUTTON_BITS[button]
  }

  /**
   * Pick the next hover device that has been idle long enough for Android to
   * treat its next report as a fresh sample. Returns the shortest wait when
   * every device was used recently.
   * @param {number} at
   */
  #pickIdleHover(at) {
    let best = null
    for (let offset = 0; offset < this.hoverIds.length; offset += 1) {
      const index = (this.hoverIndex + offset) % this.hoverIds.length
      const id = this.hoverIds[index]
      const last = this.hoverLastSent.get(id) ?? 0
      const wait = Math.max(0, DEVICE_IDLE_MS - (at - last))
      if (wait === 0) return { id, index, wait: 0 }
      if (best === null || wait < best.wait) best = { id, index, wait }
    }
    return best ?? { id: this.hoverIds[this.hoverIndex], index: this.hoverIndex, wait: DEVICE_IDLE_MS }
  }

  #sendHover(id, index, dx, dy) {
    if (!this.#ready()) return false
    try {
      this.control.uhidInput(id, mouseReport(dx, dy, 0))
    } catch (error) {
      this.#writeFailed(error)
      return false
    }
    const now = Date.now()
    this.hoverLastSent.set(id, now)
    this.lastHoverSentAt = now
    this.hoverIndex = (index + 1) % this.hoverIds.length
    this.cursor = {
      x: clamp(this.cursor.x + dx, 0, this.display.width - 1),
      y: clamp(this.cursor.y + dy, 0, this.display.height - 1),
    }
    return true
  }

  #pumpHover() {
    if (this.hoverTimer !== null) return
    if (!this.#ready() || this.buttons !== 0 || this.hoverTarget === null) return
    const target = this.hoverTarget
    const dx = target.x - this.cursor.x
    const dy = target.y - this.cursor.y
    if (dx === 0 && dy === 0) {
      this.hoverTarget = null
      return
    }
    const now = Date.now()
    const waitGlobal = Math.max(0, HOVER_INTERVAL_MS - (now - this.lastHoverSentAt))
    const pick = this.#pickIdleHover(now + waitGlobal)
    const wait = Math.max(waitGlobal, pick.wait)
    if (wait > 0) {
      this.hoverTimer = setTimeout(() => {
        this.hoverTimer = null
        this.#pumpHover()
      }, wait)
      this.hoverTimer.unref?.()
      return
    }
    if (this.#sendHover(pick.id, pick.index, dx, dy)) this.hoverTarget = null
  }

  /** Move exactly to a target using an idle hover device, waiting if needed. */
  async #hoverExact(target) {
    if (!this.#ready()) return false
    if (target.x === this.cursor.x && target.y === this.cursor.y) return true
    this.#clearHoverTimer()
    this.hoverTarget = null
    for (let attempt = 0; attempt < 4; attempt += 1) {
      if (!this.#ready()) return false
      const now = Date.now()
      const waitGlobal = Math.max(0, HOVER_INTERVAL_MS - (now - this.lastHoverSentAt))
      const pick = this.#pickIdleHover(now + waitGlobal)
      const wait = Math.max(waitGlobal, pick.wait)
      if (wait > 0) {
        await sleep(wait)
        continue
      }
      const dx = target.x - this.cursor.x
      const dy = target.y - this.cursor.y
      if (dx === 0 && dy === 0) return true
      return this.#sendHover(pick.id, pick.index, dx, dy)
    }
    return false
  }

  #sendButtonReport(dx, dy, buttons) {
    if (!this.#ready()) return false
    try {
      this.control.uhidInput(this.buttonId, mouseReport(dx, dy, buttons))
    } catch (error) {
      this.#writeFailed(error)
      return false
    }
    if (dx !== 0 || dy !== 0) {
      this.cursor = {
        x: clamp(this.cursor.x + dx, 0, this.display.width - 1),
        y: clamp(this.cursor.y + dy, 0, this.display.height - 1),
      }
      this.lastButtonMoveAt = Date.now()
    }
    return true
  }

  #pumpDrag() {
    this.dragTimer = null
    if (!this.#ready() || this.buttons === 0 || this.dragTarget === null) return
    const target = this.dragTarget
    const dx = target.x - this.cursor.x
    const dy = target.y - this.cursor.y
    if (dx === 0 && dy === 0) {
      this.dragTarget = null
      return
    }
    const now = Date.now()
    const wait = BUTTON_MOVE_INTERVAL_MS - (now - this.lastButtonMoveAt)
    if (wait > 0) {
      this.dragTimer = setTimeout(() => {
        this.dragTimer = null
        this.#pumpDrag()
      }, wait)
      this.dragTimer.unref?.()
      return
    }
    if (this.#sendButtonReport(dx, dy, this.buttons)) this.dragTarget = null
  }

  #writeFailed(error) {
    this.logger?.warn?.(`[android-control] UHID mouse write failed: ${String(error?.message ?? error)}`)
    this.#clearTimers()
    this.hoverTarget = null
    this.dragTarget = null
  }

  #clearHoverTimer() {
    if (this.hoverTimer !== null) {
      clearTimeout(this.hoverTimer)
      this.hoverTimer = null
    }
  }

  #clearDragTimer() {
    if (this.dragTimer !== null) {
      clearTimeout(this.dragTimer)
      this.dragTimer = null
    }
  }

  #clearTimers() {
    this.#clearHoverTimer()
    this.#clearDragTimer()
  }
}

export { HOVER_DEVICE_COUNT, BUTTON_DEVICE_ID }

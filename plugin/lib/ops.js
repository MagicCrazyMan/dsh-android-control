/**
 * Transport-neutral panel operations.
 *
 * Every HTTP route and WebSocket `op` calls into this module so validation,
 * locking, scrcpy/adb fallback and response shapes stay identical regardless
 * of the transport. Failures throw {@link OpError} (status + optional extra
 * payload fields); callers turn them into JSON error responses.
 * @module dsh-android-control/ops
 */

import { ADB_KEYBOARD_IME, ADB_KEYBOARD_PACKAGE, KEY_CODES } from './device.js'
import { computeTextDelta } from './input.js'
import { CLIPBOARD_TEXT_MAX_BYTES } from './control.js'
import { UhidMouse } from './uhid-mouse.js'

/** @param {number} ms */
function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/** Error carrying an HTTP-like status code and extra response fields. */
export class OpError extends Error {
  /**
   * @param {number} status
   * @param {string} message
   * @param {Record<string, unknown>} [extra]
   */
  constructor(status, message, extra = {}) {
    super(message)
    this.name = 'OpError'
    this.status = status
    this.extra = extra
  }
}

/** Android KeyEvent metaState bits for each semantic modifier. */
const MODIFIER_META = {
  shift: 0x1 | 0x40,
  ctrl: 0x1000 | 0x2000,
  alt: 0x2 | 0x10,
  meta: 0x10000 | 0x20000,
}
/** Physical left modifier keycodes for the adb `input keycombination` fallback. */
const MODIFIER_KEYCODES = {
  shift: 59,
  ctrl: 113,
  alt: 57,
  meta: 117,
}
/** Keys that do not change text or focus; they keep the input session valid. */
const SAFE_KEYCODES = new Set([
  19, 20, 21, 22, // arrows
  92, 93, // PageUp / PageDown
  115, 116, 120, 121, 122, 123, 143, // CapsLock, ScrollLock, SysRq, Break, Home, End, NumLock
  131, 132, 133, 134, 135, 136, 137, 138, 139, 140, 141, 142, // F1-F12
])
/** The panel's saved IME string is passed back to `ime set`; keep it shell-safe. */
const SAFE_IME = /^[A-Za-z0-9_./-]+$/
/**
 * Normalize a `fieldId=` value from dumpsys input_method. Real devices print
 * it in decimal while some ROMs/tests use `0x` hex; zero means "no id" and
 * must stay empty so callers fall back to the served view name.
 * @param {string|undefined} value
 */
function normalizeImeFieldId(value) {
  if (typeof value !== 'string') return ''
  const raw = value.trim()
  let parsed
  if (/^0x[0-9a-f]+$/i.test(raw)) parsed = BigInt(`0x${raw.slice(2)}`)
  else if (/^[0-9]+$/.test(raw)) parsed = BigInt(raw)
  else return ''
  return parsed === 0n ? '' : `0x${parsed.toString(16)}`
}
/** Raw multi-pointer batches accepted by the panel WebSocket. */
const TOUCH_ACTIONS = new Set(['down', 'move', 'up'])
const MAX_TOUCH_EVENTS = 32
/** Mouse gestures accepted by the panel WebSocket. */
const MOUSE_ACTIONS = new Set(['enable', 'disable', 'hover', 'move', 'down', 'up', 'release'])
const MOUSE_BUTTONS = new Set(['left', 'right', 'middle'])

/**
 * Validate semantic modifier names and return them in a stable order.
 * @param {unknown} value
 * @returns {string[]}
 */
function parseModifiers(value) {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) throw new OpError(400, 'modifiers must be an array')
  const result = []
  for (const item of value) {
    if (typeof item !== 'string' || MODIFIER_META[item] === undefined) {
      throw new OpError(400, `unknown modifier "${String(item)}"`)
    }
    if (!result.includes(item)) result.push(item)
  }
  return result
}

/** @param {string[]} modifiers */
function metaStateFor(modifiers) {
  let state = 0
  for (const modifier of modifiers) state |= MODIFIER_META[modifier]
  return state
}

/** @param {unknown} value */
function clamp01(value) {
  return Math.min(1, Math.max(0, Number(value) || 0))
}

/**
 * Map a panel coordinate (normalized 0..1, or legacy frame pixels) to device pixels.
 * @param {{ deviceWidth: number, deviceHeight: number, width: number, height: number }} frame
 * @param {number} x
 * @param {number} y
 * @param {boolean} normalized
 * @returns {{ x: number, y: number }}
 */
function devicePoint(frame, x, y, normalized) {
  const clamp = (value, max) => Math.min(max, Math.max(0, value))
  return normalized
    ? {
        x: Math.round(clamp(x, 1) * (frame.deviceWidth - 1)),
        y: Math.round(clamp(y, 1) * (frame.deviceHeight - 1)),
      }
    : {
        x: Math.round(clamp((x * frame.deviceWidth) / frame.width, frame.deviceWidth - 1)),
        y: Math.round(clamp((y * frame.deviceHeight) / frame.height, frame.deviceHeight - 1)),
      }
}

/**
 * WebSocket dispatch lanes. Operations in the same lane run strictly in
 * receive order; different lanes run independently so a slow field/IME query
 * never blocks pointer/key input.
 */
export const OP_LANES = {
  key: 'input',
  tap: 'input',
  swipe: 'input',
  scroll: 'input',
  mouse: 'input',
  hold: 'input',
  move: 'input',
  release: 'input',
  touch: 'input',
  drag: 'input',
  wake: 'input',
  text: 'text',
  input: 'text',
  'clipboard.read': 'clipboard',
  'clipboard.write': 'clipboard',
}

/**
 * Build the panel operation table for one install scope.
 * @param {{
 *   controller: import('./device.js').AndroidController,
 *   scrcpy: import('./scrcpy.js').ScrcpyStream,
 *   inputSessions: import('./input.js').InputSessionStore,
 *   hub: import('./live.js').MirrorHub,
 *   fieldHelper: import('./field-helper.js').FieldHelperClient,
 *   logger?: object,
 * }} deps
 */
export function createOps({ controller, scrcpy, inputSessions, hub, fieldHelper, logger }) {
  /** serial -> original IME saved while the virtual keyboard window is open */
  const imeBackups = new Map()
  let imeCache = null
  let secureCache = null
  /** Active panel mouse backend: { control, mode: 'uhid'|'sdk', uhid } */
  let mouseBackend = null
  /** Cached /dev/uhid access probe per adb serial. */
  let uhidProbe = null

  /**
   * Apply one integral text edit. With the scrcpy control channel available
   * and an ASCII insertion, all backspaces/text/Enter stay inside one
   * control-queue task; otherwise the whole edit runs inside one adb
   * or APP exclusive section. Callers serialize edits through inputSessions.run().
   * @param {{ backspaces?: number, text?: string, submit?: boolean, ensureEnd?: boolean, fullText?: string }} edit
   * @returns {Promise<'scrcpy'|'adb'|'app'>}
   */
  const applyTextEdit = async (edit = {}) => {
    const backspaces = Math.max(0, Math.floor(Number(edit.backspaces) || 0))
    const text = String(edit.text ?? '')
    const submit = edit.submit === true
    const ensureEnd = edit.ensureEnd === true
    const fullText = typeof edit.fullText === 'string' ? edit.fullText : null
    const asciiOnly = /^[\x20-\x7E\n]*$/.test(text)
    const control = scrcpy.control
    if (control !== null && control.ready && asciiOnly) {
      await control.applyTextEdit({ backspaces, text, submit, moveEnd: ensureEnd })
      return 'scrcpy'
    }
    let via = 'adb'
    await controller.exclusive(async () => {
      const device = await controller.resolve()
      await controller.ensureAwake(device.serial)
      if (device.transport === 'app') {
        const canSetText = controller.appCapability(device.serial, 'ui.field.setText').available
        const canReadField = controller.appCapability(device.serial, 'ui.field').available
        if (canSetText && canReadField) {
          let target = fullText
          if (target === null) {
            const current = await controller.focusedFieldText(device.serial)
            if (current.found === true && current.masked !== true) {
              const chars = Array.from(String(current.text ?? ''))
              target = chars.slice(0, Math.max(0, chars.length - backspaces)).join('') + text
            }
          }
          if (target !== null) {
            await controller.appSetFocusedText(device.serial, target, {
              selectionStart: target.length,
              selectionEnd: target.length,
            })
            if (submit) {
              const imeAction = controller.appCapability(device.serial, 'ui.field.imeAction')
              if (imeAction.available) {
                try {
                  await controller.appImeAction(device.serial)
                } catch (error) {
                  if (!controller.appCapability(device.serial, 'input.key').available) throw error
                  await controller.inputKey(device.serial, 66, 1)
                }
              } else if (controller.appCapability(device.serial, 'input.key').available) {
                await controller.inputKey(device.serial, 66, 1)
              } else {
                throw new Error('当前 APP 设备无法提交输入：需要无障碍输入法动作或 Shizuku 按键支持')
              }
            }
            via = 'app'
            return
          }
        }
        if (ensureEnd) await controller.inputKey(device.serial, 123, 1)
        let remaining = backspaces
        while (remaining > 0) {
          const count = Math.min(remaining, 100)
          await controller.inputKey(device.serial, 67, count)
          remaining -= count
        }
        if (text !== '') await controller.inputText(device.serial, text)
        if (submit) await controller.inputKey(device.serial, 66, 1)
        via = 'app'
        return
      }
      if (ensureEnd) await controller.shell(device.serial, 'input keyevent 123')
      let remaining = backspaces
      while (remaining > 0) {
        const count = Math.min(remaining, 100)
        await controller.shell(device.serial, `input keyevent ${Array.from({ length: count }, () => '67').join(' ')}`)
        remaining -= count
      }
      if (text !== '') await controller.inputText(device.serial, text)
      if (submit) await controller.shell(device.serial, 'input keyevent 66')
    })
    return via
  }

  /**
   * Inject one Android keycode with modifiers/repeat. Shared by the HTTP
   * `/android/key` route and the persistent WebSocket channel.
   * @param {Record<string, unknown>} [body]
   */
  const key = async (body = {}) => {
    let keycode
    if (typeof body?.keycode === 'number') {
      keycode = body.keycode
    } else if (typeof body?.key === 'string') {
      const name = body.key.toLowerCase()
      keycode = /^\d+$/.test(name) ? Number(name) : KEY_CODES[name]
    }
    if (!Number.isInteger(keycode) || keycode <= 0 || keycode > 400) {
      throw new OpError(400, 'valid keycode (1-400) or key name required')
    }
    const modifiers = parseModifiers(body.modifiers)
    const repeat = Math.max(1, Math.min(20, Math.round(Number(body.repeat) || 1)))
    const metaState = metaStateFor(modifiers)
    // Modifier combinations and editing/navigation/focus keys may change
    // the text field; invalidate the cached baseline so the next panel
    // edit re-reads it. Pure cursor/function keys keep the baseline.
    const invalidated = !(modifiers.length === 0 && SAFE_KEYCODES.has(keycode))
    const startedAt = Date.now()
    const resolved = await controller.resolve()
    const serial = resolved.serial
    if (invalidated) inputSessions.invalidate(serial)
    const control = scrcpy.control
    let via
    if (control !== null && control.ready) {
      await control.keyWithMeta(keycode, metaState, repeat)
      via = 'scrcpy'
    } else {
      await controller.exclusive(async () => {
        const device = await controller.resolve()
        await controller.ensureAwake(device.serial)
        if (device.transport === 'app' && modifiers.length > 0) {
          throw new OpError(409, 'modifier key combinations are not supported on APP devices yet')
        }
        if (modifiers.length === 0) {
          const codes = Array.from({ length: repeat }, () => String(keycode)).join(' ')
          if (device.transport === 'app') await controller.inputKey(device.serial, keycode, repeat)
          else await controller.shell(device.serial, `input keyevent ${codes}`)
        } else {
          const modKeys = modifiers.map(name => MODIFIER_KEYCODES[name]).join(' ')
          for (let index = 0; index < repeat; index += 1) {
            await controller.shell(device.serial, `input keycombination -t 50 ${modKeys} ${keycode}`)
          }
        }
      })
      via = resolved.transport === 'app' ? 'app' : 'adb'
    }
    return {
      ok: true,
      via,
      keycode,
      metaState,
      modifiers,
      repeat,
      invalidated,
      latencyMs: Date.now() - startedAt,
    }
  }

  /** @param {Record<string, unknown>} [body] */
  const tap = async (body = {}) => {
    const x = Number(body.x)
    const y = Number(body.y)
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      throw new OpError(400, 'x and y must be numbers')
    }
    // The panel sends normalized 0..1 coordinates; the video is a scaled
    // capture of the whole display, so only the device size is needed.
    // (The H.264 stream does not populate the MJPEG hub, hence no frame.)
    const normalized = body.normalized === true
    const frame = hub.lastFrame
    if (!normalized && !frame) throw new OpError(409, 'no mirror frame yet')
    const requestStartedAt = Date.now()
    const holdMs = Math.max(0, Math.min(5000, Number(body.holdMs) || 0))
    const longPress = holdMs >= 250
    const control = scrcpy.control
    if (normalized && control !== null && control.ready) {
      try {
        if (longPress) await control.longPressNormalized(x, y, holdMs)
        else await control.tapNormalized(x, y)
        return {
          ok: true,
          via: 'scrcpy',
          ...(longPress ? { holdMs } : {}),
          latencyMs: Date.now() - requestStartedAt,
        }
      } catch (error) {
        logger?.warn?.(`[android-control] scrcpy tap failed, falling back to adb: ${String(error?.message ?? error)}`)
      }
    }
    let point = null
    let via = 'adb'
    await controller.exclusive(async () => {
      const device = await controller.resolve()
      await controller.ensureAwake(device.serial)
      if (normalized) {
        const size = await controller.deviceSize(device.serial)
        point = {
          x: Math.round(clamp01(x) * (size.width - 1)),
          y: Math.round(clamp01(y) * (size.height - 1)),
        }
      } else {
        point = devicePoint(frame, x, y, false)
      }
      if (device.transport === 'app') {
        via = 'app'
        if (longPress) await controller.inputSwipe(device.serial, point.x, point.y, point.x, point.y, holdMs)
        else await controller.inputTap(device.serial, point.x, point.y)
      } else {
        // `input swipe x y x y <ms>` is the standard adb long-press.
        await controller.shell(
          device.serial,
          longPress
            ? `input swipe ${point.x} ${point.y} ${point.x} ${point.y} ${holdMs}`
            : `input tap ${point.x} ${point.y}`,
        )
      }
    })
    return {
      ok: true,
      via,
      x: point.x,
      y: point.y,
      ...(longPress ? { holdMs } : {}),
      latencyMs: Date.now() - requestStartedAt,
    }
  }

  /** @param {Record<string, unknown>} [body] */
  const swipe = async (body = {}) => {
    const values = [body.fromX, body.fromY, body.toX, body.toY].map(Number)
    if (values.some(value => !Number.isFinite(value))) {
      throw new OpError(400, 'fromX, fromY, toX and toY must be numbers')
    }
    const durationMs = Math.round(Math.min(2_000, Math.max(50, Number(body.durationMs) || 300)))
    const normalized = body.normalized === true
    const frame = hub.lastFrame
    if (!normalized && !frame) throw new OpError(409, 'no mirror frame yet')
    const requestStartedAt = Date.now()
    const swipeControl = scrcpy.control
    if (normalized && swipeControl !== null && swipeControl.ready) {
      try {
        await swipeControl.swipeNormalized(values[0], values[1], values[2], values[3], durationMs)
        return { ok: true, via: 'scrcpy', durationMs, latencyMs: Date.now() - requestStartedAt }
      } catch (error) {
        logger?.warn?.(`[android-control] scrcpy swipe failed, falling back to adb: ${String(error?.message ?? error)}`)
      }
    }
    let from = null
    let to = null
    let via = 'adb'
    await controller.exclusive(async () => {
      const device = await controller.resolve()
      await controller.ensureAwake(device.serial)
      if (normalized) {
        const size = await controller.deviceSize(device.serial)
        const map = (px, py) => ({
          x: Math.round(clamp01(px) * (size.width - 1)),
          y: Math.round(clamp01(py) * (size.height - 1)),
        })
        from = map(values[0], values[1])
        to = map(values[2], values[3])
      } else {
        from = devicePoint(frame, values[0], values[1], false)
        to = devicePoint(frame, values[2], values[3], false)
      }
      if (device.transport === 'app') {
        via = 'app'
        await controller.inputSwipe(device.serial, from.x, from.y, to.x, to.y, durationMs)
      } else {
        await controller.shell(device.serial, `input swipe ${from.x} ${from.y} ${to.x} ${to.y} ${durationMs}`)
      }
    })
    return { ok: true, via, from, to, durationMs, latencyMs: Date.now() - requestStartedAt }
  }

  /** @param {Record<string, unknown>} [body] */
  const controlPoint = (body = {}) => ({
    x: clamp01(body?.x),
    y: clamp01(body?.y),
  })

  /** Maximum wheel magnitude accepted by the scrcpy SCROLL message. */
  const MAX_SCROLL = 16

  /**
   * Inject a native Android mouse-scroll event (ACTION_SCROLL) through the
   * scrcpy control channel. There is no adb fallback: `input` cannot emit a
   * wheel event, and turning it into a swipe would be a different gesture.
   * Values follow Android's axes: positive vScroll is wheel-up and positive
   * hScroll is wheel-right.
   * @param {Record<string, unknown>} [body]
   */
  const scroll = async (body = {}) => {
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      throw new OpError(400, 'body must be an object')
    }
    const x = body.x
    const y = body.y
    if (typeof x !== 'number' || !Number.isFinite(x)
      || typeof y !== 'number' || !Number.isFinite(y)) {
      throw new OpError(400, 'x and y must be numbers')
    }
    const horizontal = body.hScroll === undefined ? 0 : body.hScroll
    const vertical = body.vScroll === undefined ? 0 : body.vScroll
    if (typeof horizontal !== 'number' || !Number.isFinite(horizontal)
      || typeof vertical !== 'number' || !Number.isFinite(vertical)) {
      throw new OpError(400, 'hScroll and vScroll must be numbers')
    }
    if (Math.abs(horizontal) > MAX_SCROLL || Math.abs(vertical) > MAX_SCROLL) {
      throw new OpError(400, `scroll values must be within ±${MAX_SCROLL}`)
    }
    if (horizontal === 0 && vertical === 0) {
      throw new OpError(400, 'nothing to scroll')
    }
    const control = scrcpy.control
    if (control === null || control.ready !== true) {
      throw new OpError(409, 'native scroll requires a video control channel')
    }
    if (control.hasActivePointers === true || control.holding === true) {
      throw new OpError(409, control.holding === true ? 'a hold is active' : 'a touch gesture is active')
    }
    const point = controlPoint(body)
    await control.scrollNormalized(point.x, point.y, vertical, horizontal)
    return { ok: true, via: 'scrcpy' }
  }

  const resetMouseBackend = () => {
    if (mouseBackend?.uhid !== null && mouseBackend?.uhid !== undefined) {
      try {
        mouseBackend.uhid.disable()
      } catch {
        // Best effort; a closed stream removes the UHID devices itself.
      }
    }
    mouseBackend = null
  }

  /** Shell users share the scrcpy-server process uid/context, so this probe
   *  predicts whether UHID_CREATE will be permitted on the phone. */
  const probeUhidAccess = async (serial) => {
    if (uhidProbe !== null && uhidProbe.serial === serial) return uhidProbe.available
    let available = false
    try {
      const output = await controller.shell(serial, 'exec 3<>/dev/uhid && echo ok || echo no')
      available = String(output ?? '').trim().endsWith('ok')
    } catch {
      // A transient adb failure must not permanently pin the SDK fallback.
      return false
    }
    uhidProbe = { serial, available }
    return available
  }

  /**
   * Pick the mouse backend for the current scrcpy control session. UHID is
   * preferred when /dev/uhid is accessible; otherwise fall back to the SDK
   * synthetic mouse (protocol id -1) so mouse mode still works.
   * @param {import('./control.js').ScrcpyControl} control
   * @returns {Promise<'uhid'|'sdk'>}
   */
  const enableMouseBackend = async (control) => {
    if (mouseBackend !== null && mouseBackend.control === control) return mouseBackend.mode
    if (mouseBackend !== null) resetMouseBackend()
    const serial = scrcpy.session?.serial ?? (await controller.resolve()).serial
    const available = await probeUhidAccess(serial)
    if (!available) {
      mouseBackend = { control, mode: 'sdk', uhid: null }
      return 'sdk'
    }
    const natural = await controller.deviceSize(serial)
    const getDisplaySize = () => {
      const meta = scrcpy.meta
      const naturalPortrait = natural.height >= natural.width
      const framePortrait = meta !== null && meta !== undefined
        && Number(meta.width) > 0 && Number(meta.height) > 0
        ? meta.height >= meta.width
        : naturalPortrait
      return naturalPortrait === framePortrait
        ? { width: natural.width, height: natural.height }
        : { width: natural.height, height: natural.width }
    }
    const uhid = new UhidMouse({
      control,
      getDisplaySize,
      logger,
      diag: record => logger?.debug?.(`[android-control] ${JSON.stringify(record)}`),
    })
    try {
      await uhid.enable()
    } catch (error) {
      try {
        uhid.disable()
      } catch {
        // Best effort.
      }
      if (control.ready !== true) {
        throw new OpError(409, 'scrcpy control channel closed while enabling the UHID mouse')
      }
      logger?.warn?.(`[android-control] UHID mouse unavailable, falling back to SDK mouse: ${String(error?.message ?? error)}`)
      mouseBackend = { control, mode: 'sdk', uhid: null }
      return 'sdk'
    }
    mouseBackend = { control, mode: 'uhid', uhid }
    return 'uhid'
  }

  /**
   * Drive the panel mouse. By default this uses a UHID virtual mouse (real
   * Android cursor); when /dev/uhid is unavailable it falls back to scrcpy's
   * SDK mouse (protocol pointer id -1). Both require a ready video control
   * channel and have no adb fallback.
   * @param {Record<string, unknown>} [body]
   */
  const mouse = async (body = {}) => {
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      throw new OpError(400, 'body must be an object')
    }
    const action = body.action
    if (!MOUSE_ACTIONS.has(action)) {
      throw new OpError(400, 'mouse action must be enable, disable, hover, move, down, up or release')
    }
    const button = body.button
    if (action === 'down' || action === 'up') {
      if (typeof button !== 'string' || !MOUSE_BUTTONS.has(button)) {
        throw new OpError(400, 'mouse button must be left, right or middle')
      }
    } else if (button !== undefined && button !== null) {
      throw new OpError(400, 'button is only valid for down and up')
    }
    const needsPoint = action === 'hover' || action === 'move' || action === 'down'
    const allowsPoint = needsPoint || action === 'up'
    if (allowsPoint) {
      const hasX = body.x !== undefined && body.x !== null
      const hasY = body.y !== undefined && body.y !== null
      if (hasX !== hasY) throw new OpError(400, 'x and y must be provided together')
      if (!hasX && needsPoint) throw new OpError(400, 'x and y are required for this mouse action')
      if (hasX && (typeof body.x !== 'number' || !Number.isFinite(body.x)
        || typeof body.y !== 'number' || !Number.isFinite(body.y))) {
        throw new OpError(400, 'x and y must be finite numbers')
      }
    }
    const control = scrcpy.control
    if (control === null || control.ready !== true) {
      throw new OpError(409, 'mouse input requires a ready video control channel')
    }
    const x = body.x === undefined || body.x === null ? undefined : clamp01(body.x)
    const y = body.y === undefined || body.y === null ? undefined : clamp01(body.y)
    try {
      if (action === 'enable') {
        return { ok: true, via: 'scrcpy', mode: await enableMouseBackend(control) }
      }
      if (action === 'disable') {
        if (mouseBackend !== null) resetMouseBackend()
        return { ok: true, via: 'scrcpy', mode: 'none' }
      }
      let mode
      if (mouseBackend !== null && mouseBackend.control === control) {
        mode = mouseBackend.mode
      } else if (action === 'up' || action === 'release') {
        // Release/cancel cleanup must never create UHID devices on its own.
        return { ok: true, via: 'scrcpy' }
      } else {
        mode = await enableMouseBackend(control)
      }
      if (mode === 'uhid' && mouseBackend?.uhid) {
        const uhid = mouseBackend.uhid
        if (action === 'hover') await uhid.hoverTo(x, y)
        else if (action === 'move') await uhid.move(x, y)
        else if (action === 'down') await uhid.down(x, y, button)
        else if (action === 'up') await uhid.up(x, y, button)
        else uhid.release()
      } else if (action === 'hover') await control.mouseHoverNormalized(x, y)
      else if (action === 'move') await control.mouseMoveNormalized(x, y)
      else if (action === 'down') await control.mouseDownNormalized(x, y, button)
      else if (action === 'up') await control.mouseUpNormalized(x, y, button)
      else await control.releaseMouse()
    } catch (error) {
      const status = Number(error?.status) === 409 ? 409 : 500
      throw new OpError(status, String(error?.message ?? error))
    }
    return { ok: true, via: 'scrcpy' }
  }

  /**
   * Apply normalized raw multi-pointer events over the scrcpy control
   * channel. The batch is all-or-nothing before any socket write. This has no
   * adb fallback (input cannot inject multiple pointers) and is intentionally
   * exposed only over the panel WebSocket, never as an HTTP route.
   * @param {Record<string, unknown>} [body]
   */
  const touch = async (body = {}) => {
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      throw new OpError(400, 'body must be an object')
    }
    const events = body.events
    if (!Array.isArray(events) || events.length === 0) {
      throw new OpError(400, 'events must be a non-empty array')
    }
    if (events.length > MAX_TOUCH_EVENTS) {
      throw new OpError(400, `events must contain at most ${MAX_TOUCH_EVENTS} items`)
    }
    const normalized = []
    for (const event of events) {
      if (event === null || typeof event !== 'object' || Array.isArray(event)) {
        throw new OpError(400, 'each touch event must be an object')
      }
      if (!TOUCH_ACTIONS.has(event.action)) {
        throw new OpError(400, 'touch action must be down, move or up')
      }
      const pointerId = event.pointerId
      if (typeof pointerId !== 'number' || !Number.isSafeInteger(pointerId) || pointerId < 0) {
        throw new OpError(400, 'pointerId must be a non-negative safe integer')
      }
      const hasX = event.x !== undefined && event.x !== null
      const hasY = event.y !== undefined && event.y !== null
      if (hasX !== hasY) {
        throw new OpError(400, 'x and y must be provided together')
      }
      if (!hasX) {
        if (event.action !== 'up') throw new OpError(400, 'x and y are required for down and move')
        normalized.push({ pointerId, action: event.action })
        continue
      }
      if (typeof event.x !== 'number' || !Number.isFinite(event.x)
        || typeof event.y !== 'number' || !Number.isFinite(event.y)) {
        throw new OpError(400, 'x and y must be finite numbers')
      }
      normalized.push({
        pointerId,
        action: event.action,
        x: clamp01(event.x),
        y: clamp01(event.y),
      })
    }
    const control = scrcpy.control
    if (control === null || control.ready !== true || typeof control.touchNormalized !== 'function') {
      throw new OpError(409, 'multi-touch requires a ready video control channel')
    }
    try {
      await control.touchNormalized(normalized)
    } catch (error) {
      const status = Number(error?.status) === 409 ? 409 : 500
      throw new OpError(status, String(error?.message ?? error))
    }
    return { ok: true, via: 'scrcpy', events: normalized.length }
  }

  /** @param {Record<string, unknown>} [body] */
  const hold = async (body = {}) => {
    const control = scrcpy.control
    if (control === null || control.ready !== true) {
      throw new OpError(409, 'control channel not ready')
    }
    const point = controlPoint(body)
    inputSessions.invalidate()
    await control.holdNormalized(point.x, point.y)
    return { ok: true, via: 'scrcpy' }
  }

  /** @param {Record<string, unknown>} [body] */
  const move = async (body = {}) => {
    const control = scrcpy.control
    if (control === null || control.ready !== true) {
      throw new OpError(409, 'control channel not ready')
    }
    const point = controlPoint(body)
    await control.moveToNormalized(point.x, point.y)
    return { ok: true, via: 'scrcpy' }
  }

  /** @param {Record<string, unknown>} [body] */
  const release = async (body) => {
    const control = scrcpy.control
    if (control === null || control.ready !== true) {
      return { ok: true, via: 'none' }
    }
    try {
      if (body === undefined || body === null) {
        await control.release()
      } else {
        const x = Number(body.x)
        const y = Number(body.y)
        if (Number.isFinite(x) && Number.isFinite(y)) await control.releaseNormalized(clamp01(x), clamp01(y))
        else await control.release()
      }
      return { ok: true, via: 'scrcpy' }
    } catch (error) {
      throw new OpError(500, String(error?.message ?? error))
    }
  }

  /** @param {Record<string, unknown>} [body] */
  const drag = async (body = {}) => {
    const fromX = clamp01(body.fromX)
    const fromY = clamp01(body.fromY)
    const toX = clamp01(body.toX)
    const toY = clamp01(body.toY)
    const durationMs = Math.max(600, Math.min(5000, Number(body.durationMs) || 1000))
    inputSessions.invalidate()
    const startedAt = Date.now()
    let points = null
    await controller.exclusive(async () => {
      const device = await controller.resolve()
      await controller.ensureAwake(device.serial)
      const size = await controller.deviceSize(device.serial)
      const toDevice = (nx, ny) => ({
        x: Math.round(nx * (size.width - 1)),
        y: Math.round(ny * (size.height - 1)),
      })
      points = { from: toDevice(fromX, fromY), to: toDevice(toX, toY) }
      // `input draganddrop` performs Android's own long-press drag gesture.
      await controller.shell(
        device.serial,
        `input draganddrop ${points.from.x} ${points.from.y} ${points.to.x} ${points.to.y} ${durationMs}`,
      )
    })
    return { ok: true, via: 'adb', from: points?.from, to: points?.to, durationMs, latencyMs: Date.now() - startedAt }
  }

  const wake = async () => {
    inputSessions.invalidate()
    const startedAt = Date.now()
    let state = null
    await controller.exclusive(async () => {
      const device = await controller.resolve()
      state = await controller.ensureAwake(device.serial)
    })
    // A woken screen should produce frames again; nudge the encoder by
    // keeping the existing session (i-frame-interval=1 already forces IDRs).
    return { ok: true, locked: state?.locked === true, latencyMs: Date.now() - startedAt }
  }

  /** @param {Record<string, unknown>} [body] */
  const text = async (body = {}) => {
    const backspaces = Math.max(0, Math.min(200, Number(body.backspaces) || 0))
    const value = typeof body.text === 'string' ? body.text : ''
    const submit = body.submit === true
    if (backspaces === 0 && value === '' && !submit) {
      throw new OpError(400, 'nothing to send')
    }
    const startedAt = Date.now()
    const resolved = await controller.resolve()
    const via = await inputSessions.run(resolved.serial, async () => {
      // Legacy callers bypass the stateful session; any existing panel
      // baseline is stale after this write.
      inputSessions.invalidate(resolved.serial)
      return applyTextEdit({ backspaces, text: value, submit })
    })
    return { ok: true, via, latencyMs: Date.now() - startedAt }
  }

  /** @param {Record<string, unknown>} [body] */
  const input = async (body = {}) => {
    const sessionId = typeof body.sessionId === 'string' ? body.sessionId : ''
    const revision = Number(body.revision)
    const value = typeof body.text === 'string' ? body.text : null
    const submit = body.submit === true
    if (sessionId === '' || !Number.isInteger(revision) || revision < 0 || value === null || value.length > 200_000) {
      throw new OpError(400, 'sessionId, non-negative integer revision and text are required')
    }
    const startedAt = Date.now()
    const resolved = await controller.resolve()
    const serial = resolved.serial
    const outcome = await inputSessions.run(serial, async () => {
      const session = inputSessions.get(serial)
      if (session === null || session.id !== sessionId) {
        return { status: 409, payload: { ok: false, needResync: true, message: 'input session changed; resync required' } }
      }
      if (!session.known) {
        return { status: 409, payload: { ok: false, needResync: true, message: 'phone input field changed; resync required' } }
      }
      if (revision <= session.revision) {
        return { status: 200, payload: { ok: true, stale: true, appliedRevision: session.revision, via: 'none' } }
      }
      const delta = computeTextDelta(session.text, value)
      let via = 'none'
      try {
        if (delta.backspaces > 0 || delta.text !== '' || submit) {
          via = await applyTextEdit({
            backspaces: delta.backspaces,
            text: delta.text,
            submit,
            ensureEnd: true,
            fullText: value,
          })
        }
      } catch (error) {
        // The phone may have received part of the edit; force a resync
        // before accepting more panel input.
        session.known = false
        return { status: 500, payload: { ok: false, needResync: true, message: String(error?.message ?? error) } }
      }
      session.text = value
      session.revision = revision
      session.updatedAt = Date.now()
      // A submit may clear or change the field in the app (chat send,
      // search action); the next panel edit must read the field again.
      if (submit) session.known = false
      return {
        status: 200,
        payload: {
          ok: true,
          appliedRevision: revision,
          via,
          ...(submit ? { resync: true } : {}),
          latencyMs: Date.now() - startedAt,
        },
      }
    })
    if (outcome.status === 200) return outcome.payload
    const { ok: _ok, message, ...extra } = outcome.payload
    throw new OpError(outcome.status, String(message ?? 'input failed'), extra)
  }

  /**
   * Focused-editor state; `force` bypasses the 400 ms cache (used when
   * preparing an input session).
   * @param {boolean} [force]
   */
  const readImeState = async (force = false) => {
    if (!force && imeCache !== null && Date.now() - imeCache.at < 400) return imeCache.data
    const device = await controller.resolve()
    const serial = device.serial
    if (device.transport === 'app') {
      const data = await controller.appImeState(serial)
      imeCache = { at: Date.now(), data }
      return data
    }
    const dump = String(await controller.shell(serial, 'dumpsys input_method') ?? '')
    const shown = /mIsInputViewShown=true/.test(dump)
    const editorSection = /mInputEditorInfo:\s*([\s\S]{0,800})/i.exec(dump)?.[1] ?? ''
    const editor = /^[\s]*inputType=(0x[0-9a-f]+)\s+imeOptions=(0x[0-9a-f]+)/im.exec(editorSection)
    const dedicated = /\bfieldId=(0x[0-9a-f]+|[0-9]+)/i.exec(editorSection)
    const named = /\bfieldName=([^\s]+)/i.exec(editorSection)
    const servedView = /^[ \t]*mServedView=([^\s{},]+)/m.exec(dump)
    const inputType = editor === null ? 0 : Number.parseInt(editor[1], 16)
    const imeOptions = editor === null ? 0 : Number.parseInt(editor[2], 16)
    const servedName = servedView === null || servedView[1] === 'null' ? '' : servedView[1]
    const fieldName = named === null || named[1] === 'null' ? '' : named[1]
    const action = imeOptions & 0xff
    // inputType 0 means the IME window is visible but no editor is connected
    // (the keyboard can stay up after the field loses focus).
    const editable = shown && inputType !== 0
    const data = {
      shown,
      editable,
      inputType,
      imeOptions,
      // IME_ACTION_GO/SEARCH/SEND/NEXT/DONE fall back to the enter key.
      action,
      confirmable: editable && action >= 2 && action <= 6,
      multiline: (inputType & 0x00020000) !== 0,
      view: servedName,
      ime: (/mCurMethodId=([^\s]+)/.exec(dump) ?? [])[1] ?? '',
      fieldId: dedicated === null ? '' : normalizeImeFieldId(dedicated[1]),
      fieldName,
    }
    imeCache = { at: Date.now(), data }
    return data
  }

  /**
   * Read the focused field and make it the panel's editable baseline.
   * Optionally moves the cursor to the end first/afterwards so the panel's
   * end-of-field model matches the phone.
   * @param {Record<string, unknown>} [body]
   */
  const fieldPrepare = async (body = {}) => {
    const cursorEnd = body?.cursorEnd !== false
    const startedAt = Date.now()
    const resolved = await controller.resolve()
    const serial = resolved.serial
    return inputSessions.run(serial, () => controller.exclusive(async () => {
      const active = await controller.resolve()
      if (active.serial !== serial) throw new Error('active device changed while preparing input')
      await controller.ensureAwake(serial)
      const ime = await readImeState(true)
      const isApp = active.transport === 'app'
      const helperField = isApp ? null : await fieldHelper.readField(serial)
      let field
      let fieldReader = isApp ? 'helper' : 'uiautomator'
      if (helperField !== null) {
        field = helperField
        fieldReader = 'helper'
        // If the helper sees no field while the IME reports an editor,
        // let the legacy path have a chance (some apps hide accessibility
        // nodes while still exposing them to UiAutomation).
        if (!helperField.found && helperField.masked !== true && ime.inputType !== 0) {
          const legacy = await controller.focusedFieldText(serial, { allowFocusedFallback: true })
          if (legacy.found) {
            field = legacy
            fieldReader = 'uiautomator'
          }
        }
      } else {
        field = await controller.focusedFieldText(serial, { allowFocusedFallback: ime.inputType !== 0 })
      }
      let cursorEnded = false
      if (field.found && field.masked !== true && cursorEnd) {
        const control = scrcpy.control
        if (control !== null && control.ready) await control.key(123) // KEYCODE_MOVE_END
        else if (isApp && controller.appCapability(serial, 'ui.field.setText').available) {
          const end = String(field.text ?? '').length
          await controller.appSetFocusedText(serial, String(field.text ?? ''), {
            selectionStart: end,
            selectionEnd: end,
          })
        } else if (isApp) await controller.inputKey(serial, 123, 1)
        else await controller.shell(serial, 'input keyevent 123')
        cursorEnded = true
      }
      if (field.found && field.masked !== true) {
        const session = inputSessions.prepare(serial, { text: field.text, fieldKey: field.fieldKey })
        return {
          ok: true,
          found: true,
          masked: false,
          text: field.text,
          class: field.class,
          fieldKey: field.fieldKey,
          fieldId: ime.fieldId ?? '',
          view: ime.view ?? '',
          error: field.error ?? '',
          reader: fieldReader,
          selectionStart: typeof field.selectionStart === 'number' ? field.selectionStart : -1,
          selectionEnd: typeof field.selectionEnd === 'number' ? field.selectionEnd : -1,
          packageName: field.packageName ?? '',
          editable: ime.editable === true,
          inputType: ime.inputType,
          cursorEnded,
          sessionId: session.id,
          revision: session.revision,
          latencyMs: Date.now() - startedAt,
        }
      }
      inputSessions.invalidate(serial)
      return {
        ok: true,
        found: field.found === true,
        masked: field.masked === true,
        text: '',
        class: field.class ?? '',
        fieldKey: field.fieldKey ?? '',
        fieldId: ime.fieldId ?? '',
        view: ime.view ?? '',
        error: field.error ?? '',
        reader: fieldReader,
        selectionStart: -1,
        selectionEnd: -1,
        packageName: field.packageName ?? '',
        editable: ime.editable === true,
        inputType: ime.inputType,
        cursorEnded: false,
        sessionId: null,
        revision: 0,
        latencyMs: Date.now() - startedAt,
      }
    }))
  }

  const fieldRead = async () => {
    const device = await controller.resolve()
    return controller.focusedFieldText(device.serial)
  }

  /** @param {Record<string, unknown>} [body] */
  const imeSet = async (body = {}) => {
    const action = typeof body?.action === 'string' ? body.action : ''
    if (action !== 'use-adb-keyboard' && action !== 'restore-adb-keyboard') {
      throw new OpError(400, 'action must be use-adb-keyboard or restore-adb-keyboard')
    }
    let result = null
    await controller.exclusive(async () => {
      const device = await controller.resolve()
      const serial = device.serial
      if (device.transport === 'app') {
        const appResult = await controller.appImeSet(serial, action)
        if (appResult.changed === true || appResult.restored === true) {
          controller.imeCache = undefined
          imeCache = null
        }
        result = appResult
        return
      }
      const current = (await controller.shell(serial, 'settings get secure default_input_method')).trim()
      if (action === 'use-adb-keyboard') {
        const installed = (await controller.shell(serial, `ime list -s | grep -c ${ADB_KEYBOARD_PACKAGE}`)).trim() !== '0'
        if (!installed) {
          result = { ok: true, action, installed: false, changed: false, current }
          return
        }
        if (current === ADB_KEYBOARD_IME) {
          result = { ok: true, action, installed: true, changed: false, already: true, current }
          return
        }
        if (!imeBackups.has(serial)) imeBackups.set(serial, current)
        await controller.shell(serial, `ime set ${ADB_KEYBOARD_IME}`)
        controller.imeCache = undefined
        imeCache = null
        await delay(180)
        const after = (await controller.shell(serial, 'settings get secure default_input_method')).trim()
        result = { ok: true, action, installed: true, changed: true, current: after, previous: current }
        return
      }
      const backup = imeBackups.get(serial) ?? ''
      if (backup === '' || !SAFE_IME.test(backup)) {
        imeBackups.delete(serial)
        result = { ok: true, action, restored: false, current, reason: 'no saved IME' }
        return
      }
      if (current !== ADB_KEYBOARD_IME) {
        // The user changed the IME manually while the keyboard was
        // open; do not overwrite their choice.
        imeBackups.delete(serial)
        result = { ok: true, action, restored: false, current, reason: 'IME changed externally' }
        return
      }
      await controller.shell(serial, `ime set ${backup}`)
      imeBackups.delete(serial)
      controller.imeCache = undefined
      imeCache = null
      await delay(180)
      const after = (await controller.shell(serial, 'settings get secure default_input_method')).trim()
      result = { ok: true, action, restored: true, current: after, previous: ADB_KEYBOARD_IME }
    })
    return result
  }

  const imeGet = async () => readImeState()

  const secureGet = async () => {
    if (secureCache === null || Date.now() - secureCache.at > 1000) {
      const device = await controller.resolve()
      const state = await controller.secureWindow(device.serial)
      secureCache = { at: Date.now(), data: state }
    }
    return { ...secureCache.data, at: secureCache.at }
  }

  /** @param {Record<string, unknown>} body */
  const clipboardSerial = (body) => {
    const serial = body?.serial
    if (typeof serial !== 'string' || serial === '') {
      throw new OpError(400, 'serial is required', { code: 'invalid_serial' })
    }
    return serial
  }

  /**
   * Clipboard operations belong to the live mirror's current device. The
   * browser sends the serial it believes it is targeting; never fall back to
   * another device when that does not match.
   * @param {string} serial
   */
  const clipboardControl = (serial) => {
    const control = scrcpy.control
    const session = scrcpy.session
    if (control === null || control === undefined || control.ready !== true || session === null || session === undefined) {
      throw new OpError(409, '镜像控制通道未连接，无法同步剪贴板', { code: 'no_session' })
    }
    const state = controller.state
    const activeSerial = state?.appDeviceId ? `app:${state.appDeviceId}` : state?.serial
    if (session.serial !== serial || (typeof activeSerial === 'string' && activeSerial !== '' && activeSerial !== serial)) {
      throw new OpError(409, '手机已切换，剪贴板同步已取消，请重试', { code: 'device_changed' })
    }
    return control
  }

  /** @param {unknown} error */
  const clipboardControlError = (error) => {
    const code = typeof error?.code === 'string' && error.code !== '' ? error.code : 'clipboard_unavailable'
    if (code === 'clipboard_timeout') {
      return new OpError(504, '手机未确认剪贴板写入', { code })
    }
    return new OpError(409, '镜像控制通道不可用，请重新打开镜像后重试', { code })
  }

  /**
   * Read the phone's current plain-text clipboard through scrcpy-server.
   * @param {Record<string, unknown>} [body]
   */
  const clipboardRead = async (body = {}) => {
    const serial = clipboardSerial(body)
    const capability = controller.appCapability?.(serial, 'clipboard.read')
    if (capability !== undefined && capability.available === false) {
      throw new OpError(409, `剪贴板同步不可用：${capability.text}`, { code: 'capability_unavailable' })
    }
    const control = clipboardControl(serial)
    let text
    try {
      text = await control.readClipboard()
    } catch (error) {
      throw clipboardControlError(error)
    }
    if (text === null || text === undefined || text === '') {
      throw new OpError(422, '手机剪贴板为空、不是纯文本或当前无法读取', { code: 'clipboard_empty' })
    }
    const bytes = Buffer.byteLength(text, 'utf8')
    if (bytes >= CLIPBOARD_TEXT_MAX_BYTES) {
      // scrcpy truncates replies at this size; never present a partial value
      // as a complete clipboard.
      throw new OpError(413, '手机剪贴板文本过大，无法完整同步', { code: 'clipboard_too_large', bytes })
    }
    return { ok: true, serial, format: 'text/plain', text, bytes }
  }

  /**
   * Replace the phone's plain-text clipboard without injecting PASTE.
   * @param {Record<string, unknown>} [body]
   */
  const clipboardWrite = async (body = {}) => {
    const serial = clipboardSerial(body)
    const capability = controller.appCapability?.(serial, 'clipboard.write')
    if (capability !== undefined && capability.available === false) {
      throw new OpError(409, `剪贴板同步不可用：${capability.text}`, { code: 'capability_unavailable' })
    }
    const text = body?.text
    if (typeof text !== 'string') {
      throw new OpError(400, 'text must be a string', { code: 'invalid_text' })
    }
    if (text === '') {
      throw new OpError(422, '剪贴板为空，未发送', { code: 'clipboard_empty' })
    }
    const bytes = Buffer.byteLength(text, 'utf8')
    if (bytes > CLIPBOARD_TEXT_MAX_BYTES) {
      throw new OpError(413, '剪贴板文本超过 256 KB，无法同步', { code: 'clipboard_too_large', bytes })
    }
    const control = clipboardControl(serial)
    try {
      await control.setClipboard(text)
    } catch (error) {
      throw clipboardControlError(error)
    }
    return { ok: true, serial, format: 'text/plain', bytes }
  }

  return {
    key,
    tap,
    swipe,
    scroll,
    mouse,
    hold,
    move,
    release,
    touch,
    drag,
    wake,
    text,
    input,
    'field.prepare': fieldPrepare,
    'field.read': fieldRead,
    'ime.get': imeGet,
    'ime.set': imeSet,
    'secure.get': secureGet,
    'clipboard.read': clipboardRead,
    'clipboard.write': clipboardWrite,
  }
}

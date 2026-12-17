/**
 * Minimal scrcpy-server control channel (protocol of scrcpy v5.0.1).
 *
 * The server opens a second abstract socket next to the video socket; messages
 * are fixed-layout big-endian frames that the server injects through the hidden
 * `InputManager.injectInputEvent` API. Compared to `adb shell input` this avoids
 * spawning an adb shell per action (2–10 ms instead of 20–150 ms) and can send
 * real move events, which is what makes dragging feel native.
 * @module dsh-android-control/control
 */

/** Control message types. */
const TYPE_KEYCODE = 0
const TYPE_TEXT = 1
const TYPE_TOUCH = 2
const TYPE_SCROLL = 3

/** Android MotionEvent actions. */
const ACTION_DOWN = 0
const ACTION_UP = 1
const ACTION_MOVE = 2

/** AKeyEvent actions. */
const KEY_ACTION_DOWN = 0
const KEY_ACTION_UP = 1

/** scrcpy's synthetic pointer ids (u64). */
const POINTER_VIRTUAL_FINGER = 0xfffffffffffffffdn

/** The server truncates text messages to 300 bytes. */
const TEXT_CHUNK_BYTES = 300
/** Fixed-point helpers (the protocol uses u16/i16 1.0 representation). */
const U16_ONE = 0xffff
const I16_ONE = 0x7fff

/** @param {number} ms */
function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/** @param {number} value @param {number} min @param {number} max */
function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value))
}

/**
 * Encode one touch event.
 * @param {number} action
 * @param {bigint} pointerId
 * @param {number} x
 * @param {number} y
 * @param {number} width
 * @param {number} height
 * @param {number} pressure 0..1
 */
export function encodeTouch(action, pointerId, x, y, width, height, pressure) {
  const buffer = Buffer.alloc(32)
  buffer.writeUInt8(TYPE_TOUCH, 0)
  buffer.writeUInt8(action, 1)
  buffer.writeBigUInt64BE(BigInt.asUintN(64, pointerId), 2)
  buffer.writeInt32BE(x, 10)
  buffer.writeInt32BE(y, 14)
  buffer.writeUInt16BE(width, 18)
  buffer.writeUInt16BE(height, 20)
  buffer.writeUInt16BE(Math.round(clamp(pressure, 0, 1) * U16_ONE), 22)
  buffer.writeUInt32BE(0, 24) // actionButton
  buffer.writeUInt32BE(0, 28) // buttons
  return buffer
}

/**
 * Encode one scroll event.
 * @param {number} x @param {number} y @param {number} width @param {number} height
 * @param {number} hScroll Android wheel units (positive = right)
 * @param {number} vScroll Android wheel units (positive = up)
 */
export function encodeScroll(x, y, width, height, hScroll, vScroll) {
  const buffer = Buffer.alloc(21)
  buffer.writeUInt8(TYPE_SCROLL, 0)
  buffer.writeInt32BE(x, 1)
  buffer.writeInt32BE(y, 5)
  buffer.writeUInt16BE(width, 9)
  buffer.writeUInt16BE(height, 11)
  // The server multiplies the decoded value by 16, so send wheel/16.
  buffer.writeInt16BE(Math.round(clamp(hScroll / 16, -1, 1) * I16_ONE), 13)
  buffer.writeInt16BE(Math.round(clamp(vScroll / 16, -1, 1) * I16_ONE), 15)
  buffer.writeUInt32BE(0, 17) // buttons
  return buffer
}

/**
 * Encode one key event.
 * @param {number} action 0 down / 1 up
 * @param {number} keycode Android keycode
 * @param {number} [repeat]
 * @param {number} [metaState]
 */
export function encodeKeycode(action, keycode, repeat = 0, metaState = 0) {
  const buffer = Buffer.alloc(14)
  buffer.writeUInt8(TYPE_KEYCODE, 0)
  buffer.writeUInt8(action, 1)
  buffer.writeInt32BE(keycode, 2)
  buffer.writeInt32BE(repeat, 6)
  buffer.writeInt32BE(metaState, 10)
  return buffer
}

/**
 * Encode one text message (caller keeps each message within the 300-byte limit).
 * @param {string} text
 */
export function encodeText(text) {
  const payload = Buffer.from(text, 'utf8')
  const buffer = Buffer.alloc(5 + payload.length)
  buffer.writeUInt8(TYPE_TEXT, 0)
  buffer.writeUInt32BE(payload.length, 1)
  payload.copy(buffer, 5)
  return buffer
}

/**
 * Split a string into UTF-8 chunks no larger than the server limit.
 * @param {string} text
 * @returns {string[]}
 */
export function textChunks(text) {
  const chunks = []
  let current = ''
  for (const character of text) {
    const next = current + character
    if (Buffer.byteLength(next, 'utf8') > TEXT_CHUNK_BYTES) {
      if (current !== '') chunks.push(current)
      current = character
    } else {
      current = next
    }
  }
  if (current !== '') chunks.push(current)
  return chunks
}

/**
 * Drive the scrcpy control channel. One instance per streaming session.
 */
export class ScrcpyControl {
  /**
   * @param {{ logger?: object, diag?: (record: object) => void }} [options]
   */
  constructor(options = {}) {
    this.logger = options.logger
    this.diag = options.diag ?? (() => {})
    /** @type {import('node:net').Socket|null} */
    this.socket = null
    /** Video frame size the coordinates refer to. */
    this.screen = { width: 0, height: 0 }
    /** Serializes gestures so move streams never interleave. */
    this.queue = Promise.resolve()
    this.lastGestureAt = 0
    /** A finger is currently down (long-press → drag mode). */
    this.holding = false
    this.holdPoint = { x: 0, y: 0 }
  }

  /** @param {import('node:net').Socket} socket @param {{ width: number, height: number }} screen */
  attach(socket, screen) {
    this.socket = socket
    this.screen = { width: Math.max(1, screen.width | 0), height: Math.max(1, screen.height | 0) }
    socket.setNoDelay?.(true)
    // The server may send clipboard messages back; nothing here needs them.
    socket.on('data', () => {})
    socket.on('error', error => this.logger?.warn?.(`[android-control] control socket: ${String(error?.message ?? error)}`))
  }

  get ready() {
    return this.socket !== null && this.socket.destroyed !== true && this.socket.writable !== false
  }

  detach() {
    if (this.holding) {
      try {
        this.socket?.write(encodeTouch(ACTION_UP, POINTER_VIRTUAL_FINGER, this.holdPoint.x, this.holdPoint.y, this.screen.width, this.screen.height, 0))
      } catch {
        // The socket is going away anyway.
      }
      this.holding = false
    }
    if (this.socket !== null) {
      this.socket.removeAllListeners('data')
      this.socket.destroy()
      this.socket = null
    }
  }

  /** @param {Buffer} buffer */
  #send(buffer) {
    if (!this.ready) throw new Error('scrcpy control channel is not available')
    this.socket.write(buffer)
  }

  /** @param {number} x @param {number} y */
  #point(x, y) {
    return {
      x: Math.round(clamp(x, 0, this.screen.width - 1)),
      y: Math.round(clamp(y, 0, this.screen.height - 1)),
    }
  }

  /**
   * Queue one gesture; gestures never overlap.
   * @template T
   * @param {() => Promise<T>} task
   * @returns {Promise<T>}
   */
  #enqueue(task) {
    const run = this.queue.then(task, task)
    this.queue = run.then(() => undefined, () => undefined)
    return run
  }

  /**
   * Tap at video-frame coordinates.
   * @param {number} x @param {number} y
   */
  tap(x, y) {
    if (this.holding) return Promise.reject(new Error('a hold is active'))
    return this.#enqueue(async () => {
      const point = this.#point(x, y)
      this.#send(encodeTouch(ACTION_DOWN, POINTER_VIRTUAL_FINGER, point.x, point.y, this.screen.width, this.screen.height, 1))
      await sleep(40)
      this.#send(encodeTouch(ACTION_UP, POINTER_VIRTUAL_FINGER, point.x, point.y, this.screen.width, this.screen.height, 0))
      this.diag({ event: 'control-tap', x: point.x, y: point.y })
    })
  }

  /**
   * Press and hold at one point (Android long-press gesture).
   * @param {number} x @param {number} y video-frame coordinates
   * @param {number} holdMs how long the finger stays down
   */
  longPress(x, y, holdMs = 650) {
    return this.#enqueue(async () => {
      const point = this.#point(x, y)
      const hold = clamp(Math.round(holdMs), 250, 5000)
      this.#send(encodeTouch(ACTION_DOWN, POINTER_VIRTUAL_FINGER, point.x, point.y, this.screen.width, this.screen.height, 1))
      await sleep(hold)
      this.#send(encodeTouch(ACTION_UP, POINTER_VIRTUAL_FINGER, point.x, point.y, this.screen.width, this.screen.height, 0))
      this.diag({ event: 'control-long-press', x: point.x, y: point.y, hold })
    })
  }

  /**
   * Normalized (0..1) long press, the form the panel sends.
   * @param {number} normalizedX @param {number} normalizedY
   * @param {number} holdMs
   */
  longPressNormalized(normalizedX, normalizedY, holdMs) {
    return this.longPress(
      clamp(normalizedX, 0, 1) * (this.screen.width - 1),
      clamp(normalizedY, 0, 1) * (this.screen.height - 1),
      holdMs,
    )
  }

  /**
   * Put a finger down and keep it there (long press). A following series of
   * {@link moveTo} calls drags whatever the app started dragging.
   * @param {number} x @param {number} y video-frame coordinates
   */
  hold(x, y) {
    return this.#enqueue(async () => {
      if (this.holding) return
      const point = this.#point(x, y)
      this.#send(encodeTouch(ACTION_DOWN, POINTER_VIRTUAL_FINGER, point.x, point.y, this.screen.width, this.screen.height, 1))
      this.holding = true
      this.holdPoint = point
      this.diag({ event: 'control-hold', x: point.x, y: point.y })
    })
  }

  /** @param {number} normalizedX @param {number} normalizedY */
  holdNormalized(normalizedX, normalizedY) {
    return this.hold(
      clamp(normalizedX, 0, 1) * (this.screen.width - 1),
      clamp(normalizedY, 0, 1) * (this.screen.height - 1),
    )
  }

  /**
   * Move the held finger. No-op when no hold is active.
   * @param {number} x @param {number} y
   */
  moveTo(x, y) {
    return this.#enqueue(async () => {
      if (!this.holding) return
      const point = this.#point(x, y)
      this.#send(encodeTouch(ACTION_MOVE, POINTER_VIRTUAL_FINGER, point.x, point.y, this.screen.width, this.screen.height, 1))
      this.holdPoint = point
    })
  }

  /** @param {number} normalizedX @param {number} normalizedY */
  moveToNormalized(normalizedX, normalizedY) {
    return this.moveTo(
      clamp(normalizedX, 0, 1) * (this.screen.width - 1),
      clamp(normalizedY, 0, 1) * (this.screen.height - 1),
    )
  }

  /**
   * Lift the held finger.
   * @param {number} [x] @param {number} [y] final position (defaults to the last move)
   */
  release(x, y) {
    return this.#enqueue(async () => {
      if (!this.holding) return
      const point = x === undefined || y === undefined ? this.holdPoint : this.#point(x, y)
      this.#send(encodeTouch(ACTION_UP, POINTER_VIRTUAL_FINGER, point.x, point.y, this.screen.width, this.screen.height, 0))
      this.holding = false
      this.diag({ event: 'control-release', x: point.x, y: point.y })
    })
  }

  /** @param {number} [normalizedX] @param {number} [normalizedY] */
  releaseNormalized(normalizedX, normalizedY) {
    if (normalizedX === undefined || normalizedY === undefined) return this.release()
    return this.release(
      clamp(normalizedX, 0, 1) * (this.screen.width - 1),
      clamp(normalizedY, 0, 1) * (this.screen.height - 1),
    )
  }

  /**
   * Normalized (0..1) tap, the form the panel sends.
   * @param {number} normalizedX @param {number} normalizedY
   */
  tapNormalized(normalizedX, normalizedY) {
    return this.tap(clamp(normalizedX, 0, 1) * (this.screen.width - 1), clamp(normalizedY, 0, 1) * (this.screen.height - 1))
  }

  /**
   * Drag from one video-frame point to another, emitting real move events.
   * @param {{ x: number, y: number }} from
   * @param {{ x: number, y: number }} to
   * @param {number} durationMs
   */
  swipe(from, to, durationMs) {
    return this.#enqueue(async () => {
      const start = this.#point(from.x, from.y)
      const end = this.#point(to.x, to.y)
      const duration = clamp(Math.round(durationMs), 60, 2000)
      const steps = Math.max(2, Math.ceil(duration / 16))
      const stepDelay = duration / steps
      this.#send(encodeTouch(ACTION_DOWN, POINTER_VIRTUAL_FINGER, start.x, start.y, this.screen.width, this.screen.height, 1))
      for (let step = 1; step <= steps; step += 1) {
        await sleep(stepDelay)
        const ratio = step / steps
        const x = Math.round(start.x + (end.x - start.x) * ratio)
        const y = Math.round(start.y + (end.y - start.y) * ratio)
        const pressure = step === steps ? 0 : 1
        const action = step === steps ? ACTION_UP : ACTION_MOVE
        this.#send(encodeTouch(action, POINTER_VIRTUAL_FINGER, x, y, this.screen.width, this.screen.height, pressure))
      }
      this.diag({ event: 'control-swipe', from: start, to: end, duration })
    })
  }

  /**
   * @param {number} normalizedFromX @param {number} normalizedFromY
   * @param {number} normalizedToX @param {number} normalizedToY
   * @param {number} durationMs
   */
  swipeNormalized(normalizedFromX, normalizedFromY, normalizedToX, normalizedToY, durationMs) {
    const width = this.screen.width - 1
    const height = this.screen.height - 1
    return this.swipe(
      { x: clamp(normalizedFromX, 0, 1) * width, y: clamp(normalizedFromY, 0, 1) * height },
      { x: clamp(normalizedToX, 0, 1) * width, y: clamp(normalizedToY, 0, 1) * height },
      durationMs,
    )
  }

  /**
   * Scroll at video-frame coordinates.
   * @param {number} x @param {number} y
   * @param {number} vertical Android wheel units (positive = up)
   * @param {number} [horizontal]
   */
  scroll(x, y, vertical, horizontal = 0) {
    if (this.holding) return Promise.reject(new Error('a hold is active'))
    return this.#enqueue(async () => {
      const point = this.#point(x, y)
      this.#send(encodeScroll(point.x, point.y, this.screen.width, this.screen.height, horizontal, vertical))
    })
  }

  /**
   * Scroll at normalized (0..1) coordinates on the current video frame.
   * @param {number} normalizedX @param {number} normalizedY
   * @param {number} vertical Android wheel units (positive = up)
   * @param {number} [horizontal]
   */
  scrollNormalized(normalizedX, normalizedY, vertical, horizontal = 0) {
    return this.scroll(
      clamp(normalizedX, 0, 1) * (this.screen.width - 1),
      clamp(normalizedY, 0, 1) * (this.screen.height - 1),
      vertical,
      horizontal,
    )
  }

  /**
   * Type text into the focused field (no ADBKeyboard needed).
   * @param {string} text
   */
  text(text) {
    return this.#enqueue(async () => {
      for (const chunk of textChunks(String(text))) this.#send(encodeText(chunk))
    })
  }

  /**
   * Apply one complete panel edit inside a single queue task, so another
   * request cannot interleave its KEYCODE_DEL/TEXT messages between our
   * backspaces and inserted text.
   * @param {{ backspaces?: number, text?: string, submit?: boolean }} edit
   */
  applyTextEdit(edit = {}) {
    const backspaces = Math.max(0, Math.floor(Number(edit.backspaces) || 0))
    const text = String(edit.text ?? '')
    const submit = edit.submit === true
    const moveEnd = edit.moveEnd === true
    return this.#enqueue(async () => {
      if (moveEnd) {
        this.#send(encodeKeycode(KEY_ACTION_DOWN, 123)) // KEYCODE_MOVE_END
        await sleep(20)
        this.#send(encodeKeycode(KEY_ACTION_UP, 123))
      }
      for (let index = 0; index < backspaces; index += 1) {
        this.#send(encodeKeycode(KEY_ACTION_DOWN, 67))
        await sleep(20)
        this.#send(encodeKeycode(KEY_ACTION_UP, 67))
      }
      if (text !== '') {
        for (const chunk of textChunks(text)) this.#send(encodeText(chunk))
      }
      if (submit) {
        this.#send(encodeKeycode(KEY_ACTION_DOWN, 66))
        await sleep(20)
        this.#send(encodeKeycode(KEY_ACTION_UP, 66))
      }
    })
  }

  /**
   * Press and release one Android keycode.
   * @param {number} keycode
   */
  key(keycode) {
    return this.#enqueue(async () => {
      this.#send(encodeKeycode(KEY_ACTION_DOWN, keycode))
      await sleep(20)
      this.#send(encodeKeycode(KEY_ACTION_UP, keycode))
    })
  }

  /**
   * Press and release one Android keycode with modifier meta state and/or
   * repeat count. Used by the virtual keyboard and shortcut combinations.
   * @param {number} keycode
   * @param {number} [metaState]
   * @param {number} [repeat]
   */
  keyWithMeta(keycode, metaState = 0, repeat = 1) {
    const count = Math.max(1, Math.min(20, Math.floor(Number(repeat) || 1)))
    const meta = Math.max(0, Math.floor(Number(metaState) || 0))
    return this.#enqueue(async () => {
      for (let index = 0; index < count; index += 1) {
        this.#send(encodeKeycode(KEY_ACTION_DOWN, keycode, index, meta))
        await sleep(20)
        this.#send(encodeKeycode(KEY_ACTION_UP, keycode, index, meta))
        if (index + 1 < count) await sleep(10)
      }
    })
  }
}

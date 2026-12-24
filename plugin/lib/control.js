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
const TYPE_GET_CLIPBOARD = 8
const TYPE_SET_CLIPBOARD = 9
const TYPE_UHID_CREATE = 12
const TYPE_UHID_INPUT = 13
const TYPE_UHID_DESTROY = 14

/** HID report payload maximum accepted by scrcpy-server's UhidManager. */
const UHID_MAX_INPUT_SIZE = 4096
const UHID_MAX_NAME_BYTES = 127
const UHID_MAX_REPORT_DESC_BYTES = 4096

/** scrcpy-server device message types. */
const DEVICE_CLIPBOARD = 0
const DEVICE_ACK_CLIPBOARD = 1
const DEVICE_UHID_OUTPUT = 2

/**
 * scrcpy truncates clipboard text to MESSAGE_MAX_SIZE - 5 bytes (256 KiB minus
 * the message header). Keep the same bound so a write can never be silently
 * truncated, and reject reads at the bound because the server may have cut
 * them there.
 */
export const CLIPBOARD_TEXT_MAX_BYTES = (1 << 18) - 5
const CLIPBOARD_READ_TIMEOUT_MS = 800
const CLIPBOARD_WRITE_TIMEOUT_MS = 1200
/**
 * A GET has no response when the phone clipboard has no text. Give any late
 * response a quiet moment to arrive before issuing the next GET; a clipboard
 * frame that arrives with no pending read is discarded and poisons reads on
 * this session instead of being attributed to a later request.
 */
const CLIPBOARD_READ_COOLDOWN_MS = 300
const clipboardDecoder = new TextDecoder('utf-8', { fatal: true })

/** Android MotionEvent actions. */
const ACTION_DOWN = 0
const ACTION_UP = 1
const ACTION_MOVE = 2
const ACTION_HOVER_MOVE = 7

/**
 * Android MotionEvent button bits forwarded through the touch message.
 * scrcpy-server turns primary-only mouse presses into touchscreen events for
 * app compatibility; hover moves and any non-primary button stay SOURCE_MOUSE.
 */
const MOUSE_BUTTON_BITS = Object.freeze({
  left: 1, // AMOTION_EVENT_BUTTON_PRIMARY
  right: 2, // AMOTION_EVENT_BUTTON_SECONDARY
  middle: 4, // AMOTION_EVENT_BUTTON_TERTIARY
})

/** AKeyEvent actions. */
const KEY_ACTION_DOWN = 0
const KEY_ACTION_UP = 1

/** scrcpy's synthetic pointer ids (u64). */
const POINTER_MOUSE = 0xffffffffffffffffn
const POINTER_VIRTUAL_FINGER = 0xfffffffffffffffdn
/** Pointers tracked by scrcpy-server v5.0.1 (PointersState.MAX_POINTERS). */
const MAX_POINTERS = 10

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

/** @param {unknown} value */
function pointerIdOf(value) {
  if (typeof value === 'bigint') {
    if (value < 0n || value > 0xffffffffffffffffn) throw new Error('pointerId is out of range')
    return value
  }
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new Error('pointerId must be a non-negative safe integer')
  }
  return BigInt(value)
}

/** @param {string} message */
function touchStateError(message) {
  const error = new Error(message)
  error.status = 409
  return error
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
export function encodeTouch(action, pointerId, x, y, width, height, pressure, actionButton = 0, buttons = 0) {
  const buffer = Buffer.alloc(32)
  buffer.writeUInt8(TYPE_TOUCH, 0)
  buffer.writeUInt8(action, 1)
  buffer.writeBigUInt64BE(BigInt.asUintN(64, pointerId), 2)
  buffer.writeInt32BE(x, 10)
  buffer.writeInt32BE(y, 14)
  buffer.writeUInt16BE(width, 18)
  buffer.writeUInt16BE(height, 20)
  buffer.writeUInt16BE(Math.round(clamp(pressure, 0, 1) * U16_ONE), 22)
  buffer.writeUInt32BE(actionButton >>> 0, 24)
  buffer.writeUInt32BE(buttons >>> 0, 28)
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
 * Encode UHID_CREATE2 (the server parses id/vendor/product, then a 1-byte
 * length-prefixed UTF-8 name and a 2-byte length-prefixed report descriptor).
 * @param {number} id
 * @param {string} name
 * @param {Buffer|Uint8Array} reportDescriptor
 * @param {{ vendorId?: number, productId?: number }} [options]
 */
export function encodeUhidCreate(id, name, reportDescriptor, options = {}) {
  if (!Number.isInteger(id) || id < 0 || id > 0xffff) throw new Error('UHID id must be a u16')
  const nameBytes = Buffer.from(String(name ?? ''), 'utf8')
  if (nameBytes.length > UHID_MAX_NAME_BYTES) throw new Error('UHID name is too long')
  const descriptor = Buffer.from(reportDescriptor ?? [])
  if (descriptor.length > UHID_MAX_REPORT_DESC_BYTES) throw new Error('UHID report descriptor is too long')
  const vendorId = Math.max(0, Math.min(0xffff, Math.round(Number(options.vendorId) || 0)))
  const productId = Math.max(0, Math.min(0xffff, Math.round(Number(options.productId) || 0)))
  const buffer = Buffer.alloc(1 + 2 + 2 + 2 + 1 + nameBytes.length + 2 + descriptor.length)
  let offset = 0
  buffer.writeUInt8(TYPE_UHID_CREATE, offset); offset += 1
  buffer.writeUInt16BE(id, offset); offset += 2
  buffer.writeUInt16BE(vendorId, offset); offset += 2
  buffer.writeUInt16BE(productId, offset); offset += 2
  buffer.writeUInt8(nameBytes.length, offset); offset += 1
  nameBytes.copy(buffer, offset); offset += nameBytes.length
  buffer.writeUInt16BE(descriptor.length, offset); offset += 2
  descriptor.copy(buffer, offset)
  return buffer
}

/**
 * Encode UHID_INPUT (type, id u16, length u16, HID report bytes).
 * @param {number} id
 * @param {Buffer|Uint8Array} data
 */
export function encodeUhidInput(id, data) {
  if (!Number.isInteger(id) || id < 0 || id > 0xffff) throw new Error('UHID id must be a u16')
  const payload = Buffer.from(data ?? [])
  if (payload.length > UHID_MAX_INPUT_SIZE) throw new Error('UHID input report is too large')
  const buffer = Buffer.alloc(1 + 2 + 2 + payload.length)
  buffer.writeUInt8(TYPE_UHID_INPUT, 0)
  buffer.writeUInt16BE(id, 1)
  buffer.writeUInt16BE(payload.length, 3)
  payload.copy(buffer, 5)
  return buffer
}

/** Encode UHID_DESTROY (type, id u16). @param {number} id */
export function encodeUhidDestroy(id) {
  if (!Number.isInteger(id) || id < 0 || id > 0xffff) throw new Error('UHID id must be a u16')
  const buffer = Buffer.alloc(3)
  buffer.writeUInt8(TYPE_UHID_DESTROY, 0)
  buffer.writeUInt16BE(id, 1)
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

/** Encode GET_CLIPBOARD. copyKey 0 (COPY_KEY_NONE) reads without injecting COPY/CUT. */
export function encodeGetClipboard() {
  return Buffer.from([TYPE_GET_CLIPBOARD, 0])
}

/**
 * Encode SET_CLIPBOARD. A nonzero sequence requests an ACK_CLIPBOARD reply;
 * paste=false only replaces the clipboard and never injects PASTE.
 * @param {number} sequence
 * @param {string} text
 */
export function encodeSetClipboard(sequence, text) {
  if (!Number.isSafeInteger(sequence) || sequence <= 0) throw new Error('clipboard sequence must be a positive safe integer')
  const payload = Buffer.from(String(text), 'utf8')
  if (payload.length > CLIPBOARD_TEXT_MAX_BYTES) throw new Error('clipboard text is too large')
  const buffer = Buffer.alloc(1 + 8 + 1 + 4 + payload.length)
  buffer.writeUInt8(TYPE_SET_CLIPBOARD, 0)
  buffer.writeBigInt64BE(BigInt(sequence), 1)
  buffer.writeUInt8(0, 9)
  buffer.writeUInt32BE(payload.length, 10)
  payload.copy(buffer, 14)
  return buffer
}

/** @param {string} code @param {string} message */
function clipboardError(code, message) {
  const error = new Error(message)
  error.code = code
  return error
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
   * @param {{ logger?: object, diag?: (record: object) => void, clipboardReadTimeoutMs?: number, clipboardWriteTimeoutMs?: number, clipboardCooldownMs?: number }} [options]
   */
  constructor(options = {}) {
    this.logger = options.logger
    this.diag = options.diag ?? (() => {})
    this.clipboardReadTimeoutMs = Math.max(10, Number(options.clipboardReadTimeoutMs) || CLIPBOARD_READ_TIMEOUT_MS)
    this.clipboardWriteTimeoutMs = Math.max(10, Number(options.clipboardWriteTimeoutMs) || CLIPBOARD_WRITE_TIMEOUT_MS)
    this.clipboardCooldownMs = Math.max(0, Number.isFinite(Number(options.clipboardCooldownMs))
      ? Number(options.clipboardCooldownMs)
      : CLIPBOARD_READ_COOLDOWN_MS)
    /** @type {import('node:net').Socket|null} */
    this.socket = null
    /** Video frame size the coordinates refer to. */
    this.screen = { width: 0, height: 0 }
    /** Serializes gestures so move streams never interleave. */
    this.queue = Promise.resolve()
    this.lastGestureAt = 0
    /**
     * Injected pointers keyed by protocol pointer id, storing their last
     * video-frame coordinates. The virtual finger keeps the legacy single
     * gesture id; multi-touch uses client-provided non-negative ids.
     * @type {Map<bigint, { x: number, y: number }>}
     */
    this.pointers = new Map()
    /**
     * The synthetic mouse pointer (protocol id -1) is tracked separately
     * because Android treats it as a different input source and scrcpy-server
     * refuses to mix pointer sources in one gesture.
     */
    this.mouseButtons = 0
    this.mousePoint = { x: 0, y: 0 }
    /** Clipboard reads are serialized because GET_CLIPBOARD has no request id. */
    this.clipboardReadChain = Promise.resolve()
    /** Clipboard writes are serialized; ACKs are matched by sequence. */
    this.clipboardWriteChain = Promise.resolve()
    /** @type {{ resolve: (text: string|null) => void, reject: (error: Error) => void, timer: any }|null} */
    this.pendingRead = null
    /** @type {{ sequence: bigint, resolve: () => void, reject: (error: Error) => void, timer: any }|null} */
    this.pendingWrite = null
    this.clipboardIncoming = Buffer.alloc(0)
    this.clipboardSequence = 0
    this.clipboardCooldownUntil = 0
    /** A clipboard frame with no matching GET means answers can no longer be attributed safely. */
    this.clipboardReadPoisoned = false
  }

  /** @param {import('node:net').Socket} socket @param {{ width: number, height: number }} screen */
  attach(socket, screen) {
    this.socket = socket
    this.screen = { width: Math.max(1, screen.width | 0), height: Math.max(1, screen.height | 0) }
    this.clipboardIncoming = Buffer.alloc(0)
    this.clipboardReadPoisoned = false
    this.clipboardCooldownUntil = 0
    socket.setNoDelay?.(true)
    socket.on('data', chunk => this.#onControlData(socket, chunk))
    socket.on('close', () => this.#onControlClose(socket))
    socket.on('error', error => this.logger?.warn?.(`[android-control] control socket: ${String(error?.message ?? error)}`))
  }

  get ready() {
    return this.socket !== null && this.socket.destroyed !== true && this.socket.writable !== false
  }

  /** A virtual finger is down (long-press → drag mode). */
  get holding() {
    return this.pointers.has(POINTER_VIRTUAL_FINGER)
  }

  /** Any injected pointer is still down. */
  get hasActivePointers() {
    return this.pointers.size > 0 || this.mouseButtons !== 0
  }

  detach() {
    this.#releaseAllNow()
    this.#failClipboardPending(clipboardError('clipboard_unavailable', 'scrcpy control channel closed'))
    this.clipboardIncoming = Buffer.alloc(0)
    if (this.socket !== null) {
      this.socket.removeAllListeners('data')
      this.socket.removeAllListeners('close')
      this.socket.destroy()
      this.socket = null
    }
  }

  /**
   * @param {import('node:net').Socket} socket
   * @param {Buffer} chunk
   */
  #onControlData(socket, chunk) {
    if (this.socket !== socket) return
    this.clipboardIncoming = this.clipboardIncoming.length === 0
      ? chunk
      : Buffer.concat([this.clipboardIncoming, chunk])
    try {
      this.#drainControlData()
    } catch (error) {
      // Never log the payload: it can contain passwords or one-time codes.
      this.logger?.warn?.(`[android-control] control protocol error: ${String(error?.message ?? error)}`)
      this.diag({ event: 'control-protocol-error' })
      this.#failClipboardPending(clipboardError('clipboard_unavailable', 'scrcpy control protocol error'))
      this.clipboardIncoming = Buffer.alloc(0)
      this.clipboardReadPoisoned = true
      if (this.socket === socket) socket.destroy()
    }
  }

  /** Parse every complete scrcpy device message currently buffered. */
  #drainControlData() {
    let buffer = this.clipboardIncoming
    while (buffer.length >= 1) {
      const type = buffer[0]
      if (type === DEVICE_CLIPBOARD) {
        if (buffer.length < 5) break
        const length = buffer.readUInt32BE(1)
        if (length > CLIPBOARD_TEXT_MAX_BYTES) throw new Error('oversized clipboard frame')
        const total = 5 + length
        if (buffer.length < total) break
        const payload = buffer.subarray(5, total)
        buffer = buffer.subarray(total)
        let text
        try {
          text = clipboardDecoder.decode(payload)
        } catch {
          throw new Error('invalid clipboard text encoding')
        }
        this.#receiveClipboardText(text)
      } else if (type === DEVICE_ACK_CLIPBOARD) {
        if (buffer.length < 9) break
        const sequence = buffer.readBigInt64BE(1)
        buffer = buffer.subarray(9)
        const pending = this.pendingWrite
        if (pending !== null && pending.sequence === sequence) {
          this.pendingWrite = null
          clearTimeout(pending.timer)
          pending.resolve()
        } else {
          this.diag({ event: 'control-clipboard-ack-unmatched' })
        }
      } else if (type === DEVICE_UHID_OUTPUT) {
        if (buffer.length < 5) break
        const length = buffer.readUInt16BE(3)
        const total = 5 + length
        if (buffer.length < total) break
        buffer = buffer.subarray(total)
      } else {
        throw new Error(`unknown device message type ${type}`)
      }
    }
    this.clipboardIncoming = buffer
  }

  /** @param {string} text */
  #receiveClipboardText(text) {
    const pending = this.pendingRead
    if (pending === null) {
      // GET_CLIPBOARD is only sent with clipboard_autosync=false, so an
      // unsolicited answer cannot be paired with a request. Refuse further
      // reads until the control session is reconnected instead of risking a
      // stale clipboard being written to the browser.
      this.clipboardReadPoisoned = true
      this.diag({ event: 'control-clipboard-unexpected' })
      return
    }
    this.pendingRead = null
    clearTimeout(pending.timer)
    pending.resolve(text)
  }

  /** @param {import('node:net').Socket} socket */
  #onControlClose(socket) {
    if (this.socket !== socket) return
    this.socket = null
    this.#failClipboardPending(clipboardError('clipboard_unavailable', 'scrcpy control channel closed'))
    this.clipboardIncoming = Buffer.alloc(0)
  }

  /** @param {Error} error */
  #failClipboardPending(error) {
    const read = this.pendingRead
    if (read !== null) {
      this.pendingRead = null
      clearTimeout(read.timer)
      read.reject(error)
    }
    const write = this.pendingWrite
    if (write !== null) {
      this.pendingWrite = null
      clearTimeout(write.timer)
      write.reject(error)
    }
  }

  /**
   * Read the phone clipboard once. Resolves with null when scrcpy processed
   * the request but the clipboard has no text (the server sends no reply for
   * GET_CLIPBOARD in that case). A disconnected channel rejects.
   * @returns {Promise<string|null>}
   */
  readClipboard() {
    const run = this.clipboardReadChain.then(
      () => this.#readClipboardNow(),
      () => this.#readClipboardNow(),
    )
    this.clipboardReadChain = run.then(() => undefined, () => undefined)
    return run
  }

  /** @returns {Promise<string|null>} */
  async #readClipboardNow() {
    if (!this.ready) throw clipboardError('clipboard_unavailable', 'scrcpy control channel is not available')
    if (this.clipboardReadPoisoned) {
      throw clipboardError('clipboard_unavailable', 'reconnect the mirror before reading the clipboard again')
    }
    const cooldown = this.clipboardCooldownUntil - Date.now()
    if (cooldown > 0) await sleep(cooldown)
    if (!this.ready) throw clipboardError('clipboard_unavailable', 'scrcpy control channel is not available')
    if (this.clipboardReadPoisoned) {
      throw clipboardError('clipboard_unavailable', 'reconnect the mirror before reading the clipboard again')
    }
    return new Promise((resolve, reject) => {
      const pending = { resolve, reject, timer: null }
      pending.timer = setTimeout(() => {
        if (this.pendingRead !== pending) return
        this.pendingRead = null
        this.clipboardCooldownUntil = Date.now() + this.clipboardCooldownMs
        // The protocol has no empty-clipboard marker; this is also how a
        // non-text clipboard or a locked device surfaces.
        resolve(null)
      }, this.clipboardReadTimeoutMs)
      pending.timer.unref?.()
      this.pendingRead = pending
      try {
        this.#send(encodeGetClipboard())
      } catch (error) {
        if (this.pendingRead === pending) {
          this.pendingRead = null
          clearTimeout(pending.timer)
          reject(clipboardError('clipboard_unavailable', String(error?.message ?? error)))
        }
      }
    })
  }

  /**
   * Replace the phone clipboard without injecting PASTE. Resolves after the
   * server acknowledges the message (ACK_CLIPBOARD with our sequence).
   * @param {string} text
   * @returns {Promise<void>}
   */
  setClipboard(text) {
    const value = String(text)
    const run = this.clipboardWriteChain.then(
      () => this.#setClipboardNow(value),
      () => this.#setClipboardNow(value),
    )
    this.clipboardWriteChain = run.then(() => undefined, () => undefined)
    return run
  }

  /** @param {string} text */
  async #setClipboardNow(text) {
    if (!this.ready) throw clipboardError('clipboard_unavailable', 'scrcpy control channel is not available')
    this.clipboardSequence = this.clipboardSequence >= 9_007_199_254_740_000
      ? 1
      : this.clipboardSequence + 1
    const sequence = BigInt(this.clipboardSequence)
    const payload = encodeSetClipboard(this.clipboardSequence, text)
    await new Promise((resolve, reject) => {
      const pending = { sequence, resolve, reject, timer: null }
      pending.timer = setTimeout(() => {
        if (this.pendingWrite !== pending) return
        this.pendingWrite = null
        reject(clipboardError('clipboard_timeout', 'the phone did not acknowledge the clipboard write'))
      }, this.clipboardWriteTimeoutMs)
      pending.timer.unref?.()
      this.pendingWrite = pending
      try {
        this.#send(payload)
      } catch (error) {
        if (this.pendingWrite === pending) {
          this.pendingWrite = null
          clearTimeout(pending.timer)
          reject(clipboardError('clipboard_unavailable', String(error?.message ?? error)))
        }
      }
    })
  }

  /**
   * Lift every active pointer in insertion order. scrcpy-server turns each
   * UP after the first into ACTION_POINTER_UP itself, and removes pointers
   * only on ACTION_UP (never on ACTION_CANCEL).
   */
  #releaseAllNow() {
    const active = [...this.pointers.entries()]
    this.pointers.clear()
    for (const [pointerId, point] of active) {
      try {
        this.socket?.write(encodeTouch(ACTION_UP, pointerId, point.x, point.y, this.screen.width, this.screen.height, 0))
      } catch {
        // The socket is going away anyway.
      }
    }
    const mouseButtons = this.mouseButtons
    this.mouseButtons = 0
    if (mouseButtons !== 0) {
      const point = this.mousePoint
      let remaining = mouseButtons
      for (const bit of [MOUSE_BUTTON_BITS.middle, MOUSE_BUTTON_BITS.right, MOUSE_BUTTON_BITS.left]) {
        if ((remaining & bit) === 0) continue
        remaining &= ~bit
        try {
          this.socket?.write(encodeTouch(
            ACTION_UP, POINTER_MOUSE, point.x, point.y,
            this.screen.width, this.screen.height, 0, bit, remaining,
          ))
        } catch {
          // The socket is going away anyway.
        }
      }
    }
  }

  /** @returns {Error} */
  #busyError() {
    if (this.mouseButtons !== 0) return new Error('a mouse button is held')
    return new Error(this.holding ? 'a hold is active' : 'a touch gesture is active')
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
   * @param {unknown} button
   * @returns {number}
   */
  #mouseButtonBits(button) {
    if (button !== 'left' && button !== 'right' && button !== 'middle') {
      throw new Error(`unknown mouse button "${String(button)}"`)
    }
    return MOUSE_BUTTON_BITS[button]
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
    if (this.hasActivePointers) return Promise.reject(this.#busyError())
    return this.#enqueue(async () => {
      if (this.hasActivePointers) throw this.#busyError()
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
    if (this.hasActivePointers) return Promise.reject(this.#busyError())
    return this.#enqueue(async () => {
      if (this.hasActivePointers) throw this.#busyError()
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
      if (this.hasActivePointers) throw this.#busyError()
      const point = this.#point(x, y)
      this.#send(encodeTouch(ACTION_DOWN, POINTER_VIRTUAL_FINGER, point.x, point.y, this.screen.width, this.screen.height, 1))
      this.pointers.set(POINTER_VIRTUAL_FINGER, point)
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
      this.pointers.set(POINTER_VIRTUAL_FINGER, point)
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
      const last = this.pointers.get(POINTER_VIRTUAL_FINGER)
      const point = x === undefined || y === undefined ? last : this.#point(x, y)
      this.#send(encodeTouch(ACTION_UP, POINTER_VIRTUAL_FINGER, point.x, point.y, this.screen.width, this.screen.height, 0))
      this.pointers.delete(POINTER_VIRTUAL_FINGER)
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
    if (this.hasActivePointers) return Promise.reject(this.#busyError())
    return this.#enqueue(async () => {
      if (this.hasActivePointers) throw this.#busyError()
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
   * Apply a normalized multi-touch batch atomically. Events use pointer ids
   * chosen by the caller (non-negative, unique among active pointers) and
   * actions down/move/up only. The whole batch is validated against a
   * simulated pointer table before any frame is written.
   * @param {Array<{ pointerId: number|bigint, action: 'down'|'move'|'up', x?: number, y?: number }>} events
   */
  touchNormalized(events) {
    if (!Array.isArray(events) || events.length === 0) {
      return Promise.reject(new Error('touch events must be a non-empty array'))
    }
    return this.#enqueue(async () => {
      if (this.mouseButtons !== 0) throw this.#busyError()
      const simulated = new Map(this.pointers)
      const plan = []
      for (const event of events) {
        if (event === null || typeof event !== 'object' || Array.isArray(event)) {
          throw new Error('invalid touch event')
        }
        const action = event.action
        if (action !== 'down' && action !== 'move' && action !== 'up') {
          throw new Error(`invalid touch action "${String(action)}"`)
        }
        const pointerId = pointerIdOf(event.pointerId)
        const current = simulated.get(pointerId)
        const hasX = event.x !== undefined && event.x !== null
        const hasY = event.y !== undefined && event.y !== null
        if (hasX !== hasY) throw new Error('x and y must be provided together')
        let point
        if (action === 'up' && !hasX) {
          if (current === undefined) throw touchStateError('pointer is not down')
          point = current
        } else {
          if (typeof event.x !== 'number' || !Number.isFinite(event.x)
            || typeof event.y !== 'number' || !Number.isFinite(event.y)) {
            throw new Error('x and y must be finite numbers')
          }
          point = this.#point(
            clamp(event.x, 0, 1) * (this.screen.width - 1),
            clamp(event.y, 0, 1) * (this.screen.height - 1),
          )
        }
        if (action === 'down') {
          if (current !== undefined) throw touchStateError('pointer is already down')
          if (simulated.size >= MAX_POINTERS) throw touchStateError(`too many pointers (max ${MAX_POINTERS})`)
          simulated.set(pointerId, point)
          plan.push({ action: ACTION_DOWN, pointerId, point, pressure: 1 })
        } else if (action === 'move') {
          if (current === undefined) throw touchStateError('pointer is not down')
          simulated.set(pointerId, point)
          plan.push({ action: ACTION_MOVE, pointerId, point, pressure: 1 })
        } else {
          if (current === undefined) throw touchStateError('pointer is not down')
          simulated.delete(pointerId)
          plan.push({ action: ACTION_UP, pointerId, point, pressure: 0 })
        }
      }
      // Only start writing once the whole batch validated. Track applied
      // frames individually so a socket failure cannot desynchronize state.
      const applied = new Map(this.pointers)
      for (const item of plan) {
        this.#send(encodeTouch(
          item.action,
          item.pointerId,
          item.point.x,
          item.point.y,
          this.screen.width,
          this.screen.height,
          item.pressure,
        ))
        if (item.action === ACTION_UP) applied.delete(item.pointerId)
        else applied.set(item.pointerId, item.point)
        this.pointers = applied
      }
      return { count: plan.length }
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
    if (this.hasActivePointers) return Promise.reject(this.#busyError())
    return this.#enqueue(async () => {
      if (this.hasActivePointers) throw this.#busyError()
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
   * Move the synthetic mouse pointer without pressing a button. The server
   * injects ACTION_HOVER_MOVE with SOURCE_MOUSE for protocol pointer id -1,
   * which is what lets apps receive hover (and positions the next click).
   * @param {number} normalizedX @param {number} normalizedY
   */
  mouseHoverNormalized(normalizedX, normalizedY) {
    return this.#enqueue(async () => {
      if (this.pointers.size > 0) throw touchStateError('a touch gesture is active')
      if (this.mouseButtons !== 0) throw touchStateError('a mouse button is held')
      const point = this.#point(
        clamp(normalizedX, 0, 1) * (this.screen.width - 1),
        clamp(normalizedY, 0, 1) * (this.screen.height - 1),
      )
      this.#send(encodeTouch(ACTION_HOVER_MOVE, POINTER_MOUSE, point.x, point.y, this.screen.width, this.screen.height, 1))
      this.mousePoint = point
    })
  }

  /**
   * Move the synthetic mouse pointer. With a button down this is ACTION_MOVE
   * (dragging); without one it behaves like {@link mouseHoverNormalized}.
   * @param {number} normalizedX @param {number} normalizedY
   */
  mouseMoveNormalized(normalizedX, normalizedY) {
    return this.#enqueue(async () => {
      if (this.pointers.size > 0) throw touchStateError('a touch gesture is active')
      const point = this.#point(
        clamp(normalizedX, 0, 1) * (this.screen.width - 1),
        clamp(normalizedY, 0, 1) * (this.screen.height - 1),
      )
      const action = this.mouseButtons === 0 ? ACTION_HOVER_MOVE : ACTION_MOVE
      this.#send(encodeTouch(
        action, POINTER_MOUSE, point.x, point.y,
        this.screen.width, this.screen.height, 1, 0, this.mouseButtons,
      ))
      this.mousePoint = point
    })
  }

  /**
   * Press one mouse button at a point. The server maps left clicks to a
   * touchscreen primary press (same as scrcpy's SDK mouse mode), while right
   * and middle buttons stay SOURCE_MOUSE.
   * @param {number} normalizedX @param {number} normalizedY
   * @param {'left'|'right'|'middle'} [button]
   */
  mouseDownNormalized(normalizedX, normalizedY, button = 'left') {
    return this.#enqueue(async () => {
      const bit = this.#mouseButtonBits(button)
      if (this.pointers.size > 0) throw touchStateError('a touch gesture is active')
      if ((this.mouseButtons & bit) !== 0) throw touchStateError('mouse button is already down')
      const point = this.#point(
        clamp(normalizedX, 0, 1) * (this.screen.width - 1),
        clamp(normalizedY, 0, 1) * (this.screen.height - 1),
      )
      const buttons = this.mouseButtons | bit
      this.#send(encodeTouch(
        ACTION_DOWN, POINTER_MOUSE, point.x, point.y,
        this.screen.width, this.screen.height, 1, bit, buttons,
      ))
      this.mouseButtons = buttons
      this.mousePoint = point
      this.diag({ event: 'control-mouse-down', button, x: point.x, y: point.y })
    })
  }

  /**
   * Release one mouse button. Coordinates are optional; without them the last
   * known position is used (which is what a plain click needs).
   * @param {number} [normalizedX] @param {number} [normalizedY]
   * @param {'left'|'right'|'middle'} [button]
   */
  mouseUpNormalized(normalizedX, normalizedY, button = 'left') {
    const hasPoint = typeof normalizedX === 'number' && Number.isFinite(normalizedX)
      && typeof normalizedY === 'number' && Number.isFinite(normalizedY)
    return this.#enqueue(async () => {
      const bit = this.#mouseButtonBits(button)
      if (this.pointers.size > 0) throw touchStateError('a touch gesture is active')
      if ((this.mouseButtons & bit) === 0) throw touchStateError('mouse button is not down')
      const point = hasPoint
        ? this.#point(
            clamp(normalizedX, 0, 1) * (this.screen.width - 1),
            clamp(normalizedY, 0, 1) * (this.screen.height - 1),
          )
        : this.mousePoint
      const remaining = this.mouseButtons & ~bit
      this.#send(encodeTouch(
        ACTION_UP, POINTER_MOUSE, point.x, point.y,
        this.screen.width, this.screen.height, 0, bit, remaining,
      ))
      this.mouseButtons = remaining
      this.mousePoint = point
      this.diag({ event: 'control-mouse-up', button, x: point.x, y: point.y })
    })
  }

  /**
   * Lift every held mouse button, normally after the panel socket closes.
   */
  releaseMouse() {
    return this.#enqueue(async () => {
      if (this.mouseButtons === 0) return
      const point = this.mousePoint
      for (const bit of [MOUSE_BUTTON_BITS.middle, MOUSE_BUTTON_BITS.right, MOUSE_BUTTON_BITS.left]) {
        if ((this.mouseButtons & bit) === 0) continue
        const remaining = this.mouseButtons & ~bit
        this.#send(encodeTouch(
          ACTION_UP, POINTER_MOUSE, point.x, point.y,
          this.screen.width, this.screen.height, 0, bit, remaining,
        ))
        this.mouseButtons = remaining
      }
      this.diag({ event: 'control-mouse-release' })
    })
  }

  /**
   * Register a virtual HID device with scrcpy-server's UhidManager.
   * @param {number} id
   * @param {string} name
   * @param {Buffer|Uint8Array} reportDescriptor
   * @param {{ vendorId?: number, productId?: number }} [options]
   */
  uhidCreate(id, name, reportDescriptor, options = {}) {
    this.#send(encodeUhidCreate(id, name, reportDescriptor, options))
  }

  /**
   * Send one raw HID input report to a UHID device created on this channel.
   * @param {number} id
   * @param {Buffer|Uint8Array} data
   */
  uhidInput(id, data) {
    this.#send(encodeUhidInput(id, data))
  }

  /** Remove a UHID device created on this channel. @param {number} id */
  uhidDestroy(id) {
    this.#send(encodeUhidDestroy(id))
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

/**
 * dsh-android-control: model-facing tools for driving a physical Android phone
 * over adb (USB or Wi-Fi).
 *
 * The Host half owns one AndroidController (connection state + device
 * primitives) and registers the `android_*` tools plus the `android-control`
 * skill. It uses only public seams: `ctx.tools`, `ctx.systemPrompt`,
 * `ctx.get('skills')`, `ctx.get('attachments')` and `ctx.get('llm')`.
 * @module dsh-android-control
 */

import { appendFileSync, readFileSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { AndroidController, ADB_KEYBOARD_IME, ADB_KEYBOARD_PACKAGE, KEY_CODES } from './lib/device.js'
import { FieldHelperClient } from './lib/field-helper.js'
import { InputSessionStore, computeTextDelta } from './lib/input.js'
import { MirrorHub } from './lib/live.js'
import { ScrcpyStream, SCRCPY_VERSION } from './lib/scrcpy.js'
import { createAndroidTools } from './lib/tools.js'

export const name = 'android-control'
export const inject = ['tools', 'systemPrompt']

/** Prompt-section order: tool guidance lives in 100–199 (see system-prompt docs). */
const SECTION_ORDER = 160

/** Same-origin mirror stream consumed by `client.js`. */
const MIRROR_PATH = '/android/live.mjpg'
/** Same-origin tap endpoint used by the panel's optional control switch. */
const TAP_PATH = '/android/tap'
/** Same-origin swipe endpoint used by the panel's drag gestures. */
const SWIPE_PATH = '/android/swipe'
/** Same-origin low-latency H.264 stream (scrcpy server). */
const H264_PATH = '/android/live.h264'
/** Same-origin client diagnostics sink (appends to stream.log). */
const DIAG_PATH = '/android/diag'
/** WebSocket video stream (frame-based, avoids fetch-body buffering). */
const WS_PATH = '/android/live.ws'
/** Device information for the panel's details view. */
const INFO_PATH = '/android/info'
/** Toggles verbose diagnostics from the panel. */
const DEBUG_PATH = '/android/debug'
/** Wake the screen and dismiss a non-secure keyguard. */
const WAKE_PATH = '/android/wake'
/** Current text of the focused editable field (for panel sync). */
const FIELD_PATH = '/android/field'
/** Whether the focused window blocks screen capture (FLAG_SECURE). */
const SECURE_PATH = '/android/secure'
/** Long-press → drag: finger down, move, lift (control channel only). */
const HOLD_PATH = '/android/hold'
const MOVE_PATH = '/android/move'
const RELEASE_PATH = '/android/release'
/** adb fallback for long-press drag when no control session exists. */
const DRAG_PATH = '/android/drag'
/** Device list grouped by physical phone (USB + Wi-Fi transports). */
const DEVICES_PATH = '/android/devices'
/** Switches the active transport. */
const SELECT_PATH = '/android/select'
/** Focused-editor state (IME visibility + editor info) for the panel input bar. */
const IME_PATH = '/android/ime'
/** Panel text input: append text, delete N characters, or press Enter. */
const TEXT_PATH = '/android/text'
/** Stateful panel input: complete target text + revision, applied atomically. */
const INPUT_PATH = '/android/input'
/** Virtual-keyboard / shortcut key injection with modifiers. */
const KEY_PATH = '/android/key'
/** Persistent WebSocket key channel for low-latency capture mode. */
const KEY_WS_PATH = '/android/keys.ws'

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

/** Compute the Sec-WebSocket-Accept value for a client key. */
function websocketAccept(key) {
  return createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')
}

/** Encode one unmasked server-to-client WebSocket frame. */
function websocketFrame(opcode, payload) {
  const length = payload.length
  let header
  if (length < 126) {
    header = Buffer.from([0x80 | opcode, length])
  } else if (length < 65536) {
    header = Buffer.alloc(4)
    header[0] = 0x80 | opcode
    header[1] = 126
    header.writeUInt16BE(length, 2)
  } else {
    header = Buffer.alloc(10)
    header[0] = 0x80 | opcode
    header[1] = 127
    header.writeBigUInt64BE(BigInt(length), 2)
  }
  return Buffer.concat([header, payload])
}

/**
 * Decode masked client-to-server WebSocket frames. Capture-mode messages are
 * tiny JSON frames (unfragmented), so a minimal decoder avoids another
 * dependency while still handling split TCP chunks and multiple frames per
 * chunk.
 * @param {Buffer} buffer
 * @returns {{ frames: Array<{ opcode: number, payload: Buffer }>, rest: Buffer }}
 */
function decodeClientWebSocketFrames(buffer) {
  const frames = []
  let offset = 0
  while (buffer.length - offset >= 2) {
    const first = buffer[offset]
    const second = buffer[offset + 1]
    const fin = (first & 0x80) !== 0
    const opcode = first & 0x0f
    const masked = (second & 0x80) !== 0
    let length = second & 0x7f
    let headerLength = 2
    if (length === 126) {
      if (buffer.length - offset < 4) break
      length = buffer.readUInt16BE(offset + 2)
      headerLength = 4
    } else if (length === 127) {
      if (buffer.length - offset < 10) break
      const bigLength = buffer.readBigUInt64BE(offset + 2)
      if (bigLength > 16n * 1024n) throw new Error('WebSocket frame too large')
      length = Number(bigLength)
      headerLength = 10
    }
    if (length > 16 * 1024) throw new Error('WebSocket frame too large')
    const maskLength = masked ? 4 : 0
    const payloadOffset = offset + headerLength + maskLength
    if (buffer.length < payloadOffset + length) break
    if (!fin) throw new Error('fragmented WebSocket frames are not supported')
    const payload = Buffer.from(buffer.subarray(payloadOffset, payloadOffset + length))
    if (masked) {
      const mask = buffer.subarray(offset + headerLength, offset + headerLength + 4)
      for (let index = 0; index < payload.length; index += 1) {
        payload[index] ^= mask[index % 4]
      }
    }
    frames.push({ opcode, payload })
    offset = payloadOffset + length
  }
  return { frames, rest: buffer.subarray(offset) }
}

const GUIDANCE = 'The `android_*` tools drive a physical Android phone over adb (USB or Wi-Fi): observe with `android_screenshot` (coordinates are that image\'s pixels) or `android_ui` (element ids), act with tap/swipe/key/text/app, then observe again before deciding the next action. Load the `android-control` skill before a multi-step phone task.'

const SKILL_DESCRIPTION = 'Drive a physical Android phone over adb: screenshots for vision, taps, swipes, keys, Unicode text input, UI-tree dumps, app launch and screen state.'

/**
 * Resolve the plugin state directory.
 * @returns {string}
 */
function resolveStateDir() {
  const home = process.env.DSH_HOME?.trim()
  return join(home && home !== '' ? home : join(homedir(), '.dsh'), 'android-control')
}

/**
 * @param {import('node:http').ServerResponse} res
 * @param {number} status
 * @param {unknown} payload
 */
function sendJson(res, status, payload) {
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(JSON.stringify(payload))
}

/** @param {number} ms */
function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/**
 * Validate semantic modifier names and return them in a stable order.
 * @param {unknown} value
 * @returns {string[]}
 */
function parseModifiers(value) {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) throw new Error('modifiers must be an array')
  const result = []
  for (const item of value) {
    if (typeof item !== 'string' || MODIFIER_META[item] === undefined) {
      throw new Error(`unknown modifier "${String(item)}"`)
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

/**
 * Read and parse a small JSON request body.
 * @param {import('node:http').IncomingMessage} req
 * @param {number} [limit]
 * @returns {Promise<Record<string, unknown>>}
 */
function readJsonBody(req, limit = 4096) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        reject(new Error('request body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8')
        resolve(text === '' ? {} : JSON.parse(text))
      } catch (error) {
        reject(error)
      }
    })
    req.on('error', reject)
  })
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
 * Install the Android tools, skill and prompt guidance.
 * @param {import('@deepseek-ai/cordis').Context} ctx
 */
export function apply(ctx) {
  const controller = new AndroidController({ stateDir: resolveStateDir(), logger: ctx.logger })
  const inputSessions = new InputSessionStore()

  const mutatingTools = new Set([
    'android_screenshot',
    'android_tap',
    'android_swipe',
    'android_key',
    'android_text',
    'android_app',
    'android_screen',
    'android_shell',
  ])
  for (const definition of createAndroidTools(ctx, controller, {
    visionHint: 'A vision-capable model is required to see the image; otherwise the PNG is saved to disk.',
  })) {
    if (mutatingTools.has(definition.name) && typeof definition.execute === 'function') {
      const execute = definition.execute
      definition.execute = async (...args) => {
        // Agent tools mutate focus/text behind the panel's back; drop the
        // cached field baseline before and after so the next panel edit
        // asks the client to resync instead of applying a stale diff.
        inputSessions.invalidate()
        try {
          return await execute(...args)
        } finally {
          inputSessions.invalidate()
        }
      }
    }
    ctx.tools.register(definition)
  }

  // Self-healing: after a boot that disabled Wireless debugging, restore the
  // wireless transport as soon as USB is back, without waiting for a tool call.
  ctx.effect(() => {
    void controller.maintain()
    const timer = setInterval(() => { void controller.maintain() }, 30_000)
    timer.unref?.()
    return () => clearInterval(timer)
  }, 'android-control.maintain')

  // Phase 2: the in-browser mirror. Both routes live on the Harness web server,
  // so they keep working through the operator's SSH tunnel; the browser's
  // session cookie authorizes them and no extra port is exposed.
  // Boot order can activate this plugin before `webServer`/`connection` exist,
  // so registration rides a scoped inject instead of a one-shot get().
  // Admission is the carrier's job: `webServer` runs its `webserver/authorize`
  // hook for every HTTP and upgrade route (default policy `required`), and the
  // connection service answers it with the Host/Origin fence plus the signed
  // session check. Handlers therefore run only for admitted requests, and must
  // not re-run the fence themselves (the old `connection.requestRejection` was
  // removed in DSH 0.2.2, and a thrown call turned every panel route into 403).
  const installMirror = (scope) => {
    const webServer = scope.webServer
    const hub = new MirrorHub(controller, {
      logger: ctx.logger,
      onFrameMeta: meta => { void controller.recordMirrorState(meta) },
    })
    const debugEnabled = () => controller.config.debug === true
    const scrcpy = new ScrcpyStream(controller, {
      jarPath: new URL(`./assets/scrcpy-server-v${SCRCPY_VERSION}.jar`, import.meta.url).pathname,
      logger: ctx.logger,
      isDebug: debugEnabled,
      maxSize: controller.config.scrcpyMaxSize,
      bitRate: controller.config.scrcpyBitRate,
      maxFps: controller.config.scrcpyMaxFps,
    })
    const fieldHelper = new FieldHelperClient(controller, { logger: ctx.logger })
    /** serial -> original IME saved while the virtual keyboard window is open */
    const imeBackups = new Map()
    /**
     * Apply one integral text edit. With the scrcpy control channel available
     * and an ASCII insertion, all backspaces/text/Enter stay inside one
     * control-queue task; otherwise the whole edit runs inside one adb
     * exclusive section. Callers serialize edits through inputSessions.run().
     * @param {{ backspaces?: number, text?: string, submit?: boolean }} edit
     * @returns {Promise<'scrcpy'|'adb'>}
     */
    const applyTextEdit = async (edit = {}) => {
      const backspaces = Math.max(0, Math.floor(Number(edit.backspaces) || 0))
      const text = String(edit.text ?? '')
      const submit = edit.submit === true
      const ensureEnd = edit.ensureEnd === true
      const asciiOnly = /^[\x20-\x7E\n]*$/.test(text)
      const control = scrcpy.control
      if (control !== null && control.ready && asciiOnly) {
        await control.applyTextEdit({ backspaces, text, submit, moveEnd: ensureEnd })
        return 'scrcpy'
      }
      await controller.exclusive(async () => {
        const device = await controller.resolve()
        await controller.ensureAwake(device.serial)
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
      return 'adb'
    }
    /**
     * Inject one Android keycode with modifiers/repeat. Shared by the HTTP
     * `/android/key` route and the persistent capture WebSocket.
     * @param {Record<string, unknown>} body
     */
    const injectKey = async (body) => {
      let keycode
      if (typeof body?.keycode === 'number') {
        keycode = body.keycode
      } else if (typeof body?.key === 'string') {
        const name = body.key.toLowerCase()
        keycode = /^\d+$/.test(name) ? Number(name) : KEY_CODES[name]
      }
      if (!Number.isInteger(keycode) || keycode <= 0 || keycode > 400) {
        const error = new Error('valid keycode (1-400) or key name required')
        error.status = 400
        throw error
      }
      let modifiers
      try {
        modifiers = parseModifiers(body.modifiers)
      } catch (error) {
        error.status = 400
        throw error
      }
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
          if (modifiers.length === 0) {
            const codes = Array.from({ length: repeat }, () => String(keycode)).join(' ')
            await controller.shell(device.serial, `input keyevent ${codes}`)
          } else {
            const modKeys = modifiers.map(name => MODIFIER_KEYCODES[name]).join(' ')
            for (let index = 0; index < repeat; index += 1) {
              await controller.shell(device.serial, `input keycombination -t 50 ${modKeys} ${keycode}`)
            }
          }
        })
        via = 'adb'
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
    const register = (route, label) => scope.effect(() => {
      try {
        const dispose = webServer.register(route)
        ctx.logger?.info?.(`[android-control] mirror route ready: ${route.path}`)
        return dispose
      } catch (error) {
        ctx.logger?.warn?.(`[android-control] cannot register ${route.path}: ${String(error?.message ?? error)}`)
        return () => {}
      }
    }, label)

    const registerUpgradeRoute = (route, label) => scope.effect(() => {
      try {
        const dispose = webServer.registerUpgrade(route)
        ctx.logger?.info?.(`[android-control] upgrade route ready: ${route.path}`)
        return dispose
      } catch (error) {
        ctx.logger?.warn?.(`[android-control] cannot register ${route.path}: ${String(error?.message ?? error)}`)
        return () => {}
      }
    }, label)

    register({
      kind: 'exact',
      path: MIRROR_PATH,
      handler: (req, res) => {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          res.writeHead(405, { allow: 'GET, HEAD' }).end()
          return
        }
        res.writeHead(200, {
          'content-type': 'multipart/x-mixed-replace; boundary=frame',
          'cache-control': 'no-store, no-cache, must-revalidate',
          'pragma': 'no-cache',
          'x-accel-buffering': 'no',
          connection: 'keep-alive',
        })
        if (req.method === 'HEAD') {
          res.end()
          return
        }
        const write = (frame) => {
          if (res.writableEnded || res.destroyed) return
          res.write(`--frame\r\ncontent-type: ${frame.mediaType}\r\ncontent-length: ${frame.data.length}\r\n\r\n`)
          res.write(frame.data)
          res.write('\r\n')
        }
        const unsubscribe = hub.subscribe(write)
        req.on('close', unsubscribe)
        res.on('close', unsubscribe)
      },
    }, `android-control: GET ${MIRROR_PATH}`)

    register({
      kind: 'exact',
      path: TAP_PATH,
      handler: async (req, res) => {
        if (req.method !== 'POST') {
          res.writeHead(405, { allow: 'POST' }).end()
          return
        }
        let body
        try {
          body = await readJsonBody(req)
        } catch (error) {
          sendJson(res, 400, { ok: false, message: String(error?.message ?? error) })
          return
        }
        const x = Number(body.x)
        const y = Number(body.y)
        if (!Number.isFinite(x) || !Number.isFinite(y)) {
          sendJson(res, 400, { ok: false, message: 'x and y must be numbers' })
          return
        }
        // The panel sends normalized 0..1 coordinates; the video is a scaled
        // capture of the whole display, so only the device size is needed.
        // (The H.264 stream does not populate the MJPEG hub, hence no frame.)
        const normalized = body.normalized === true
        const frame = hub.lastFrame
        if (!normalized && !frame) {
          sendJson(res, 409, { ok: false, message: 'no mirror frame yet' })
          return
        }
        const requestStartedAt = Date.now()
        const holdMs = Math.max(0, Math.min(5000, Number(body.holdMs) || 0))
        const longPress = holdMs >= 250
        const control = scrcpy.control
        if (normalized && control !== null && control.ready) {
          try {
            if (longPress) await control.longPressNormalized(x, y, holdMs)
            else await control.tapNormalized(x, y)
            sendJson(res, 200, {
              ok: true,
              via: 'scrcpy',
              ...(longPress ? { holdMs } : {}),
              latencyMs: Date.now() - requestStartedAt,
            })
            return
          } catch (error) {
            ctx.logger?.warn?.(`[android-control] scrcpy tap failed, falling back to adb: ${String(error?.message ?? error)}`)
          }
        }
        try {
          let point = null
          await controller.exclusive(async () => {
            const device = await controller.resolve()
            await controller.ensureAwake(device.serial)
            if (normalized) {
              const size = await controller.deviceSize(device.serial)
              point = {
                x: Math.round(Math.min(1, Math.max(0, x)) * (size.width - 1)),
                y: Math.round(Math.min(1, Math.max(0, y)) * (size.height - 1)),
              }
            } else {
              point = devicePoint(frame, x, y, false)
            }
            // `input swipe x y x y <ms>` is the standard adb long-press.
            await controller.shell(
              device.serial,
              longPress
                ? `input swipe ${point.x} ${point.y} ${point.x} ${point.y} ${holdMs}`
                : `input tap ${point.x} ${point.y}`,
            )
          })
          sendJson(res, 200, {
            ok: true,
            via: 'adb',
            x: point.x,
            y: point.y,
            ...(longPress ? { holdMs } : {}),
            latencyMs: Date.now() - requestStartedAt,
          })
        } catch (error) {
          sendJson(res, 500, { ok: false, message: String(error?.message ?? error) })
        }
      },
    }, `android-control: POST ${TAP_PATH}`)

    registerUpgradeRoute({
      path: WS_PATH,
      // The carrier admitted the upgrade (fence + session) before this handler.
      handler: (req, socket) => {
        const key = req.headers['sec-websocket-key']
        if (typeof key !== 'string') {
          socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
          return
        }
        socket.write(
          'HTTP/1.1 101 Switching Protocols\r\n'
          + 'Upgrade: websocket\r\n'
          + 'Connection: Upgrade\r\n'
          + `Sec-WebSocket-Accept: ${websocketAccept(key)}\r\n\r\n`,
        )
        socket.setNoDelay(true)
        const requested = new URL(req.url ?? '/', 'http://localhost').searchParams.get('codec')
        const requestedCodec = requested === 'h265' ? 'h265' : 'h264'
        const diag = (record) => {
          if (!debugEnabled()) return
          try {
            appendFileSync(join(controller.stateDir, 'stream.log'), `${new Date().toISOString()} ws ${JSON.stringify(record)}\n`)
          } catch {
            // Diagnostics only.
          }
        }
        diag({ event: 'ws-open', requestedCodec })
        const unsubscribe = scrcpy.subscribe((event) => {
          if (socket.destroyed) return
          if (event.type === 'error') {
            diag({ event: 'ws-stream-error', message: event.message })
            socket.destroy()
            return
          }
          if (event.type === 'meta') {
            diag({ event: 'ws-meta', codec: event.codec, description: event.description !== null && event.description !== undefined })
            socket.write(websocketFrame(0x1, Buffer.from(JSON.stringify({
              v: 1,
              codec: event.codec,
              width: event.width,
              height: event.height,
              description: event.description ? Buffer.from(event.description).toString('base64') : null,
            }))))
            return
          }
          if (event.type === 'packet') {
            if (!event.config) diag({ event: 'ws-first-packet', key: event.key, bytes: event.payload.length })
            socket.write(websocketFrame(0x2, Buffer.concat([event.header, event.payload])))
          }
        }, requestedCodec)
        const cleanup = () => {
          diag({ event: 'ws-close' })
          unsubscribe()
        }
        socket.on('close', cleanup)
        socket.on('error', cleanup)
        // A client close frame is enough to tear the stream down.
        socket.on('data', (chunk) => {
          if (chunk.length > 0 && (chunk[0] & 0x0f) === 0x8) socket.destroy()
        })
      },
    }, `android-control: WS ${WS_PATH}`)

    let infoCache = null
    const readDeviceInfo = async () => {
      if (infoCache !== null && Date.now() - infoCache.at < 60_000) return infoCache.data
      const device = await controller.resolve()
      const serial = device.serial
      const read = async (command) => {
        try {
          return String(await controller.shell(serial, command) ?? '').trim()
        } catch {
          return ''
        }
      }
      const model = await read('getprop ro.product.model')
      const brand = await read('getprop ro.product.brand')
      const android = await read('getprop ro.build.version.release')
      let name = await read('settings get global device_name')
      if (name === '' || name === 'null') name = await read('settings get secure bluetooth_name')
      const size = await controller.deviceSize(serial)
      const data = {
        model: model === '' ? 'Android' : model,
        brand,
        android,
        name: name === 'null' ? '' : name,
        deviceWidth: size.width,
        deviceHeight: size.height,
      }
      infoCache = { at: Date.now(), data }
      return data
    }

    register({
      kind: 'exact',
      path: INFO_PATH,
      handler: async (req, res) => {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          res.writeHead(405, { allow: 'GET, HEAD' }).end()
          return
        }
        if (req.method === 'HEAD') {
          res.writeHead(200, { 'content-type': 'application/json' }).end()
          return
        }
        try {
          sendJson(res, 200, { ...(await readDeviceInfo()), debug: debugEnabled() })
        } catch (error) {
          sendJson(res, 500, { ok: false, message: String(error?.message ?? error) })
        }
      },
    }, `android-control: GET ${INFO_PATH}`)

    let imeCache = null
    const readImeState = async (force = false) => {
      if (!force && imeCache !== null && Date.now() - imeCache.at < 400) return imeCache.data
      const device = await controller.resolve()
      const serial = device.serial
      const dump = String(await controller.shell(serial, 'dumpsys input_method') ?? '')
      const shown = /mIsInputViewShown=true/.test(dump)
      const editor = /mInputEditorInfo:\s*inputType=(0x[0-9a-f]+)\s+imeOptions=(0x[0-9a-f]+)/i.exec(dump)
      const dedicated = /mInputEditorInfo:[^\n]*\bfieldId=(0x[0-9a-f]+)/i.exec(dump)
      const named = /mInputEditorInfo:[^\n]*\bfieldName=([^\s]+)/i.exec(dump)
      const servedView = /mServedView=([^\s},]+)/.exec(dump)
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
        fieldId: dedicated === null ? '' : dedicated[1],
        fieldName,
      }
      imeCache = { at: Date.now(), data }
      return data
    }

    const readControlPoint = async (req) => {
      const body = await readJsonBody(req, 8 * 1024)
      return {
        x: Math.min(1, Math.max(0, Number(body.x) || 0)),
        y: Math.min(1, Math.max(0, Number(body.y) || 0)),
      }
    }

    /**
     * Read the focused field and make it the panel's editable baseline.
     * Optionally moves the cursor to the end first/afterwards so the panel's
     * end-of-field model matches the phone.
     */
    const prepareInputField = async (req, res) => {
      let body
      try {
        body = await readJsonBody(req, 4 * 1024)
      } catch (error) {
        sendJson(res, 400, { ok: false, message: String(error?.message ?? error) })
        return
      }
      const cursorEnd = body.cursorEnd !== false
      const startedAt = Date.now()
      try {
        const resolved = await controller.resolve()
        const serial = resolved.serial
        const result = await inputSessions.run(serial, () => controller.exclusive(async () => {
          const active = await controller.resolve()
          if (active.serial !== serial) throw new Error('active device changed while preparing input')
          await controller.ensureAwake(serial)
          const ime = await readImeState(true)
          const helperField = await fieldHelper.readField(serial)
          let field
          let fieldReader = 'uiautomator'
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
        sendJson(res, 200, result)
      } catch (error) {
        sendJson(res, 500, { ok: false, message: String(error?.message ?? error) })
      }
    }

    register({
      kind: 'exact',
      path: WAKE_PATH,
      handler: async (req, res) => {
        if (req.method !== 'POST') {
          res.writeHead(405, { allow: 'POST' }).end()
          return
        }
        inputSessions.invalidate()
        const startedAt = Date.now()
        try {
          let state = null
          await controller.exclusive(async () => {
            const device = await controller.resolve()
            state = await controller.ensureAwake(device.serial)
          })
          // A woken screen should produce frames again; nudge the encoder by
          // keeping the existing session (i-frame-interval=1 already forces IDRs).
          sendJson(res, 200, { ok: true, locked: state?.locked === true, latencyMs: Date.now() - startedAt })
        } catch (error) {
          sendJson(res, 500, { ok: false, message: String(error?.message ?? error) })
        }
      },
    }, `android-control: POST ${WAKE_PATH}`)

    register({
      kind: 'exact',
      path: FIELD_PATH,
      handler: async (req, res) => {
        if (req.method === 'POST') {
          await prepareInputField(req, res)
          return
        }
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          res.writeHead(405, { allow: 'GET, HEAD, POST' }).end()
          return
        }
        if (req.method === 'HEAD') {
          res.writeHead(200, { 'content-type': 'application/json' }).end()
          return
        }
        try {
          const device = await controller.resolve()
          sendJson(res, 200, await controller.focusedFieldText(device.serial))
        } catch (error) {
          sendJson(res, 500, { ok: false, message: String(error?.message ?? error) })
        }
      },
    }, `android-control: GET ${FIELD_PATH}`)

    let secureCache = null
    register({
      kind: 'exact',
      path: SECURE_PATH,
      handler: async (req, res) => {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          res.writeHead(405, { allow: 'GET, HEAD' }).end()
          return
        }
        if (req.method === 'HEAD') {
          res.writeHead(200, { 'content-type': 'application/json' }).end()
          return
        }
        try {
          if (secureCache === null || Date.now() - secureCache.at > 1000) {
            const device = await controller.resolve()
            const state = await controller.secureWindow(device.serial)
            secureCache = { at: Date.now(), data: state }
          }
          sendJson(res, 200, { ...secureCache.data, at: secureCache.at })
        } catch (error) {
          sendJson(res, 500, { ok: false, message: String(error?.message ?? error) })
        }
      },
    }, `android-control: GET ${SECURE_PATH}`)

    register({
      kind: 'exact',
      path: HOLD_PATH,
      handler: async (req, res) => {
        if (req.method !== 'POST') {
          res.writeHead(405, { allow: 'POST' }).end()
          return
        }
        const control = scrcpy.control
        if (control === null || control.ready !== true) {
          sendJson(res, 409, { ok: false, message: 'control channel not ready' })
          return
        }
        try {
          const point = await readControlPoint(req)
          inputSessions.invalidate()
          await control.holdNormalized(point.x, point.y)
          sendJson(res, 200, { ok: true, via: 'scrcpy' })
        } catch (error) {
          sendJson(res, 500, { ok: false, message: String(error?.message ?? error) })
        }
      },
    }, `android-control: POST ${HOLD_PATH}`)

    register({
      kind: 'exact',
      path: MOVE_PATH,
      handler: async (req, res) => {
        if (req.method !== 'POST') {
          res.writeHead(405, { allow: 'POST' }).end()
          return
        }
        const control = scrcpy.control
        if (control === null || control.ready !== true) {
          sendJson(res, 409, { ok: false, message: 'control channel not ready' })
          return
        }
        try {
          const point = await readControlPoint(req)
          await control.moveToNormalized(point.x, point.y)
          sendJson(res, 200, { ok: true, via: 'scrcpy' })
        } catch (error) {
          sendJson(res, 500, { ok: false, message: String(error?.message ?? error) })
        }
      },
    }, `android-control: POST ${MOVE_PATH}`)

    register({
      kind: 'exact',
      path: RELEASE_PATH,
      handler: async (req, res) => {
        if (req.method !== 'POST') {
          res.writeHead(405, { allow: 'POST' }).end()
          return
        }
        const control = scrcpy.control
        if (control === null || control.ready !== true) {
          sendJson(res, 200, { ok: true, via: 'none' })
          return
        }
        try {
          const point = await readControlPoint(req).catch(() => ({ x: undefined, y: undefined }))
          if (point.x === undefined || point.y === undefined) await control.release()
          else await control.releaseNormalized(point.x, point.y)
          sendJson(res, 200, { ok: true, via: 'scrcpy' })
        } catch (error) {
          sendJson(res, 500, { ok: false, message: String(error?.message ?? error) })
        }
      },
    }, `android-control: POST ${RELEASE_PATH}`)

    register({
      kind: 'exact',
      path: DRAG_PATH,
      handler: async (req, res) => {
        if (req.method !== 'POST') {
          res.writeHead(405, { allow: 'POST' }).end()
          return
        }
        let body
        try {
          body = await readJsonBody(req, 8 * 1024)
        } catch (error) {
          sendJson(res, 400, { ok: false, message: String(error?.message ?? error) })
          return
        }
        const fromX = Math.min(1, Math.max(0, Number(body.fromX) || 0))
        const fromY = Math.min(1, Math.max(0, Number(body.fromY) || 0))
        const toX = Math.min(1, Math.max(0, Number(body.toX) || 0))
        const toY = Math.min(1, Math.max(0, Number(body.toY) || 0))
        const durationMs = Math.max(600, Math.min(5000, Number(body.durationMs) || 1000))
        inputSessions.invalidate()
        const startedAt = Date.now()
        try {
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
          sendJson(res, 200, { ok: true, via: 'adb', from: points?.from, to: points?.to, durationMs, latencyMs: Date.now() - startedAt })
        } catch (error) {
          sendJson(res, 500, { ok: false, message: String(error?.message ?? error) })
        }
      },
    }, `android-control: POST ${DRAG_PATH}`)

    register({
      kind: 'exact',
      path: DEVICES_PATH,
      handler: async (req, res) => {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          res.writeHead(405, { allow: 'GET, HEAD' }).end()
          return
        }
        if (req.method === 'HEAD') {
          res.writeHead(200, { 'content-type': 'application/json' }).end()
          return
        }
        try {
          const devices = await controller.listDeviceGroups()
          sendJson(res, 200, { devices })
        } catch (error) {
          sendJson(res, 500, { ok: false, message: String(error?.message ?? error) })
        }
      },
    }, `android-control: GET ${DEVICES_PATH}`)

    register({
      kind: 'exact',
      path: SELECT_PATH,
      handler: async (req, res) => {
        if (req.method !== 'POST') {
          res.writeHead(405, { allow: 'POST' }).end()
          return
        }
        let body
        try {
          body = await readJsonBody(req, 8 * 1024)
        } catch (error) {
          sendJson(res, 400, { ok: false, message: String(error?.message ?? error) })
          return
        }
        const serial = typeof body.serial === 'string' ? body.serial : ''
        if (serial === '') {
          sendJson(res, 400, { ok: false, message: 'serial is required' })
          return
        }
        try {
          const device = await controller.selectDevice(serial)
          inputSessions.invalidate()
          ctx.logger?.info?.(`[android-control] active device → ${serial} (${device.transport})`)
          sendJson(res, 200, { ok: true, serial: device.serial, transport: device.transport })
        } catch (error) {
          sendJson(res, 409, { ok: false, message: String(error?.message ?? error) })
        }
      },
    }, `android-control: POST ${SELECT_PATH}`)

    register({
      kind: 'exact',
      path: IME_PATH,
      handler: async (req, res) => {
        if (req.method === 'POST') {
          let body
          try {
            body = await readJsonBody(req, 4 * 1024)
          } catch (error) {
            sendJson(res, 400, { ok: false, message: String(error?.message ?? error) })
            return
          }
          const action = typeof body.action === 'string' ? body.action : ''
          if (action !== 'use-adb-keyboard' && action !== 'restore-adb-keyboard') {
            sendJson(res, 400, { ok: false, message: 'action must be use-adb-keyboard or restore-adb-keyboard' })
            return
          }
          try {
            let result = null
            await controller.exclusive(async () => {
              const device = await controller.resolve()
              const serial = device.serial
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
              await delay(180)
              const after = (await controller.shell(serial, 'settings get secure default_input_method')).trim()
              result = { ok: true, action, restored: true, current: after, previous: ADB_KEYBOARD_IME }
            })
            sendJson(res, 200, result)
          } catch (error) {
            sendJson(res, 500, { ok: false, message: String(error?.message ?? error) })
          }
          return
        }
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          res.writeHead(405, { allow: 'GET, HEAD, POST' }).end()
          return
        }
        if (req.method === 'HEAD') {
          res.writeHead(200, { 'content-type': 'application/json' }).end()
          return
        }
        try {
          sendJson(res, 200, await readImeState())
        } catch (error) {
          sendJson(res, 500, { ok: false, message: String(error?.message ?? error) })
        }
      },
    }, `android-control: GET/POST ${IME_PATH}`)

    register({
      kind: 'exact',
      path: KEY_PATH,
      handler: async (req, res) => {
        if (req.method !== 'POST') {
          res.writeHead(405, { allow: 'POST' }).end()
          return
        }
        let body
        try {
          body = await readJsonBody(req, 4 * 1024)
        } catch (error) {
          sendJson(res, 400, { ok: false, message: String(error?.message ?? error) })
          return
        }
        try {
          sendJson(res, 200, await injectKey(body))
        } catch (error) {
          sendJson(res, error.status ?? 500, { ok: false, message: String(error?.message ?? error) })
        }
      },
    }, `android-control: POST ${KEY_PATH}`)

    registerUpgradeRoute({
      path: KEY_WS_PATH,
      // Capture-mode key stream: a persistent WebSocket avoids per-key HTTP
      // round trips. Messages are ordered; the client does not wait for acks.
      handler: (req, socket) => {
        const key = req.headers['sec-websocket-key']
        if (typeof key !== 'string') {
          socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
          return
        }
        socket.write(
          'HTTP/1.1 101 Switching Protocols\r\n'
          + 'Upgrade: websocket\r\n'
          + 'Connection: Upgrade\r\n'
          + `Sec-WebSocket-Accept: ${websocketAccept(key)}\r\n\r\n`,
        )
        socket.setNoDelay(true)
        let buffer = Buffer.alloc(0)
        let chain = Promise.resolve()
        const sendError = (message) => {
          if (socket.destroyed) return
          try {
            socket.write(websocketFrame(0x1, Buffer.from(JSON.stringify({ error: message }))))
          } catch {
            // The socket is gone; nothing else to do.
          }
        }
        const enqueueMessage = (payload) => {
          let body
          try {
            body = JSON.parse(payload.toString('utf8'))
          } catch {
            sendError('invalid key message')
            return
          }
          chain = chain
            .then(async () => {
              if (socket.destroyed) return
              await injectKey(body)
            })
            .catch((error) => {
              sendError(String(error?.message ?? error))
            })
        }
        socket.on('data', (chunk) => {
          buffer = Buffer.concat([buffer, chunk])
          let decoded
          try {
            decoded = decodeClientWebSocketFrames(buffer)
          } catch (error) {
            sendError(String(error?.message ?? error))
            socket.destroy()
            return
          }
          buffer = decoded.rest
          for (const frame of decoded.frames) {
            if (frame.opcode === 0x8) {
              socket.end()
              return
            }
            if (frame.opcode === 0x9) {
              if (!socket.destroyed) socket.write(websocketFrame(0xA, frame.payload))
              continue
            }
            if (frame.opcode === 0xA) continue
            if (frame.opcode === 0x1 || frame.opcode === 0x2) enqueueMessage(frame.payload)
          }
        })
        socket.on('close', () => { buffer = Buffer.alloc(0) })
        socket.on('error', () => {})
      },
    }, `android-control: WS ${KEY_WS_PATH}`)

    register({
      kind: 'exact',
      path: TEXT_PATH,
      handler: async (req, res) => {
        if (req.method !== 'POST') {
          res.writeHead(405, { allow: 'POST' }).end()
          return
        }
        let body
        try {
          body = await readJsonBody(req, 16 * 1024)
        } catch (error) {
          sendJson(res, 400, { ok: false, message: String(error?.message ?? error) })
          return
        }
        const backspaces = Math.max(0, Math.min(200, Number(body.backspaces) || 0))
        const text = typeof body.text === 'string' ? body.text : ''
        const submit = body.submit === true
        if (backspaces === 0 && text === '' && !submit) {
          sendJson(res, 400, { ok: false, message: 'nothing to send' })
          return
        }
        const startedAt = Date.now()
        try {
          const resolved = await controller.resolve()
          const via = await inputSessions.run(resolved.serial, async () => {
            // Legacy callers bypass the stateful session; any existing panel
            // baseline is stale after this write.
            inputSessions.invalidate(resolved.serial)
            return applyTextEdit({ backspaces, text, submit })
          })
          sendJson(res, 200, { ok: true, via, latencyMs: Date.now() - startedAt })
        } catch (error) {
          sendJson(res, 500, { ok: false, message: String(error?.message ?? error) })
        }
      },
    }, `android-control: POST ${TEXT_PATH}`)

    register({
      kind: 'exact',
      path: INPUT_PATH,
      handler: async (req, res) => {
        if (req.method !== 'POST') {
          res.writeHead(405, { allow: 'POST' }).end()
          return
        }
        let body
        try {
          body = await readJsonBody(req, 256 * 1024)
        } catch (error) {
          sendJson(res, 400, { ok: false, message: String(error?.message ?? error) })
          return
        }
        const sessionId = typeof body.sessionId === 'string' ? body.sessionId : ''
        const revision = Number(body.revision)
        const text = typeof body.text === 'string' ? body.text : null
        const submit = body.submit === true
        if (sessionId === '' || !Number.isInteger(revision) || revision < 0 || text === null || text.length > 200_000) {
          sendJson(res, 400, { ok: false, message: 'sessionId, non-negative integer revision and text are required' })
          return
        }
        const startedAt = Date.now()
        try {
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
            const delta = computeTextDelta(session.text, text)
            let via = 'none'
            try {
              if (delta.backspaces > 0 || delta.text !== '' || submit) {
                via = await applyTextEdit({ backspaces: delta.backspaces, text: delta.text, submit, ensureEnd: true })
              }
            } catch (error) {
              // The phone may have received part of the edit; force a resync
              // before accepting more panel input.
              session.known = false
              return { status: 500, payload: { ok: false, needResync: true, message: String(error?.message ?? error) } }
            }
            session.text = text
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
          sendJson(res, outcome.status, outcome.payload)
        } catch (error) {
          sendJson(res, 500, { ok: false, message: String(error?.message ?? error) })
        }
      },
    }, `android-control: POST ${INPUT_PATH}`)

    register({
      kind: 'exact',
      path: DEBUG_PATH,
      handler: async (req, res) => {
        if (req.method !== 'POST') {
          res.writeHead(405, { allow: 'POST' }).end()
          return
        }
        try {
          const body = await readJsonBody(req)
          controller.config.debug = body.on === true
          try {
            await writeFile(join(controller.stateDir, 'config.json'), `${JSON.stringify(controller.config, null, 2)}\n`, 'utf8')
          } catch {
            // Persisting is best effort; the in-memory switch still applies.
          }
          ctx.logger?.info?.(`[android-control] diagnostics ${controller.config.debug ? 'enabled' : 'disabled'}`)
          sendJson(res, 200, { ok: true, debug: controller.config.debug })
        } catch (error) {
          sendJson(res, 400, { ok: false, message: String(error?.message ?? error) })
        }
      },
    }, `android-control: POST ${DEBUG_PATH}`)

    register({
      kind: 'exact',
      path: DIAG_PATH,
      handler: async (req, res) => {
        if (req.method !== 'POST') {
          res.writeHead(405, { allow: 'POST' }).end()
          return
        }
        // Diagnostics are inert unless the debug switch is on.
        if (!debugEnabled()) {
          req.resume()
          res.writeHead(204).end()
          return
        }
        try {
          const body = await readJsonBody(req)
          appendFileSync(join(controller.stateDir, 'stream.log'), `${new Date().toISOString()} client ${JSON.stringify(body)}\n`)
        } catch {
          // Diagnostics only.
        }
        res.writeHead(204).end()
      },
    }, `android-control: POST ${DIAG_PATH}`)

    register({
      kind: 'exact',
      path: H264_PATH,
      handler: (req, res) => {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          res.writeHead(405, { allow: 'GET, HEAD' }).end()
          return
        }
        if (req.method === 'HEAD') {
          res.writeHead(200, { 'content-type': 'application/octet-stream' }).end()
          return
        }
        const requested = new URL(req.url ?? '/', 'http://localhost').searchParams.get('codec')
        const requestedCodec = requested === 'h265' ? 'h265' : 'h264'
        const diag = (record) => {
          if (!debugEnabled()) return
          try {
            appendFileSync(join(controller.stateDir, 'stream.log'), `${new Date().toISOString()} route ${JSON.stringify(record)}\n`)
          } catch {
            // Diagnostics must never break the stream.
          }
        }
        diag({ event: 'route-open' })
        let started = false
        let sentPackets = 0
        let sentBytes = 0
        let sentKey = false
        const pending = []
        const unsubscribe = scrcpy.subscribe((event) => {
          if (res.writableEnded || res.destroyed) return
          if (event.type === 'error') {
            res.destroy()
            return
          }
          if (!started) {
            if (event.type !== 'meta') {
              if (event.type === 'packet') pending.push(event)
              return
            }
            started = true
            diag({ event: 'route-meta', codec: event.codec, description: event.description !== null && event.description !== undefined })
            res.writeHead(200, {
              'content-type': 'application/octet-stream',
              'cache-control': 'no-store',
              'pragma': 'no-cache',
              'x-accel-buffering': 'no',
              connection: 'keep-alive',
            })
            res.write(`${JSON.stringify({
              v: 1,
              codec: event.codec,
              width: event.width,
              height: event.height,
              // avcC for H.264: lets hardware-backed decoders skip in-band SPS/PPS.
              description: event.description ? Buffer.from(event.description).toString('base64') : null,
            })}\n`)
            for (const packet of pending) {
              res.write(packet.header)
              res.write(packet.payload)
            }
            pending.length = 0
            return
          }
          if (event.type === 'packet') {
            res.write(event.header)
            res.write(event.payload)
            sentPackets += 1
            sentBytes += 12 + event.payload.length
            if (!event.config && event.key && !sentKey) {
              sentKey = true
              diag({ event: 'route-key', sentPackets, bytes: event.payload.length })
            }
          }
        }, requestedCodec)
        const closeRoute = () => {
          diag({ event: 'route-close', sentPackets, sentBytes, sentKey })
          unsubscribe()
        }
        req.on('close', closeRoute)
        res.on('close', closeRoute)
      },
    }, `android-control: GET ${H264_PATH}`)

    register({
      kind: 'exact',
      path: SWIPE_PATH,
      handler: async (req, res) => {
        if (req.method !== 'POST') {
          res.writeHead(405, { allow: 'POST' }).end()
          return
        }
        let body
        try {
          body = await readJsonBody(req)
        } catch (error) {
          sendJson(res, 400, { ok: false, message: String(error?.message ?? error) })
          return
        }
        const values = [body.fromX, body.fromY, body.toX, body.toY].map(Number)
        if (values.some(value => !Number.isFinite(value))) {
          sendJson(res, 400, { ok: false, message: 'fromX, fromY, toX and toY must be numbers' })
          return
        }
        const durationMs = Math.round(Math.min(2_000, Math.max(50, Number(body.durationMs) || 300)))
        const normalized = body.normalized === true
        const frame = hub.lastFrame
        if (!normalized && !frame) {
          sendJson(res, 409, { ok: false, message: 'no mirror frame yet' })
          return
        }
        const requestStartedAt = Date.now()
        const swipeControl = scrcpy.control
        if (normalized && swipeControl !== null && swipeControl.ready) {
          try {
            await swipeControl.swipeNormalized(values[0], values[1], values[2], values[3], durationMs)
            sendJson(res, 200, { ok: true, via: 'scrcpy', durationMs, latencyMs: Date.now() - requestStartedAt })
            return
          } catch (error) {
            ctx.logger?.warn?.(`[android-control] scrcpy swipe failed, falling back to adb: ${String(error?.message ?? error)}`)
          }
        }
        try {
          let from = null
          let to = null
          await controller.exclusive(async () => {
            const device = await controller.resolve()
            await controller.ensureAwake(device.serial)
            if (normalized) {
              const size = await controller.deviceSize(device.serial)
              const map = (px, py) => ({
                x: Math.round(Math.min(1, Math.max(0, px)) * (size.width - 1)),
                y: Math.round(Math.min(1, Math.max(0, py)) * (size.height - 1)),
              })
              from = map(values[0], values[1])
              to = map(values[2], values[3])
            } else {
              from = devicePoint(frame, values[0], values[1], false)
              to = devicePoint(frame, values[2], values[3], false)
            }
            await controller.shell(device.serial, `input swipe ${from.x} ${from.y} ${to.x} ${to.y} ${durationMs}`)
          })
          sendJson(res, 200, { ok: true, via: 'adb', from, to, durationMs, latencyMs: Date.now() - requestStartedAt })
        } catch (error) {
          sendJson(res, 500, { ok: false, message: String(error?.message ?? error) })
        }
      },
    }, `android-control: POST ${SWIPE_PATH}`)
  }

  if (typeof ctx.inject === 'function') {
    ctx.inject(['webServer', 'connection'], installMirror)
  } else {
    const webServer = ctx.get('webServer')
    // `connection` is not used here, but without it `webserver/authorize` has no
    // admission provider and every registered route would answer 503.
    const connection = ctx.get('connection')
    if (webServer && connection) {
      installMirror({ webServer, connection, effect: (fn, label) => ctx.effect(fn, label) })
    } else {
      ctx.logger?.warn?.('[android-control] webServer or connection service unavailable: the live mirror stays disabled')
    }
  }

  ctx.systemPrompt.section({
    name: 'tool:android-control',
    order: SECTION_ORDER,
    text: GUIDANCE,
  })

  const skills = ctx.get('skills')
  if (skills) {
    let content = ''
    try {
      content = readFileSync(new URL('./lib/skill.md', import.meta.url), 'utf8')
    } catch (error) {
      ctx.logger?.warn?.(`[android-control] skill body unavailable: ${error?.message ?? error}`)
    }
    if (content !== '') {
      ctx.effect(() => skills.register({
        name: 'android-control',
        description: SKILL_DESCRIPTION,
        source: 'runtime',
        content,
      }), 'android-control.skill')
    }
  }
}

/**
 * Generic panel WebSocket channel.
 *
 * One persistent, DSH-authenticated WebSocket serves the mirror panel and the
 * virtual keyboard windows. Messages are JSON text frames:
 *
 *   request:  {"id": 1, "op": "tap", "params": {"normalized": true, "x": 0.5, "y": 0.5}}
 *   response: {"id": 1, "ok": true, "via": "scrcpy", "latencyMs": 3}
 *   error:    {"id": 1, "ok": false, "status": 409, "message": "..."}
 *
 * `id` is optional for fire-and-forget operations. The legacy capture-mode
 * key message `{keycode, modifiers, repeat}` is still accepted and treated as
 * `op: "key"` without a response on success.
 *
 * Operations are dispatched into per-lane FIFO chains (`OP_LANES`), so slow
 * `field` / `ime` / `secure` queries never block pointer or key input.
 * @module dsh-android-control/channel
 */

import { acceptWebSocket, ClientFrameDecoder, MAX_MESSAGE_BYTES, websocketFrame } from './ws.js'

export const HEARTBEAT_MS = 30_000

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key)
}

/** @param {unknown} error */
function errorStatus(error) {
  const status = Number(error?.status)
  return Number.isInteger(status) && status >= 400 && status <= 599 ? status : 500
}

/** @param {unknown} error */
function errorExtra(error) {
  const extra = error?.extra
  return extra !== null && typeof extra === 'object' && !Array.isArray(extra) ? extra : {}
}

/**
 * @param {{
 *   ops: Record<string, (params: Record<string, unknown>) => Promise<unknown>>,
 *   lanes?: Record<string, string>,
 *   heartbeatMs?: number,
 *   maxMessageBytes?: number,
 *   logger?: object,
 * }} options
 * @returns {(req: import('node:http').IncomingMessage, socket: import('node:stream').Duplex) => void}
 */
export function createPanelChannelHandler({ ops, lanes = {}, heartbeatMs = HEARTBEAT_MS, maxMessageBytes = MAX_MESSAGE_BYTES, logger }) {
  return (req, socket) => {
    if (!acceptWebSocket(req, socket)) return
    socket.setNoDelay?.(true)

    const decoder = new ClientFrameDecoder({ maxPayload: maxMessageBytes })
    /** @type {Map<string, Promise<void>>} */
    const laneChains = new Map()
    let closed = false
    let alive = true
    let holding = false
    /** Multi-touch pointer ids this connection has successfully put down. */
    const rawPointers = new Set()
    /** Mouse buttons this connection put down and must lift on disconnect. */
    const mouseButtons = new Set()

    function releaseMouseButtons() {
      if (mouseButtons.size === 0) return
      mouseButtons.clear()
      if (typeof ops.mouse !== 'function') return
      // Queue behind any still-running input operation; the control channel
      // itself also serializes writes, but keeping the lane preserves order
      // with a down that was in flight when the socket closed.
      schedule('input', async () => {
        try {
          await ops.mouse({ action: 'release' })
        } catch {
          // Disconnect cleanup is best effort.
        }
      })
    }

    const releaseHeldTouch = () => {
      if (!holding) return
      holding = false
      if (typeof ops.release !== 'function') return
      try {
        const result = ops.release({})
        if (result !== null && typeof result === 'object' && typeof result.catch === 'function') {
          result.catch(() => {})
        }
      } catch {
        // Disconnect cleanup is best effort.
      }
    }

    const releaseRawPointers = () => {
      if (rawPointers.size === 0) return
      const pointerIds = [...rawPointers]
      rawPointers.clear()
      if (typeof ops.touch !== 'function') return
      try {
        // One pointer per request: if one id is no longer active (e.g. a
        // partially failed batch), it must not reject the whole cleanup.
        for (const pointerId of pointerIds) {
          const result = ops.touch({ events: [{ pointerId, action: 'up' }] })
          if (result !== null && typeof result === 'object' && typeof result.catch === 'function') {
            result.catch(() => {})
          }
        }
      } catch {
        // Disconnect cleanup is best effort.
      }
    }

    const releaseTouches = () => {
      releaseHeldTouch()
      releaseRawPointers()
      releaseMouseButtons()
    }

    /** @param {Record<string, unknown>} params */
    const trackTouchBatch = (params) => {
      const events = params.events
      if (!Array.isArray(events)) return
      for (const event of events) {
        if (event === null || typeof event !== 'object') continue
        if (typeof event.pointerId !== 'number') continue
        if (event.action === 'down') rawPointers.add(event.pointerId)
        else if (event.action === 'up') rawPointers.delete(event.pointerId)
      }
    }

    const sendFrame = (payload) => {
      if (closed || socket.destroyed) return
      try {
        socket.write(websocketFrame(0x1, Buffer.from(JSON.stringify(payload))))
      } catch {
        // The socket is gone; cleanup runs from close/error.
      }
    }
    const sendError = (message) => {
      sendFrame({ error: message })
    }

    const schedule = (lane, run) => {
      if (lane === undefined || lane === null) {
        // Read operations (field/IME/secure) are independent: they rely on the
        // host's own locks instead of waiting behind each other.
        void run()
        return
      }
      const previous = laneChains.get(lane) ?? Promise.resolve()
      const next = previous.then(run, run)
      const tail = next.then(() => undefined, () => undefined)
      laneChains.set(lane, tail)
      void tail.finally(() => {
        if (laneChains.get(lane) === tail) laneChains.delete(lane)
      })
    }

    const handleEnvelope = (body) => {
      const id = body.id
      const hasId = hasOwn(body, 'id') && id !== undefined && id !== null
      if (hasId && !((typeof id === 'number' && Number.isFinite(id)) || typeof id === 'string')) {
        sendError('invalid message id')
        return
      }
      const replyError = (message, status = 400) => {
        if (hasId) sendFrame({ id, ok: false, status, message })
        else sendError(message)
      }
      if (body.params !== undefined && body.params !== null
        && (typeof body.params !== 'object' || Array.isArray(body.params))) {
        replyError('params must be an object')
        return
      }
      const op = body.op
      const handler = hasOwn(ops, op) && typeof ops[op] === 'function' ? ops[op] : undefined
      if (handler === undefined) {
        replyError(`unknown op "${String(op)}"`)
        return
      }
      const params = body.params ?? {}
      const lane = hasOwn(lanes, op) ? lanes[op] : null
      schedule(lane, async () => {
        if (closed || socket.destroyed) return
        try {
          const result = await handler(params)
          if (op === 'hold') {
            if (closed || socket.destroyed) {
              // The socket closed while the hold was in flight; lift the finger.
              try { await Promise.resolve(ops.release?.({})) } catch { /* best effort */ }
            } else {
              holding = true
            }
          } else if (op === 'release') {
            holding = false
          } else if (op === 'mouse') {
            const action = params.action
            if (action === 'down' && typeof params.button === 'string') {
              mouseButtons.add(params.button)
              if (closed || socket.destroyed) releaseMouseButtons()
            } else if (action === 'up' && typeof params.button === 'string') {
              mouseButtons.delete(params.button)
            } else if (action === 'release') {
              mouseButtons.clear()
            }
          }
          if (op === 'touch') {
            trackTouchBatch(params)
            if (closed || socket.destroyed) releaseRawPointers()
          }
          if (!hasId) return
          const payload = result !== null && typeof result === 'object' && !Array.isArray(result)
            ? result
            : { value: result }
          sendFrame({ id, ok: true, ...payload })
        } catch (error) {
          const status = errorStatus(error)
          if (op === 'touch' && status >= 500) {
            // The host may have written part of the batch before failing.
            trackTouchBatch(params)
            releaseRawPointers()
          }
          if (op === 'mouse' && params.action === 'down'
            && typeof params.button === 'string' && status >= 500) {
            // A failed down may still have reached the control socket.
            mouseButtons.add(params.button)
            if (closed) releaseMouseButtons()
          }
          if (hasId) {
            sendFrame({
              id,
              ok: false,
              status,
              ...errorExtra(error),
              message: String(error?.message ?? error),
            })
          } else {
            sendError(String(error?.message ?? error))
          }
        }
      })
    }

    const handleMessage = (payload) => {
      let body
      try {
        body = JSON.parse(payload.toString('utf8'))
      } catch {
        sendError('invalid message')
        return
      }
      if (body === null || typeof body !== 'object' || Array.isArray(body)) {
        sendError('invalid message')
        return
      }
      if (typeof body.op === 'string') {
        handleEnvelope(body)
        return
      }
      // Legacy capture-mode key message: fire-and-forget, errors keep the
      // old `{error}` shape expected by the existing keyboard client.
      if (hasOwn(body, 'keycode') || hasOwn(body, 'key')) {
        const handler = ops.key
        const lane = lanes.key ?? 'input'
        schedule(lane, async () => {
          if (closed || socket.destroyed) return
          try {
            await handler(body)
          } catch (error) {
            sendError(String(error?.message ?? error))
          }
        })
        return
      }
      sendError('invalid message')
    }

    const heartbeat = heartbeatMs > 0
      ? setInterval(() => {
          if (closed || socket.destroyed) return
          if (!alive) {
            socket.destroy()
            return
          }
          alive = false
          try {
            socket.write(websocketFrame(0x9, Buffer.alloc(0)))
          } catch {
            socket.destroy()
          }
        }, heartbeatMs)
      : null
    heartbeat?.unref?.()

    socket.on('data', (chunk) => {
      if (closed) return
      alive = true
      let frames
      try {
        frames = decoder.push(chunk)
      } catch (error) {
        logger?.warn?.(`[android-control] panel ws protocol error: ${String(error?.message ?? error)}`)
        sendError(String(error?.message ?? error))
        socket.destroy()
        return
      }
      for (const frame of frames) {
        if (closed) return
        if (frame.opcode === 0x8) {
          try {
            if (!socket.destroyed) socket.write(websocketFrame(0x8, frame.payload))
          } catch {
            // The socket is going away anyway.
          }
          closed = true
          if (heartbeat !== null) clearInterval(heartbeat)
          releaseTouches()
          socket.end()
          return
        }
        if (frame.opcode === 0x9) {
          alive = true
          try {
            if (!socket.destroyed) socket.write(websocketFrame(0xA, frame.payload))
          } catch {
            // Ignore write errors; close cleanup follows.
          }
          continue
        }
        if (frame.opcode === 0xA) {
          alive = true
          continue
        }
        if (frame.opcode === 0x1 || frame.opcode === 0x2) handleMessage(frame.payload)
      }
    })

    const cleanup = () => {
      closed = true
      if (heartbeat !== null) clearInterval(heartbeat)
      releaseTouches()
    }
    socket.on('close', cleanup)
    socket.on('error', cleanup)
    socket.on('end', () => {
      cleanup()
      if (!socket.destroyed) socket.end()
    })
  }
}

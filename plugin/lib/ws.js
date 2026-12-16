/**
 * Minimal WebSocket server-side frame codec for the panel channel.
 *
 * The DSH web carrier authenticates and admits the HTTP upgrade before a route
 * handler runs, so this module only implements RFC 6455 framing: masked client
 * frames, fragmented messages, ping/pong/close control frames and a bounded
 * message size (matching the 256 KiB `/android/input` HTTP body limit).
 * @module dsh-android-control/ws
 */

import { createHash } from 'node:crypto'

/** Maximum assembled message size accepted from a client. */
export const MAX_MESSAGE_BYTES = 256 * 1024

/**
 * Compute the Sec-WebSocket-Accept value for a client key.
 * @param {string} key
 * @returns {string}
 */
export function websocketAccept(key) {
  return createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')
}

/**
 * Encode one unmasked server-to-client WebSocket frame.
 * @param {number} opcode
 * @param {Buffer|string} payload
 * @returns {Buffer}
 */
export function websocketFrame(opcode, payload) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload ?? '')
  const length = data.length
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
  return Buffer.concat([header, data])
}

/**
 * Complete the HTTP upgrade handshake for an admitted request.
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:stream').Duplex} socket
 * @returns {boolean} true when the 101 response was written
 */
export function acceptWebSocket(req, socket) {
  const key = req.headers['sec-websocket-key']
  if (typeof key !== 'string' || key === '') {
    socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
    return false
  }
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n'
    + 'Upgrade: websocket\r\n'
    + 'Connection: Upgrade\r\n'
    + `Sec-WebSocket-Accept: ${websocketAccept(key)}\r\n\r\n`,
  )
  return true
}

/**
 * Incremental decoder for client-to-server frames.
 *
 * Handles split TCP chunks, multiple frames per chunk, fragmented messages
 * (continuation frames) and interleaved control frames. Control frames are
 * returned as their own entries; data messages are returned only once their
 * final fragment has arrived.
 */
export class ClientFrameDecoder {
  /** @param {{ maxPayload?: number }} [options] */
  constructor(options = {}) {
    this.maxPayload = options.maxPayload ?? MAX_MESSAGE_BYTES
    /** @type {Buffer} */
    this.buffer = Buffer.alloc(0)
    /** @type {Buffer[]} */
    this.fragments = []
    /** @type {number|null} */
    this.fragmentOpcode = null
    this.fragmentBytes = 0
  }

  /**
   * Feed one TCP chunk and return every complete message/control frame.
   * @param {Buffer} chunk
   * @returns {Array<{ opcode: number, payload: Buffer }>}
   */
  push(chunk) {
    const buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk])
    const messages = []
    let offset = 0
    while (buffer.length - offset >= 2) {
      const first = buffer[offset]
      const second = buffer[offset + 1]
      const fin = (first & 0x80) !== 0
      if ((first & 0x70) !== 0) throw new Error('WebSocket extensions are not supported')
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
        if (bigLength > BigInt(this.maxPayload)) throw new Error('WebSocket frame too large')
        length = Number(bigLength)
        headerLength = 10
      }
      if (length > this.maxPayload) throw new Error('WebSocket frame too large')
      const control = opcode >= 0x8
      if (control && (length > 125 || !fin)) throw new Error('invalid WebSocket control frame')
      const maskLength = masked ? 4 : 0
      const payloadOffset = offset + headerLength + maskLength
      if (buffer.length < payloadOffset + length) break
      const payload = Buffer.from(buffer.subarray(payloadOffset, payloadOffset + length))
      if (masked) {
        const mask = buffer.subarray(offset + headerLength, offset + headerLength + 4)
        for (let index = 0; index < payload.length; index += 1) {
          payload[index] ^= mask[index % 4]
        }
      }
      offset = payloadOffset + length
      if (control) {
        if (opcode !== 0x8 && opcode !== 0x9 && opcode !== 0xA) {
          throw new Error('unsupported WebSocket control frame')
        }
        messages.push({ opcode, payload })
        continue
      }
      if (opcode === 0x0) {
        if (this.fragmentOpcode === null) throw new Error('unexpected WebSocket continuation frame')
        this.fragments.push(payload)
        this.fragmentBytes += payload.length
        if (this.fragmentBytes > this.maxPayload) throw new Error('WebSocket message too large')
        if (fin) {
          messages.push({ opcode: this.fragmentOpcode, payload: Buffer.concat(this.fragments, this.fragmentBytes) })
          this.fragments = []
          this.fragmentOpcode = null
          this.fragmentBytes = 0
        }
        continue
      }
      if (opcode !== 0x1 && opcode !== 0x2) throw new Error('unsupported WebSocket data frame')
      if (this.fragmentOpcode !== null) throw new Error('expected WebSocket continuation frame')
      if (fin) {
        messages.push({ opcode, payload })
        continue
      }
      this.fragmentOpcode = opcode
      this.fragments = [payload]
      this.fragmentBytes = payload.length
    }
    this.buffer = offset === 0 ? buffer : buffer.subarray(offset)
    return messages
  }
}

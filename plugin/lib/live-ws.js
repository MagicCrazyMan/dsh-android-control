/**
 * Frame serialization for the live mirror WebSocket.
 * @module dsh-android-control/live-ws
 */

/**
 * Serialize one ScrcpyStream event for the live WebSocket.
 *
 * Without audio the legacy wire format is unchanged: one JSON text frame for
 * the video metadata, then raw 12-byte-headered video packets as binary
 * frames. With audio negotiated every binary frame carries a 1-byte channel
 * id (0 = video, 1 = audio), and audio metadata/errors are JSON text frames.
 * @param {object} event
 * @param {boolean} audio
 * @returns {{ kind: 'text'|'binary', data: string|Buffer }|null}
 */
export function encodeLiveWsEvent(event, audio) {
  if (event.type === 'meta') {
    return {
      kind: 'text',
      data: JSON.stringify({
        v: 1,
        codec: event.codec,
        width: event.width,
        height: event.height,
        description: event.description ? Buffer.from(event.description).toString('base64') : null,
      }),
    }
  }
  if (event.type === 'packet') {
    const frame = Buffer.concat([event.header, event.payload])
    return { kind: 'binary', data: audio ? Buffer.concat([Buffer.from([0]), frame]) : frame }
  }
  if (event.type === 'audio-meta') {
    return {
      kind: 'text',
      data: JSON.stringify({
        type: 'audio-meta',
        codec: event.codec,
        sampleRate: event.sampleRate,
        channels: event.channels,
        description: event.description ? Buffer.from(event.description).toString('base64') : null,
      }),
    }
  }
  if (event.type === 'audio-packet') {
    return { kind: 'binary', data: Buffer.concat([Buffer.from([1]), event.header, event.payload]) }
  }
  if (event.type === 'audio-error') {
    return { kind: 'text', data: JSON.stringify({ type: 'audio-error', message: event.message }) }
  }
  return null
}

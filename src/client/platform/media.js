/** Frame, screenshot and recording helpers shared by the mirror and its tests. */

import { VIEW, WHEEL_LINES_PER_UNIT, WHEEL_PAGE_UNITS, WHEEL_PIXELS_PER_UNIT } from '../constants.js'

/** Decode a base64 string into bytes (used for the avcC description). */
export function base64ToBytes(text) {
  const binary = atob(text)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
  return bytes
}

/** Convert an Annex-B access unit into the length-prefixed (AVCC) form. */
export function annexbToAvcc(payload) {
  const starts = []
  for (let index = 0; index + 2 < payload.length; index += 1) {
    if (payload[index] === 0 && payload[index + 1] === 0) {
      if (payload[index + 2] === 1) {
        starts.push([index, 3])
        index += 2
      } else if (payload[index + 2] === 0 && payload[index + 3] === 1) {
        starts.push([index, 4])
        index += 3
      }
    }
  }
  const parts = []
  let total = 0
  for (let s = 0; s < starts.length; s += 1) {
    const begin = starts[s][0] + starts[s][1]
    const end = s + 1 < starts.length ? starts[s + 1][0] : payload.length
    if (end <= begin) continue
    const unit = payload.subarray(begin, end)
    const head = new Uint8Array(4)
    new DataView(head.buffer).setUint32(0, unit.length)
    parts.push(head, unit)
    total += 4 + unit.length
  }
  const output = new Uint8Array(total)
  let offset = 0
  for (const part of parts) {
    output.set(part, offset)
    offset += part.length
  }
  return output
}

/** Source pixel size of a mirror surface (an <img> or a <canvas>). */
export function surfaceSize(element) {
  if (element.tagName === 'CANVAS') {
    return { width: element.width || 1, height: element.height || 1 }
  }
  return { width: element.naturalWidth || 1, height: element.naturalHeight || 1 }
}

/**
 * Map a pointer position to the source pixel under it. Both surfaces are
 * laid out at the frame's aspect ratio, so the element box is the content.
 */
export function elementPoint(event, element) {
  const rect = element.getBoundingClientRect()
  const { width, height } = surfaceSize(element)
  return {
    x: (event.clientX - rect.left) * (width / (rect.width || 1)),
    y: (event.clientY - rect.top) * (height / (rect.height || 1)),
    localX: event.clientX - rect.left,
    localY: event.clientY - rect.top,
    width,
    height,
  }
}

/**
 * Per-page random prefix for protocol pointer ids. Combined with a slot
 * in 0..9 this avoids collisions between tabs and reloads. scrcpy accepts
 * a u64 pointer id; a uint32 prefix stays well inside JS safe integers.
 */
export function makeTouchPrefix() {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
      const value = new Uint32Array(1)
      crypto.getRandomValues(value)
      return value[0]
    }
  } catch {
    // Fall through to Math.random.
  }
  return Math.floor(Math.random() * 0x100000000)
}

/**
 * Convert a browser wheel delta into Android wheel-axis units. Browser
 * +deltaY scrolls the viewport down, while Android AXIS_VSCROLL is positive
 * for wheel-up; the horizontal sign already agrees (+ means right).
 * @param {WheelEvent} event
 * @returns {{ h: number, v: number } | null}
 */
export function wheelScrollDelta(event) {
  const scale = event.deltaMode === 1
    ? 1 / WHEEL_LINES_PER_UNIT
    : event.deltaMode === 2 ? WHEEL_PAGE_UNITS : 1 / WHEEL_PIXELS_PER_UNIT
  let h = event.deltaX * scale
  let v = event.deltaY * scale
  // Some browsers leave Shift+wheel vertical; map it to a horizontal scroll
  // before converting the remaining vertical axis to Android's sign.
  if (h === 0 && event.shiftKey) {
    h = v
    v = 0
  }
  if (h === 0 && v === 0) return null
  return { h, v: -v }
}

/** @param {Uint8Array} left @param {Uint8Array} right */
export function concatBytes(left, right) {
  if (left.length === 0) return right
  const merged = new Uint8Array(left.length + right.length)
  merged.set(left, 0)
  merged.set(right, left.length)
  return merged
}

/**
 * Take one complete JPEG out of the multipart byte stream.
 * @param {Uint8Array} buffer
 * @returns {{ bytes: Uint8Array|null, rest: Uint8Array }|null}
 */
export function takeJpeg(buffer) {
  let start = -1
  for (let index = 0; index + 1 < buffer.length; index += 1) {
    if (buffer[index] === 0xff && buffer[index + 1] === 0xd8) {
      start = index
      break
    }
  }
  if (start < 0) {
    if (buffer.length <= 1) return null
    // Drop the multipart headers, keeping a byte that could begin a marker.
    return { bytes: null, rest: buffer.slice(buffer.length - 1) }
  }
  let end = -1
  for (let index = start + 2; index + 1 < buffer.length; index += 1) {
    if (buffer[index] === 0xff && buffer[index + 1] === 0xd9) {
      end = index + 2
      break
    }
  }
  if (end < 0) return null
  return { bytes: buffer.slice(start, end), rest: buffer.slice(end) }
}

export const SCREENSHOT_URL_TTL_MS = 60_000

export function padNumber(value, length = 2) {
  return String(value).padStart(length, '0')
}

/** Local-time filename for a client-side mirror capture. */
export function screenshotFilename(now = new Date()) {
  const date = `${now.getFullYear()}${padNumber(now.getMonth() + 1)}${padNumber(now.getDate())}`
  const time = `${padNumber(now.getHours())}${padNumber(now.getMinutes())}${padNumber(now.getSeconds())}-${padNumber(now.getMilliseconds(), 3)}`
  return `android-screenshot-${date}-${time}.png`
}

/**
 * Copy a decoded image or canvas into a detached canvas at source
 * resolution, so later frames cannot change the captured picture.
 */
export function copyFrameToCanvas(source, width, height) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new Error('画面尺寸无效')
  }
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const context = canvas.getContext('2d')
  if (context === null) {
    canvas.width = 0
    canvas.height = 0
    throw new Error('无法创建截图画布')
  }
  try {
    context.drawImage(source, 0, 0, width, height)
  } catch {
    canvas.width = 0
    canvas.height = 0
    throw new Error('无法复制当前画面')
  }
  return canvas
}

/** Decode one JPEG blob and copy its pixels into a detached canvas. */
export function snapshotImageBlob(blob) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob)
    const image = new Image()
    image.onload = () => {
      try {
        resolve(copyFrameToCanvas(image, image.naturalWidth, image.naturalHeight))
      } catch (error) {
        reject(error)
      } finally {
        URL.revokeObjectURL(url)
      }
    }
    image.onerror = () => {
      URL.revokeObjectURL(url)
      reject(new Error('画面帧解码失败'))
    }
    image.src = url
  })
}

export function encodeCanvasPng(canvas) {
  return new Promise((resolve, reject) => {
    try {
      canvas.toBlob((blob) => {
        if (blob === null) reject(new Error('PNG 编码失败'))
        else resolve(blob)
      }, 'image/png')
    } catch {
      reject(new Error('PNG 编码失败'))
    }
  })
}

export function triggerBlobDownload(blob, filename) {
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  anchor.style.display = 'none'
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
  setTimeout(() => URL.revokeObjectURL(url), SCREENSHOT_URL_TTL_MS)
}

/** Browser APIs required to record the decoded mirror stream locally. */
export const RECORDING_SUPPORTED = typeof window !== 'undefined'
  && typeof window.MediaRecorder === 'function'
  && typeof HTMLCanvasElement !== 'undefined'
  && typeof HTMLCanvasElement.prototype.captureStream === 'function'

export const RECORDING_FPS = 30

export const RECORDING_VIDEO_BPS = 8_000_000

export const RECORDING_AUDIO_BPS = 128_000

export const RECORDING_TIMESLICE_MS = 1000

/**
 * Ordered MediaRecorder MIME candidates. Mainstream MP4 (H.264/AAC) is
 * preferred for playback compatibility; WebM (VP9/VP8 + Opus) is the
 * Chromium/Firefox fallback. Container-only entries are last resorts for
 * browsers that accept the container without codec parameters.
 */
export const RECORDING_FORMAT_CANDIDATES = [
  { mimeType: 'video/mp4;codecs=avc1.64002A,mp4a.40.2', extension: 'mp4', container: 'MP4', audio: true },
  { mimeType: 'video/mp4;codecs=avc1.42E01E,mp4a.40.2', extension: 'mp4', container: 'MP4', audio: true },
  { mimeType: 'video/webm;codecs=vp9,opus', extension: 'webm', container: 'WebM', audio: true },
  { mimeType: 'video/webm;codecs=vp8,opus', extension: 'webm', container: 'WebM', audio: true },
  { mimeType: 'video/mp4;codecs=avc1.64002A', extension: 'mp4', container: 'MP4', audio: false },
  { mimeType: 'video/mp4;codecs=avc1.42E01E', extension: 'mp4', container: 'MP4', audio: false },
  { mimeType: 'video/webm;codecs=vp9', extension: 'webm', container: 'WebM', audio: false },
  { mimeType: 'video/webm;codecs=vp8', extension: 'webm', container: 'WebM', audio: false },
  { mimeType: 'video/mp4', extension: 'mp4', container: 'MP4', audio: null },
  { mimeType: 'video/webm', extension: 'webm', container: 'WebM', audio: null },
]

/** Labels shown after an automatic stop caused by a source change. */
export const RECORDING_STOP_REASON = {
  'source-changed': '画面源已变化',
  'panel-closed': '面板已收起',
  hidden: '页面已隐藏',
  secure: '检测到受保护画面',
  resized: '画面分辨率已变化',
  error: '录制器发生错误',
  unmount: '面板已关闭',
}

export function recordingMimeSupported(mimeType) {
  try {
    return typeof MediaRecorder === 'function'
      && typeof MediaRecorder.isTypeSupported === 'function'
      && MediaRecorder.isTypeSupported(mimeType) === true
  } catch {
    return false
  }
}

/**
 * Pick the best supported MIME candidate. When audio is requested but no
 * audio-capable format is available, fall back to a video-only candidate
 * instead of failing the whole recording.
 * @param {boolean} withAudio
 * @returns {{ format: object, hasAudio: boolean }|null}
 */
export function pickRecordingFormat(withAudio) {
  if (withAudio) {
    for (const candidate of RECORDING_FORMAT_CANDIDATES) {
      if (candidate.audio === false) continue
      if (recordingMimeSupported(candidate.mimeType)) {
        return { format: candidate, hasAudio: candidate.audio !== false }
      }
    }
  }
  for (const candidate of RECORDING_FORMAT_CANDIDATES) {
    if (candidate.audio === true) continue
    if (recordingMimeSupported(candidate.mimeType)) {
      return { format: candidate, hasAudio: false }
    }
  }
  return null
}

/** Map the recorder's actual MIME type to a file extension and UI label. */
export function recordingFormatInfo(mimeType, fallback = null) {
  const base = String(mimeType ?? '').split(';')[0].trim().toLowerCase()
  if (base === 'video/mp4') return { extension: 'mp4', container: 'MP4' }
  if (base === 'video/webm') return { extension: 'webm', container: 'WebM' }
  if (fallback !== null) return { extension: fallback.extension, container: fallback.container }
  return { extension: 'webm', container: 'WebM' }
}

/** Local-time filename for a client-side recording download. */
export function recordingFilename(extension, now = new Date()) {
  const date = `${now.getFullYear()}${padNumber(now.getMonth() + 1)}${padNumber(now.getDate())}`
  const time = `${padNumber(now.getHours())}${padNumber(now.getMinutes())}${padNumber(now.getSeconds())}-${padNumber(now.getMilliseconds(), 3)}`
  return `android-recording-${date}-${time}.${extension}`
}

export function formatRecordingDuration(ms) {
  const total = Math.max(0, Math.floor(Math.max(0, ms) / 1000))
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const seconds = total % 60
  return hours > 0
    ? `${hours}:${padNumber(minutes)}:${padNumber(seconds)}`
    : `${padNumber(minutes)}:${padNumber(seconds)}`
}

export function formatRecordingSize(bytes) {
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${Math.max(1, Math.round(bytes / 1024))} KB`
}

/**
 * Branch the current audio playback graph into the recording without
 * changing what the speakers hear. Returns null when sound is unavailable.
 */
export function attachRecordingAudio(stream, context, gain) {
  if (context === null || context === undefined || gain === null || gain === undefined) return null
  if (context.state !== 'running' || typeof context.createMediaStreamDestination !== 'function') return null
  let destination = null
  try {
    destination = context.createMediaStreamDestination()
    gain.connect(destination)
    const track = destination.stream.getAudioTracks()[0] ?? null
    if (track === null) {
      try { gain.disconnect(destination) } catch { /* not connected */ }
      return null
    }
    stream.addTrack(track)
    return { destination, gain, track }
  } catch {
    if (destination !== null) {
      try { gain.disconnect(destination) } catch { /* not connected */ }
    }
    return null
  }
}

export function releaseRecordingAudioTap(tap) {
  if (tap === null || tap === undefined) return
  try { tap.gain.disconnect(tap.destination) } catch { /* already disconnected */ }
  try { tap.track.stop() } catch { /* already stopped */ }
}

/** Identify the stream session that produced a frame (not just its view). */
export function streamFrameKey(view, reload, codec, open, mode) {
  return view === VIEW.video
    ? `video|${open ? 1 : 0}|${mode}|${reload}|${codec}`
    : `image|${open ? 1 : 0}|${mode}|${reload}`
}

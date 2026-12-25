/** MJPEG fallback session: fetch framing loop, frame sizing and cleanup. */

import { DISCONNECT_NOTICE, MIRROR_SRC, MODE, VIEW } from '../constants.js'
import { concatBytes, streamFrameKey, takeJpeg } from '../platform/media.js'

export function startMjpegSession({
  open,
  reload,
  setReload,
  setFrame,
  setFrameReadyKey,
  setStatus,
  setFailed,
  view,
  mode,
  imageBlobRef,
  retryRef,
}) {
  if (!open || mode !== MODE.ready || view !== VIEW.image) return undefined
  const frameKey = streamFrameKey(VIEW.image, reload, '', open, mode)
  const controller = new AbortController()
  let cancelled = false
  let currentUrl = null
  let currentBlob = null
  let buffer = new Uint8Array(0)

  imageBlobRef.current = null
  setFrameReadyKey(null)
  setFrame(null)

  const publish = (bytes) => {
    const blob = new Blob([bytes], { type: 'image/jpeg' })
    const url = URL.createObjectURL(blob)
    if (currentUrl !== null) URL.revokeObjectURL(currentUrl)
    currentUrl = url
    currentBlob = blob
    imageBlobRef.current = blob
    if (!cancelled) {
      setFrame(url)
      setFrameReadyKey(frameKey)
    }
  }

  const clearCurrentFrame = () => {
    if (currentBlob !== null && imageBlobRef.current === currentBlob) imageBlobRef.current = null
    currentBlob = null
    setFrameReadyKey(previous => (previous === frameKey ? null : previous))
  }

  const retryLater = () => {
    if (cancelled) return
    clearCurrentFrame()
    setFailed(true)
    setStatus(DISCONNECT_NOTICE, 'warning')
    if (retryRef.current !== null) clearTimeout(retryRef.current)
    retryRef.current = setTimeout(() => {
      retryRef.current = null
      if (!cancelled) setReload(value => value + 1)
    }, 2000)
  }

  const run = async () => {
    setFailed(false)
    setStatus('连接中…')
    try {
      const response = await fetch(`${MIRROR_SRC}?t=${Date.now()}`, {
        signal: controller.signal,
        cache: 'no-store',
      })
      if (!response.ok) {
        if (!cancelled) {
          clearCurrentFrame()
          setFailed(true)
          setStatus(`HTTP ${response.status}`, 'error')
        }
        return
      }
      if (cancelled) return
      setStatus('')
      const reader = response.body.getReader()
      for (;;) {
        const { value, done } = await reader.read()
        if (done || cancelled) break
        buffer = concatBytes(buffer, value)
        if (buffer.length > 8 * 1024 * 1024) buffer = new Uint8Array(0)
        for (;;) {
          const taken = takeJpeg(buffer)
          if (taken === null) break
          buffer = taken.rest
          if (taken.bytes === null) break
          publish(taken.bytes)
        }
      }
      if (!cancelled) retryLater()
    } catch (error) {
      if (cancelled || error.name === 'AbortError') return
      clearCurrentFrame()
      setFailed(true)
      setStatus(`连接失败：${error.message}`, 'error', { toast: false })
      retryLater()
    }
  }

  void run()
  return () => {
    cancelled = true
    controller.abort()
    if (retryRef.current !== null) {
      clearTimeout(retryRef.current)
      retryRef.current = null
    }
    if (currentUrl !== null) URL.revokeObjectURL(currentUrl)
    if (currentBlob !== null && imageBlobRef.current === currentBlob) imageBlobRef.current = null
    setFrameReadyKey(previous => (previous === frameKey ? null : previous))
  }
    
}

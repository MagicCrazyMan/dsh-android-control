/** Recording lifecycle, export and auto-stop rules tied to one mirror session. */

import { VIEW } from '../constants.js'
import { compactNotice } from '../platform/format.js'
import { RECORDING_AUDIO_BPS, RECORDING_FPS, RECORDING_STOP_REASON, RECORDING_SUPPORTED, RECORDING_TIMESLICE_MS, RECORDING_VIDEO_BPS, attachRecordingAudio, formatRecordingDuration, formatRecordingSize, pickRecordingFormat, recordingFilename, recordingFormatInfo, releaseRecordingAudioTap, triggerBlobDownload } from '../platform/media.js'
import { React } from '../ui/runtime.js'

export function useRecording({
  open,
  pushNotice,
  view,
  soundOn,
  soundNotice,
  soundError,
  audioContextRef,
  audioGainRef,
  recordingPhase,
  setRecordingPhase,
  setRecordingElapsedMs,
  setRecordingMeta,
  recordingNotice,
  setRecordingNotice,
  recordingNoticeTone,
  setRecordingNoticeTone,
  recordingRef,
  secureWindow,
  hevcRuntimeFallback,
  canvasRef,
  hevcFallbackNotice,
  frameReady,
  recordingSourceKey,
}) {
  /**
   * Finish one recording: release its tracks/observer, assemble the Blob
   * and trigger the download. Idempotent, and safe to call after the panel
   * has been hidden (the download is started by the browser independently).
   */
  const finalizeRecording = React.useCallback((session, endedAt = Date.now()) => {
    if (session === null || session === undefined || session.finished) return
    session.finished = true
    if (recordingRef.current === session) recordingRef.current = null
    if (session.finishTimer !== null) {
      clearTimeout(session.finishTimer)
      session.finishTimer = null
    }
    if (session.sizeObserver !== null) {
      try { session.sizeObserver.disconnect() } catch { /* already disconnected */ }
      session.sizeObserver = null
    }
    if (session.audioTap !== null) {
      releaseRecordingAudioTap(session.audioTap)
      session.audioTap = null
    }
    for (const track of session.stream?.getTracks() ?? []) {
      try { track.stop() } catch { /* already stopped */ }
    }
    const durationMs = Math.max(0, endedAt - session.startedAt)
    const chunks = session.chunks.filter(chunk => chunk !== null && chunk !== undefined && chunk.size > 0)
    session.chunks = []
    setRecordingPhase('idle')
    setRecordingElapsedMs(0)
    setRecordingMeta(null)
    const auto = session.reason !== 'manual'
    const reasonLabel = RECORDING_STOP_REASON[session.reason] ?? '录制已结束'
    const errorText = session.error === null || session.error === undefined ? '' : String(session.error)
    if (chunks.length === 0) {
      setRecordingNoticeTone('danger')
      setRecordingNotice(errorText !== ''
        ? `录制失败：${errorText}`
        : (auto ? `录制失败（${reasonLabel}）：没有生成视频数据` : '录制失败：没有生成视频数据'))
      return
    }
    let blob
    try {
      blob = new Blob(chunks, { type: session.mimeType })
    } catch (error) {
      setRecordingNoticeTone('danger')
      setRecordingNotice(`导出录制视频失败：${error instanceof Error ? error.message : String(error)}`)
      return
    }
    if (blob.size === 0) {
      setRecordingNoticeTone('danger')
      setRecordingNotice('录制失败：没有生成视频数据')
      return
    }
    const filename = recordingFilename(session.extension)
    try {
      triggerBlobDownload(blob, filename)
    } catch (error) {
      setRecordingNoticeTone('danger')
      setRecordingNotice(`导出录制视频失败：${error instanceof Error ? error.message : String(error)}`)
      return
    }
    const notes = []
    if (session.audioDropped === true) notes.push('声音未就绪，未包含声音')
    if (errorText !== '') notes.push(`录制器错误：${errorText}`)
    const details = `${formatRecordingDuration(durationMs)}，${formatRecordingSize(blob.size)}，${session.hasAudio === true ? '含声音' : '无声'}`
    const prefix = auto ? `${reasonLabel}，` : ''
    const verb = auto ? '已自动导出' : '已导出'
    const note = notes.length > 0 ? `；${notes.join('；')}` : ''
    setRecordingNoticeTone(notes.length > 0 || auto ? 'warn' : 'success')
    setRecordingNotice(`${prefix}${verb}录制视频 ${filename}（${details}）${note}`)
  }, [])

  /**
   * Request the recorder to stop. The `stop` event (after the final
   * dataavailable) performs the export. A safety timer prevents the UI
   * from staying in "exporting" forever if an encoder never emits stop.
   */
  const stopRecording = React.useCallback((reason = 'manual') => {
    const session = recordingRef.current
    if (session === null || session.state !== 'recording') return
    session.state = 'finalizing'
    session.reason = reason
    session.stopAt = Date.now()
    setRecordingPhase('finalizing')
    const armFinishTimer = () => {
      if (session.finishTimer !== null || session.finished) return
      session.finishTimer = setTimeout(() => {
        session.finishTimer = null
        if (!session.finished) finalizeRecording(session, session.stopAt > 0 ? session.stopAt : Date.now())
      }, 2000)
    }
    try {
      if (session.recorder.state === 'inactive') {
        finalizeRecording(session, session.stopAt)
      } else {
        session.recorder.stop()
        armFinishTimer()
      }
    } catch (error) {
      if (session.error === null) session.error = String(error?.message ?? error)
      finalizeRecording(session, session.stopAt)
    }
  }, [finalizeRecording])

  const startRecording = () => {
    if (recordingRef.current !== null) return
    const failStart = (message) => {
      setRecordingNoticeTone('danger')
      setRecordingNotice(message)
    }
    if (!RECORDING_SUPPORTED) {
      failStart('无法开始录制：当前浏览器不支持录制视频')
      return
    }
    if (view !== VIEW.video) {
      failStart('无法开始录制：仅视频流支持录制')
      return
    }
    if (secureWindow) {
      failStart('无法开始录制：当前画面受保护')
      return
    }
    if (!frameReady) {
      failStart('无法开始录制：画面尚未就绪')
      return
    }
    if (document.visibilityState === 'hidden') {
      failStart('无法开始录制：页面已隐藏')
      return
    }
    const canvas = canvasRef.current
    if (canvas === null || canvas.width <= 0 || canvas.height <= 0) {
      failStart('无法开始录制：画面尚未就绪')
      return
    }
    const context = audioContextRef.current
    const gain = audioGainRef.current
    const audioWanted = soundOn && context !== null && context.state === 'running' && gain !== null
    let selection = pickRecordingFormat(audioWanted)
    if (selection === null) {
      failStart('无法开始录制：当前浏览器没有可用的视频录制格式')
      return
    }
    let captureStream = null
    let audioTap = null
    let session = null
    try {
      captureStream = canvas.captureStream(RECORDING_FPS)
      if (selection.hasAudio) {
        audioTap = attachRecordingAudio(captureStream, context, gain)
        if (audioTap === null) {
          // Audio could not be tapped: keep recording video-only.
          selection = pickRecordingFormat(false)
          if (selection === null) throw new Error('当前浏览器没有可用的视频录制格式')
        }
      }
      const options = {
        mimeType: selection.format.mimeType,
        videoBitsPerSecond: RECORDING_VIDEO_BPS,
      }
      if (audioTap !== null) options.audioBitsPerSecond = RECORDING_AUDIO_BPS
      const recorder = new MediaRecorder(captureStream, options)
      const actualMime = recorder.mimeType || selection.format.mimeType
      const fileInfo = recordingFormatInfo(actualMime, selection.format)
      session = {
        state: 'recording',
        sourceKey: recordingSourceKey,
        recorder,
        stream: captureStream,
        chunks: [],
        mimeType: actualMime,
        extension: fileInfo.extension,
        container: fileInfo.container,
        hasAudio: audioTap !== null,
        audioDropped: soundOn && audioTap === null,
        audioTap,
        sizeObserver: null,
        finishTimer: null,
        canvasWidth: canvas.width,
        canvasHeight: canvas.height,
        startedAt: Date.now(),
        stopAt: 0,
        reason: 'manual',
        error: null,
        finished: false,
      }
      recorder.ondataavailable = (event) => {
        if (session.finished) return
        if (event.data !== null && event.data !== undefined && event.data.size > 0) {
          session.chunks.push(event.data)
        }
      }
      recorder.onstop = () => {
        const endedAt = session.stopAt > 0 ? session.stopAt : Date.now()
        finalizeRecording(session, endedAt)
      }
      recorder.onerror = (event) => {
        const message = event?.error?.message ?? event?.error ?? '录制器发生错误'
        if (session.error === null) session.error = String(message)
        if (session.state === 'recording') {
          session.state = 'finalizing'
          if (session.reason === 'manual') session.reason = 'error'
          session.stopAt = Date.now()
          setRecordingPhase('finalizing')
        }
        if (session.finishTimer === null && !session.finished) {
          // The spec follows an error with dataavailable + stop; wait for
          // that final data instead of finalizing inside onerror.
          session.finishTimer = setTimeout(() => {
            session.finishTimer = null
            if (!session.finished) finalizeRecording(session, session.stopAt > 0 ? session.stopAt : Date.now())
          }, 1500)
        }
        if (recorder.state !== 'inactive') {
          try { recorder.stop() } catch { /* the stop event is still expected */ }
        }
      }
      recordingRef.current = session
      recorder.start(RECORDING_TIMESLICE_MS)
      if (typeof MutationObserver === 'function') {
        try {
          session.sizeObserver = new MutationObserver(() => {
            if (session.finished || session.state !== 'recording') return
            const current = canvasRef.current
            if (current !== null && (current.width !== session.canvasWidth || current.height !== session.canvasHeight)) {
              stopRecording('resized')
            }
          })
          session.sizeObserver.observe(canvas, { attributes: true, attributeFilter: ['width', 'height'] })
        } catch {
          session.sizeObserver = null
        }
      }
      setRecordingNotice('')
      setRecordingNoticeTone('')
      setRecordingPhase('recording')
      setRecordingElapsedMs(0)
      setRecordingMeta({ hasAudio: session.hasAudio, container: session.container })
    } catch (error) {
      releaseRecordingAudioTap(audioTap)
      if (session !== null) {
        session.finished = true
        if (recordingRef.current === session) recordingRef.current = null
        if (session.sizeObserver !== null) {
          try { session.sizeObserver.disconnect() } catch { /* already disconnected */ }
        }
      }
      if (captureStream !== null) {
        for (const track of captureStream.getTracks()) {
          try { track.stop() } catch { /* already stopped */ }
        }
      }
      failStart(`无法开始录制：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const isRecording = recordingPhase === 'recording'
  const isFinalizing = recordingPhase === 'finalizing'
  const recordingUnfinished = recordingPhase !== 'idle'
  const sourceNoticeRef = React.useRef({ codecHint: '', codecFailure: '', sound: '', recording: '' })

  React.useEffect(() => {
    if (!open) return
    const prev = sourceNoticeRef.current
    if (hevcFallbackNotice === prev.codecHint) return
    prev.codecHint = hevcFallbackNotice
    if (hevcFallbackNotice !== '') {
      pushNotice({ message: '已自动退回 H.264', tone: 'warning', detail: hevcFallbackNotice })
    }
  }, [open, hevcFallbackNotice, pushNotice])

  React.useEffect(() => {
    if (!open) return
    const prev = sourceNoticeRef.current
    if (hevcRuntimeFallback === prev.codecFailure) return
    prev.codecFailure = hevcRuntimeFallback
    if (hevcRuntimeFallback !== '') {
      pushNotice({
        message: 'H.265 解码失败，已退回 H.264',
        tone: 'warning',
        detail: hevcRuntimeFallback,
      })
    }
  }, [open, hevcRuntimeFallback, pushNotice])

  React.useEffect(() => {
    if (!open) return
    const prev = sourceNoticeRef.current
    if (soundNotice === prev.sound) return
    prev.sound = soundNotice
    if (soundNotice === '' || (soundError === '' && /…$/.test(soundNotice))) return
    pushNotice({
      message: compactNotice(soundNotice),
      tone: soundError !== '' ? 'error' : 'info',
      detail: soundNotice,
    })
  }, [open, soundNotice, soundError, pushNotice])

  React.useEffect(() => {
    const prev = sourceNoticeRef.current
    if (recordingNotice === prev.recording) return
    prev.recording = recordingNotice
    if (recordingNotice === '') return
    const tone = recordingNoticeTone === 'danger'
      ? 'error'
      : recordingNoticeTone === 'warn' ? 'warning' : 'info'
    pushNotice({
      message: tone === 'error' ? compactNotice(recordingNotice) : '已导出录制视频',
      tone,
      detail: recordingNotice,
    })
  }, [recordingNotice, recordingNoticeTone, pushNotice])

  // A recording is tied to one source session: changing view, device,
  // codec, reload or sound mode finalizes and exports what was captured.
  React.useEffect(() => {
    const session = recordingRef.current
    if (session === null || session.state !== 'recording') return
    if (session.sourceKey === recordingSourceKey) return
    stopRecording('source-changed')
  }, [recordingSourceKey, stopRecording])

  React.useEffect(() => {
    if (secureWindow) stopRecording('secure')
  }, [secureWindow, stopRecording])

  React.useEffect(() => {
    if (!open) return undefined
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') stopRecording('hidden')
    }
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => document.removeEventListener('visibilitychange', onVisibilityChange)
  }, [open, stopRecording])

  React.useEffect(() => {
    if (recordingPhase !== 'recording') return undefined
    const update = () => {
      const session = recordingRef.current
      if (session !== null) setRecordingElapsedMs(Math.max(0, Date.now() - session.startedAt))
    }
    update()
    const timer = setInterval(update, 1000)
    return () => clearInterval(timer)
  }, [recordingPhase])

  React.useEffect(() => {
    if (!recordingUnfinished) return undefined
    const onBeforeUnload = (event) => {
      event.preventDefault()
      event.returnValue = ''
    }
    window.addEventListener('beforeunload', onBeforeUnload)
    return () => window.removeEventListener('beforeunload', onBeforeUnload)
  }, [recordingUnfinished])

  React.useEffect(() => () => {
    const session = recordingRef.current
    if (session !== null && session.state === 'recording') stopRecording('unmount')
  }, [stopRecording])

  return {
    isFinalizing,
    isRecording,
    startRecording,
    stopRecording,
  }
}

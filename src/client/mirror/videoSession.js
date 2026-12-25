/** Low-latency video session: panel WebSocket, WebCodecs video/audio decoding, PTS sync and cleanup. */

import { MODE, VIEW, WEB_CODECS } from '../constants.js'
import { reportDiag, websocketUrl } from '../platform/http.js'
import { annexbToAvcc, base64ToBytes, concatBytes, streamFrameKey } from '../platform/media.js'
import { storeCodec } from '../platform/storage.js'

export function startVideoSession({
  open,
  reload,
  setReload,
  setFrameReadyKey,
  setStatus,
  setFailed,
  setView,
  view,
  soundOn,
  setSoundNotice,
  setSoundError,
  audioContextRef,
  audioGainRef,
  mode,
  setBitrate,
  bytesRef,
  setSavedCodec,
  h265RetriesRef,
  setHevcRuntimeFallback,
  setFps,
  canvasRef,
  h264RetriesRef,
  avcNoDescriptionRef,
  avcCRefUsed,
  effectiveCodec,
  noteFrameSize,
}) {
  if (!open || mode !== MODE.ready || view !== VIEW.video || !WEB_CODECS || effectiveCodec === null) return undefined
  const codec = effectiveCodec
  const frameKey = streamFrameKey(VIEW.video, reload, codec, open, mode)
  let cancelled = false
  let socket = null
  let decoder = null
  let configBytes = null
  /** Canvas authority: the size the server encoded (some decoders report
   *  a different display size, e.g. a 16:9 1280x720 surface for HEVC). */
  let streamSize = null
  let sizeWarned = false
  let prependConfig = true
  let awaitingKey = true
  let lastPts = -1
  let frames = 0
  let ready = false
  let fpsTimer = null
  let watchdog = null
  let messages = 0
  const audioNegotiated = soundOn
  /** Shared PTS↔AudioContext mapping used to hold video frames for A/V sync. */
  let syncClock = null
  let audioNextTime = 0
  let audioDecoder = null
  let audioGain = null
  let audioDead = false
  let audioPtsByTimestamp = new Map()
  let audioSyntheticTimestamp = 0
  const audioSources = new Set()
  let audioFirstOutput = false
  let audioResumeTried = false
  let pendingVideoFrames = []
  let videoRaf = null
  let videoPtsSyncWarned = false
  const AUDIO_TARGET_DELAY = 0.12
  const AUDIO_MAX_BACKLOG = 0.45

  const fail = (message) => {
    if (cancelled) return
    setFrameReadyKey(previous => (previous === frameKey ? null : previous))
    reportDiag({ event: 'h264-fail', message })
    cancelled = true
    if (socket !== null) {
      try { socket.close() } catch { /* already closed */ }
    }
    if (watchdog !== null) { clearTimeout(watchdog); watchdog = null }
    if (codec === 'h265') {
      if (h265RetriesRef.current < 1) {
        h265RetriesRef.current += 1
        setStatus(`H.265 解码失败（${message}），正在重试…`, 'warning', { toast: 'H.265 解码失败，正在重试' })
        setReload(value => value + 1)
        return
      }
      setSavedCodec('h264')
      storeCodec('h264')
      setHevcRuntimeFallback(`H.265 解码失败（${message}），已自动退回 H.264`)
      return
    }
    if (avcCRefUsed.current) {
      avcCRefUsed.current = false
      avcNoDescriptionRef.current = true
      setStatus(`AVC 解码失败（${message}），改用参数集内嵌模式…`, 'warning', { toast: 'AVC 解码失败' })
      setReload(value => value + 1)
      return
    }
    if (h264RetriesRef.current < 2) {
      h264RetriesRef.current += 1
      setStatus(`画面未就绪（${message}），正在重试…`, 'warning', { toast: '画面未就绪，正在重试' })
      setReload(value => value + 1)
      return
    }
    setStatus(`视频流不可用（${message}），已切回图片流`, 'warning')
    setView(VIEW.image)
  }

  const drawFrame = (frame) => {
    const canvas = canvasRef.current
    if (canvas === null) return
    // A decoder that reports a different surface size must be drawn 1:1:
    // stretching it into the stream size would distort the picture.
    const mismatched = streamSize !== null
      && (frame.displayWidth !== streamSize.width || frame.displayHeight !== streamSize.height)
    const width = mismatched || streamSize === null ? frame.displayWidth : streamSize.width
    const height = mismatched || streamSize === null ? frame.displayHeight : streamSize.height
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width
      canvas.height = height
    }
    const context = canvas.getContext('2d')
    if (context === null) {
      fail('无法获取画布上下文')
      return
    }
    try {
      context.drawImage(frame, 0, 0, width, height)
    } catch (error) {
      fail(error?.message ?? '画面绘制失败')
      return
    }
    // Only a decoded frame is authoritative for the panel aspect: meta
    // can arrive before the first frame and device info can be stale.
    noteFrameSize(width, height)
    if (mismatched && !sizeWarned) {
      sizeWarned = true
      setStatus('解码器输出尺寸与视频流不一致，建议改用 H.264', 'warning', { toast: '建议改用 H.264' })
    }
    if (streamSize !== null && (frame.displayWidth !== streamSize.width || frame.displayHeight !== streamSize.height)) {
      reportDiag({
        event: 'h264-frame-size-mismatch',
        streamWidth: streamSize.width,
        streamHeight: streamSize.height,
        frameWidth: frame.displayWidth,
        frameHeight: frame.displayHeight,
      })
    }
    if (!ready) {
      reportDiag({
        event: 'h264-frame',
        width: frame.displayWidth,
        height: frame.displayHeight,
        canvasWidth: width,
        canvasHeight: height,
      })
      ready = true
      setFrameReadyKey(frameKey)
      h264RetriesRef.current = 0
      h265RetriesRef.current = 0
      if (watchdog !== null) { clearTimeout(watchdog); watchdog = null }
      setStatus('')
    }
    frames += 1
  }

  const closeAudioDecoder = () => {
    if (audioDecoder !== null) {
      try {
        if (audioDecoder.state !== 'closed') audioDecoder.close()
      } catch {
        // Already closed.
      }
      audioDecoder = null
    }
    audioPtsByTimestamp = new Map()
  }

  const stopAudioSources = () => {
    for (const source of audioSources) {
      try { source.onended = null; source.stop() } catch { /* already stopped */ }
      try { source.disconnect() } catch { /* already disconnected */ }
    }
    audioSources.clear()
  }

  const flushPendingVideo = () => {
    if (videoRaf !== null) {
      cancelAnimationFrame(videoRaf)
      videoRaf = null
    }
    for (const item of pendingVideoFrames) {
      try { item.frame.close() } catch { /* already closed */ }
    }
    pendingVideoFrames = []
  }

  /** Draw the newest held frame immediately and drop the rest (audio failed). */
  const flushPendingVideoNow = () => {
    if (videoRaf !== null) {
      cancelAnimationFrame(videoRaf)
      videoRaf = null
    }
    if (pendingVideoFrames.length === 0) return
    const latest = pendingVideoFrames[pendingVideoFrames.length - 1]
    for (const item of pendingVideoFrames) {
      if (item === latest) continue
      try { item.frame.close() } catch { /* already closed */ }
    }
    pendingVideoFrames = []
    if (!cancelled) drawFrame(latest.frame)
    try { latest.frame.close() } catch { /* already closed */ }
  }

  const scheduleVideoRaf = () => {
    if (videoRaf !== null) return
    const tick = () => {
      videoRaf = null
      if (cancelled) {
        flushPendingVideo()
        return
      }
      const context = audioContextRef.current
      if (syncClock === null || context === null || pendingVideoFrames.length === 0) return
      if (context.state !== 'running') {
        flushPendingVideoNow()
        return
      }
      const now = context.currentTime
      const base = syncClock
      let dueIndex = -1
      for (let index = 0; index < pendingVideoFrames.length; index += 1) {
        const target = base.baseTime + (pendingVideoFrames[index].timestamp - base.basePts) / 1e6
        if (target <= now + 0.005) dueIndex = index
        else break
      }
      if (dueIndex >= 0) {
        for (let index = 0; index <= dueIndex; index += 1) {
          const item = pendingVideoFrames.shift()
          if (index === dueIndex && !cancelled) drawFrame(item.frame)
          try { item.frame.close() } catch { /* already closed */ }
        }
      }
      if (pendingVideoFrames.length > 0) scheduleVideoRaf()
    }
    videoRaf = requestAnimationFrame(tick)
  }

  /** Present a decoded VideoFrame now, or hold it until its PTS due time. */
  const presentFrame = (frame) => {
    if (cancelled) {
      try { frame.close() } catch { /* already closed */ }
      return
    }
    const context = audioContextRef.current
    if (audioNegotiated && syncClock !== null && context !== null && context.state === 'running') {
      const target = syncClock.baseTime + (frame.timestamp - syncClock.basePts) / 1e6
      const now = context.currentTime
      if (target > now + 0.5) {
        // PTS clocks disagree badly; never freeze video waiting for a far
        // future time. Keep drawing immediately without A/V scheduling.
        if (!videoPtsSyncWarned) {
          videoPtsSyncWarned = true
          reportDiag({ event: 'audio-video-pts-mismatch', framePts: frame.timestamp, audioPts: syncClock.basePts })
        }
      } else if (target > now + 0.005) {
        pendingVideoFrames.push({ frame, timestamp: frame.timestamp })
        // The target delay is ~120 ms (about 8 frames at 60 fps); keep
        // enough headroom for the jitter buffer instead of dropping
        // frames before they reach their presentation time.
        while (pendingVideoFrames.length > 32) {
          const dropped = pendingVideoFrames.shift()
          try { dropped.frame.close() } catch { /* already closed */ }
        }
        scheduleVideoRaf()
        return
      }
    }
    drawFrame(frame)
    try { frame.close() } catch { /* already closed */ }
  }

  const audioFail = (message) => {
    if (cancelled || audioDead) return
    audioDead = true
    reportDiag({ event: 'audio-fail', message })
    closeAudioDecoder()
    stopAudioSources()
    if (audioGain !== null) {
      if (audioGainRef.current === audioGain) audioGainRef.current = null
      try { audioGain.disconnect() } catch { /* already disconnected */ }
      audioGain = null
    }
    syncClock = null
    flushPendingVideoNow()
    if (audioNegotiated) {
      setSoundError(message)
      setSoundNotice(`声音不可用：${message}`)
    }
  }

  const ensureAudioGain = (context) => {
    if (audioGain !== null) return audioGain
    audioGain = context.createGain()
    audioGain.gain.value = 1
    audioGain.connect(context.destination)
    audioGainRef.current = audioGain
    return audioGain
  }

  /** Copy decoded AudioData into a Float32 Web Audio buffer (any format). */
  const audioDataToBuffer = (data, context) => {
    const format = typeof data.format === 'string' ? data.format : 'f32-planar'
    const planar = format.endsWith('-planar')
    const base = planar ? format.slice(0, -7) : format
    const ArrayType = base === 'f32' ? Float32Array : base === 's16' ? Int16Array : base === 's32' ? Int32Array : Uint8Array
    const frames = data.numberOfFrames
    const channels = Math.max(1, data.numberOfChannels)
    const buffer = context.createBuffer(channels, frames, data.sampleRate)
    const interleaved = planar ? null : new ArrayType(frames * channels)
    if (interleaved !== null) data.copyTo(interleaved, { planeIndex: 0, format })
    const scale = base === 's16' ? 1 / 32768 : base === 's32' ? 1 / 2147483648 : base === 'u8' ? 1 / 128 : 1
    const bias = base === 'u8' ? -128 : 0
    for (let channel = 0; channel < channels; channel += 1) {
      const destination = buffer.getChannelData(channel)
      if (planar) {
        const source = new ArrayType(frames)
        data.copyTo(source, { planeIndex: channel, format })
        if (base === 'f32') {
          destination.set(source)
        } else {
          for (let index = 0; index < frames; index += 1) destination[index] = (source[index] + bias) * scale
        }
      } else if (base === 'f32') {
        for (let index = 0; index < frames; index += 1) destination[index] = interleaved[index * channels + channel]
      } else {
        for (let index = 0; index < frames; index += 1) destination[index] = (interleaved[index * channels + channel] + bias) * scale
      }
    }
    return buffer
  }

  const onAudioData = (data) => {
    const packetPts = audioPtsByTimestamp.get(data.timestamp)
    audioPtsByTimestamp.delete(data.timestamp)
    try {
      if (cancelled || audioDead) return
      const context = audioContextRef.current
      if (context === null || context.state === 'closed') return
      if (context.state === 'suspended') {
        if (!audioResumeTried) {
          audioResumeTried = true
          context.resume()
            .then(() => { audioResumeTried = false })
            .catch(() => { audioFail('浏览器阻止了声音播放，请点击声音按钮重试') })
        }
        return
      }
      const now = context.currentTime
      if (syncClock === null || audioNextTime < now - 0.02) {
        const baseTime = now + AUDIO_TARGET_DELAY
        if (Number.isFinite(packetPts)) {
          syncClock = { basePts: packetPts, baseTime }
        } else if (syncClock !== null) {
          syncClock = { basePts: syncClock.basePts + (baseTime - syncClock.baseTime) * 1e6, baseTime }
        }
        audioNextTime = baseTime
        reportDiag({ event: 'audio-anchor', hasPts: Number.isFinite(packetPts), latency: AUDIO_TARGET_DELAY })
      } else if (audioNextTime > now + AUDIO_MAX_BACKLOG) {
        stopAudioSources()
        const baseTime = now + AUDIO_TARGET_DELAY
        if (Number.isFinite(packetPts)) {
          syncClock = { basePts: packetPts, baseTime }
        } else if (syncClock !== null) {
          syncClock = { basePts: syncClock.basePts + (baseTime - syncClock.baseTime) * 1e6, baseTime }
        }
        audioNextTime = baseTime
        reportDiag({ event: 'audio-backlog-reset' })
      }
      const channels = Math.max(1, data.numberOfChannels)
      const buffer = audioDataToBuffer(data, context)
      const source = context.createBufferSource()
      source.buffer = buffer
      source.connect(ensureAudioGain(context))
      source.onended = () => {
        audioSources.delete(source)
        try { source.disconnect() } catch { /* already disconnected */ }
      }
      audioSources.add(source)
      source.start(audioNextTime)
      audioNextTime += data.numberOfFrames / data.sampleRate
      if (!audioFirstOutput) {
        audioFirstOutput = true
        reportDiag({
          event: 'audio-first-output',
          frames: data.numberOfFrames,
          sampleRate: data.sampleRate,
          channels,
          sync: syncClock !== null,
        })
        setSoundNotice('')
        setSoundError('')
      }
    } catch (error) {
      audioFail(error?.message ?? '音频播放失败')
    } finally {
      try { data.close() } catch { /* already closed */ }
    }
  }

  const onAudioMeta = (meta) => {
    if (cancelled || audioDead) return
    reportDiag({
      event: 'audio-meta',
      codec: meta.codec,
      sampleRate: meta.sampleRate,
      channels: meta.channels,
      description: Boolean(meta.description),
    })
    closeAudioDecoder()
    flushPendingVideoNow()
    const description = meta.description ? base64ToBytes(meta.description) : null
    const baseConfig = {
      codec: meta.codec || 'opus',
      sampleRate: meta.sampleRate || 48000,
      numberOfChannels: meta.channels || 2,
    }
    const candidates = description === null ? [baseConfig] : [{ ...baseConfig, description }, baseConfig]
    let lastError = null
    for (const config of candidates) {
      let candidate = null
      try {
        candidate = new AudioDecoder({
          output: onAudioData,
          error: (error) => {
            reportDiag({ event: 'audio-decoder-error', message: error?.message ?? String(error) })
            audioFail(error?.message ?? '音频解码失败')
          },
        })
        candidate.configure(config)
        audioDecoder = candidate
        audioPtsByTimestamp = new Map()
        syncClock = null
        audioNextTime = 0
        setSoundNotice('')
        setSoundError('')
        reportDiag({ event: 'audio-configured', codec: config.codec, description: description !== null })
        return
      } catch (error) {
        lastError = error
        if (candidate !== null) {
          try { candidate.close() } catch { /* already closed */ }
        }
      }
    }
    audioFail(lastError?.message ?? '音频解码器配置失败')
  }

  const onAudioPacket = (packet) => {
    if (cancelled || audioDead || audioDecoder === null) return
    if (packet.length < 12) return
    const view = new DataView(packet.buffer, packet.byteOffset, packet.byteLength)
    const size = view.getUint32(8)
    if (packet.length < 12 + size) return
    const flags = view.getBigUint64(0)
    if ((flags & (1n << 62n)) !== 0n) return
    const pts = Number(flags & ((1n << 61n) - 1n))
    const data = packet.subarray(12, 12 + size)
    const timestamp = audioSyntheticTimestamp
    audioSyntheticTimestamp += 1000
    audioPtsByTimestamp.set(timestamp, pts)
    try {
      audioDecoder.decode(new EncodedAudioChunk({ type: 'key', timestamp, data }))
    } catch (error) {
      audioPtsByTimestamp.delete(timestamp)
      audioFail(error?.message ?? '音频解码失败')
    }
  }

  const onMeta = (meta) => {
    reportDiag({ event: 'h264-meta', codec: meta.codec, description: Boolean(meta.description), width: meta.width, height: meta.height })
    const canvas = canvasRef.current
    if (Number.isFinite(meta.width) && Number.isFinite(meta.height) && meta.width > 0 && meta.height > 0) {
      streamSize = { width: meta.width, height: meta.height }
    }
    if (canvas !== null && streamSize !== null) {
      canvas.width = streamSize.width
      canvas.height = streamSize.height
    }
    decoder = new VideoDecoder({
      output: (frame) => {
        if (cancelled) { frame.close(); return }
        presentFrame(frame)
      },
      error: (error) => {
        reportDiag({ event: 'h264-decoder-error', message: error?.message ?? String(error) })
        fail(error?.message ?? '解码失败')
      },
    })
    const isHevc = meta.codec.startsWith('hvc1.') || meta.codec.startsWith('hev1.')
    const description = meta.description ? base64ToBytes(meta.description) : null
    const avcc = description !== null && !avcNoDescriptionRef.current
    avcCRefUsed.current = avcc
    if (avcc) {
      decoder.configure({
        codec: meta.codec,
        description,
        // Some decoders pick a default surface size without these hints.
        ...(streamSize === null ? {} : { codedWidth: streamSize.width, codedHeight: streamSize.height }),
        optimizeForLatency: true,
      })
    } else if (isHevc) {
      decoder.configure({ codec: meta.codec.replace(/^hvc1\./, 'hev1.'), optimizeForLatency: true })
    } else {
      decoder.configure({ codec: meta.codec, avc: { format: 'annexb' }, optimizeForLatency: true })
    }
    reportDiag({ event: 'h264-configured', codec: meta.codec, avcc, isHevc })
    setStatus(`等待关键帧…（${isHevc ? 'H.265' : 'H.264'}）`)
    watchdog = setTimeout(() => {
      if (!ready && !cancelled) fail('等待关键帧超时')
    }, 6000)
    fpsTimer = setInterval(() => {
      setFps(frames)
      frames = 0
      const bytes = bytesRef.current
      bytesRef.current = 0
      setBitrate(bytes * 8 / 1_000_000)
    }, 1000)
  }

  const onVideoPacket = (buffer) => {
    bytesRef.current += buffer.length
    if (decoder === null) return
    if (buffer.length < 12) return
    const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength)
    const size = view.getUint32(8)
    if (buffer.length < 12 + size) return
    const isConfig = (buffer[0] & 0x40) !== 0
    const isKey = (buffer[0] & 0x20) !== 0
    const payload = buffer.subarray(12, 12 + size)
    let pts = Number(view.getBigUint64(0) & ((1n << 61n) - 1n))
    if (isConfig) {
      configBytes = payload
      prependConfig = true
      return
    }
    const avcc = avcCRefUsed.current
    if (!avcc && configBytes === null) return
    if (awaitingKey && !isKey) return
    if (isKey) {
      awaitingKey = false
      reportDiag({ event: 'h264-key', pts, bytes: size })
    }
    if (pts <= lastPts) pts = lastPts + 1
    lastPts = pts
    const data = avcc
      ? annexbToAvcc(payload)
      : isKey && prependConfig && configBytes !== null
        ? concatBytes(configBytes, payload)
        : payload
    if (isKey) prependConfig = false
    try {
      decoder.decode(new EncodedVideoChunk({ type: isKey ? 'key' : 'delta', timestamp: pts, data }))
    } catch (error) {
      fail(error?.message ?? '解码失败')
    }
  }

  bytesRef.current = 0
  setBitrate(0)
  setFrameReadyKey(null)
  setStatus('连接视频流…')
  setFailed(false)
  if (audioNegotiated) {
    setSoundError('')
    setSoundNotice('正在连接声音…')
  }
  const onVisibilityChange = () => {
    if (cancelled || !audioNegotiated || document.hidden) return
    const context = audioContextRef.current
    if (context !== null && context.state === 'suspended') {
      void context.resume().catch(() => {})
    }
  }
  document.addEventListener('visibilitychange', onVisibilityChange)
  reportDiag({ event: 'h264-open', codec, view, reload })
  try {
    const audioQuery = audioNegotiated ? '&audio=opus' : ''
    socket = new WebSocket(websocketUrl(`/android/live.ws?codec=${codec}${audioQuery}`))
  } catch (error) {
    fail(error?.message ?? '无法建立视频连接')
    return undefined
  }
  socket.binaryType = 'arraybuffer'
  socket.onopen = () => {
    if (!cancelled) setStatus('已连接，等待视频头…')
  }
  socket.onmessage = (event) => {
    if (cancelled) return
    messages += 1
    if (messages <= 6) reportDiag({ event: 'h264-message', n: messages, type: typeof event.data, bytes: event.data?.byteLength ?? event.data?.length ?? 0 })
    try {
      if (typeof event.data === 'string') {
        const message = JSON.parse(event.data)
        if (message !== null && typeof message === 'object' && message.type === 'audio-meta') {
          if (audioNegotiated) onAudioMeta(message)
          return
        }
        if (message !== null && typeof message === 'object' && message.type === 'audio-error') {
          if (audioNegotiated) audioFail(String(message.message ?? '声音不可用'))
          return
        }
        onMeta(message)
        return
      }
      const bytes = new Uint8Array(event.data)
      if (audioNegotiated) {
        if (bytes.length < 1) return
        if (bytes[0] === 0) onVideoPacket(bytes.subarray(1))
        else if (bytes[0] === 1) onAudioPacket(bytes.subarray(1))
        return
      }
      onVideoPacket(bytes)
    } catch (error) {
      fail(error?.message ?? '处理视频数据失败')
    }
  }
  socket.onerror = () => { if (!cancelled) fail('连接失败') }
  socket.onclose = (event) => { if (!cancelled) fail(`连接关闭（${event.code}）`) }

  return () => {
    cancelled = true
    document.removeEventListener('visibilitychange', onVisibilityChange)
    if (socket !== null) {
      try { socket.close() } catch { /* already closed */ }
    }
    flushPendingVideo()
    stopAudioSources()
    closeAudioDecoder()
    if (audioGain !== null) {
      if (audioGainRef.current === audioGain) audioGainRef.current = null
      try { audioGain.disconnect() } catch { /* already disconnected */ }
      audioGain = null
    }
    if (fpsTimer !== null) clearInterval(fpsTimer)
    if (watchdog !== null) clearTimeout(watchdog)
    if (decoder !== null && decoder.state !== 'closed') decoder.close()
    setFrameReadyKey(previous => (previous === frameKey ? null : previous))
  }
    
}

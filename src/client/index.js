/**
 * Browser half of dsh-android-control: a floating live mirror of the phone.
 *
 * It renders into the frame-wide `shell.overlay` slot: a small button while
 * collapsed, and a panel with the MJPEG or WebSocket video stream when
 * expanded. The optional "回控" switch turns clicks, drags, mouse side
 * buttons and wheel scrolling on the mirror into phone input; native wheel
 * scrolling uses the scrcpy control channel while a video stream is open.
 */

import { LIVE_MOVE_INTERVAL_MS, MODE, VIEW, WEB_AUDIO, WEB_CODECS, WHEEL_COALESCE_MS, WHEEL_MAX_UNITS } from './constants.js'
import { ClipboardSyncController, clipboardAutoSupport, digestClipboardText, prepareAutoClipboardAccess } from './clipboard/ClipboardSyncController.js'
import { AndroidKeyboard } from './keyboard/AndroidKeyboard.js'
import { DevicePairingSettings } from './pairing/DevicePairingSettings.js'
import { renderMirrorView } from './mirror/MirrorView.js'
import { useClipboardShortcuts } from './mirror/useClipboardShortcuts.js'
import { startMjpegSession } from './mirror/mjpegSession.js'
import { useInputSync } from './mirror/useInputSync.js'
import { useMirrorWindows } from './mirror/useMirrorWindows.js'
import { useNotices } from './mirror/useNotices.js'
import { usePanelControls } from './mirror/usePanelControls.js'
import { usePointerControl } from './mirror/usePointerControl.js'
import { useRecording } from './mirror/useRecording.js'
import { startVideoSession } from './mirror/videoSession.js'
import { ANCHOR_POS_KEY, PANEL_MIN_WIDTH, PANEL_WIDTH, SIDEBAR_REACH, clampPanelPosition, clampPosition, clearLegacyZoom, fitMirrorSize, mirrorAreaForWidth, normalizeFrameAspect, panelRectForAnchor, readLegacyZoom, readPosition, readStoredPanelArea, storePanelArea, windowsCaptionInset } from './platform/geometry.js'
import { diagnostics, panelChannel, requestPanelOp } from './platform/http.js'
import { detectInputCapabilities, sideButtonAction } from './platform/inputCapabilities.js'
import { applyCapabilityInfo, resetCapabilityInfo } from './platform/capabilities.js'
import { copyFrameToCanvas, elementPoint, encodeCanvasPng, screenshotFilename, snapshotImageBlob, streamFrameKey, triggerBlobDownload, wheelScrollDelta } from './platform/media.js'
import { readStoredCodec, readStoredDevice, readStoredInputMode, readStoredSilentClipboard, storeDevice } from './platform/storage.js'
import { React } from './ui/runtime.js'
import { ensurePanelStyles } from './ui/styles.js'
import { AndroidClipboard, clipboardUi } from './windows/Clipboard.js'
import { AndroidDetails } from './windows/Details.js'
import { AndroidFiles, filesUi } from './windows/Files.js'
import { AndroidPluginSettings } from './settings/AndroidPluginSettings.js'

function AndroidMirror() {
  const [open, setOpen] = React.useState(false)
  const [control, setControl] = React.useState(true)
  const [inputMode, setInputMode] = React.useState(readStoredInputMode)
  const [inputModeMenuOpen, setInputModeMenuOpen] = React.useState(false)
  const [inputModeMenuBox, setInputModeMenuBox] = React.useState(null)
  const [inputCapabilities, setInputCapabilities] = React.useState(detectInputCapabilities)
  const [lastPointerKind, setLastPointerKind] = React.useState(null)
  const [reload, setReload] = React.useState(0)
  const [frame, setFrame] = React.useState(null)
  const [frameReadyKey, setFrameReadyKey] = React.useState(null)
  const [capturing, setCapturing] = React.useState(false)
  const { noticeDetail, notices, pushNotice, setStatus, status } = useNotices()
  const [failed, setFailed] = React.useState(false)
  const [marker, setMarker] = React.useState(null)
  const [gesture, setGesture] = React.useState(null)
  const [multiPoints, setMultiPoints] = React.useState([])
  const [view, setView] = React.useState(WEB_CODECS ? VIEW.video : VIEW.image)
  const [soundOn, setSoundOn] = React.useState(false)
  const [soundNotice, setSoundNotice] = React.useState('')
  const [soundError, setSoundError] = React.useState('')
  const [audioDecoderSupported, setAudioDecoderSupported] = React.useState(WEB_AUDIO ? null : false)
  const audioContextRef = React.useRef(null)
  const audioGainRef = React.useRef(null)
  const [recordingPhase, setRecordingPhase] = React.useState('idle')
  const [recordingElapsedMs, setRecordingElapsedMs] = React.useState(0)
  const [recordingMeta, setRecordingMeta] = React.useState(null)
  const [recordingNotice, setRecordingNotice] = React.useState('')
  const [recordingNoticeTone, setRecordingNoticeTone] = React.useState('')
  const recordingRef = React.useRef(null)
  const [detailsOpen, setDetailsOpen] = React.useState(false)
  const [filesOpen, setFilesOpen] = React.useState(false)
  const [clipboardOpen, setClipboardOpen] = React.useState(false)
  const [silentClipboardOn, setSilentClipboardOn] = React.useState(
    () => readStoredSilentClipboard() && clipboardAutoSupport().supported,
  )
  const [clipboardBusy, setClipboardBusy] = React.useState(false)
  const clipboardControllerRef = React.useRef(null)
  if (clipboardControllerRef.current === null) {
    clipboardControllerRef.current = new ClipboardSyncController({
      now: () => Date.now(),
      setTimeout: (fn, ms) => window.setTimeout(fn, ms),
      clearTimeout: handle => window.clearTimeout(handle),
      isForeground: () => document.visibilityState === 'visible' && document.hasFocus(),
      isActivationActive: () => {
        const activation = navigator.userActivation
        return activation !== null && activation !== undefined && typeof activation.isActive === 'boolean'
          ? activation.isActive
          : true
      },
      readPhone: serial => requestPanelOp('clipboard.read', { serial }),
      writePhone: (serial, text) => requestPanelOp('clipboard.write', { serial, text }),
      writeBrowserText: text => navigator.clipboard.writeText(text),
      readBrowserText: () => navigator.clipboard.readText(),
      digest: digestClipboardText,
      prepareAccess: prepareAutoClipboardAccess,
      onState: (view) => {
        clipboardUi.setState({
          phase: view.phase,
          detail: view.detail,
          lastSyncAt: view.lastSyncAt,
          lastDirection: view.lastDirection,
        })
      },
    })
  }
  const clipboardSupport = clipboardAutoSupport()
  const [inputOpen, setInputOpen] = React.useState(false)
  const [inputValue, setInputValue] = React.useState('')
  const [inputLoading, setInputLoading] = React.useState(false)
  const [inputReady, setInputReady] = React.useState(false)
  const [inputError, setInputError] = React.useState('')
  const [imeState, setImeState] = React.useState(null)
  const [keyboardOpen, setKeyboardOpen] = React.useState(false)
  const [sidebarExpanded, setSidebarExpanded] = React.useState(false)
  const [aboutOpen, setAboutOpen] = React.useState(false)
  const [aboutBox, setAboutBox] = React.useState(null)
  const [dragBarDragging, setDragBarDragging] = React.useState(false)
  const [devices, setDevices] = React.useState([])
  const [deviceSwitcherOpen, setDeviceSwitcherOpen] = React.useState(false)
  const [deviceBox, setDeviceBox] = React.useState(null)
  const [mode, setMode] = React.useState(MODE.loading)
  const [secureWindow, setSecureWindow] = React.useState(false)
  const [panelArea, setPanelArea] = React.useState(readStoredPanelArea)
  const initialZoomRef = React.useRef(null)
  if (initialZoomRef.current === null) {
    initialZoomRef.current = panelArea === null ? (readLegacyZoom() ?? 1) : 1
  }
  const [frameAspect, setFrameAspect] = React.useState(null)
  const frameAspectRef = React.useRef(null)
  const [viewport, setViewport] = React.useState(() => ({
    width: window.innerWidth,
    height: window.innerHeight,
    caption: windowsCaptionInset(),
  }))
  const [resizePreview, setResizePreview] = React.useState(null)
  const [anchor, setAnchor] = React.useState(() => {
    const saved = readPosition(ANCHOR_POS_KEY) ?? {
      x: window.innerWidth - 52 - 20,
      y: window.innerHeight - 52 - 112,
    }
    // A stored anchor from an older session may predate the Windows caption
    // inset; clamp it before the panel is laid out relative to the button.
    return clampPosition(saved.x, saved.y, 52, 52)
  })
  const [panelPosition, setPanelPosition] = React.useState(null)
  const [versionHover, setVersionHover] = React.useState(false)
  const [versionFocus, setVersionFocus] = React.useState(false)
  const [versionPinned, setVersionPinned] = React.useState(false)
  const [hostVersion, setHostVersion] = React.useState(null)
  const [hostVersionStatus, setHostVersionStatus] = React.useState('idle')
  const versionTooltipOpen = versionHover || versionFocus || versionPinned
  const versionOverlayOpen = versionTooltipOpen || aboutOpen
  const anchorRef = React.useRef(anchor)
  React.useEffect(() => { anchorRef.current = anchor }, [anchor])
  const buttonRef = React.useRef(null)
  const panelRef = React.useRef(null)
  const panelHeaderRef = React.useRef(null)
  const versionWrapRef = React.useRef(null)
  const aboutButtonRef = React.useRef(null)
  const aboutPopupRef = React.useRef(null)
  const deviceButtonRef = React.useRef(null)
  const devicePopupRef = React.useRef(null)
  const clipboardButtonRef = React.useRef(null)
  const clipboardFlyoutRef = React.useRef(null)
  const buttonDragRef = React.useRef(null)
  const panelDragRef = React.useRef(null)
  const panelResizeRef = React.useRef(null)
  const resizeRafRef = React.useRef(null)
  const inputModeWrapRef = React.useRef(null)
  const railDragRef = React.useRef(null)
  const railSuppressClickRef = React.useRef(false)
  const dragBarDragRef = React.useRef(null)
  const inputModePressRef = React.useRef(null)
  const inputModeSuppressClickRef = React.useRef(false)
  const inputModeMenuRef = React.useRef(null)
  const pointerKindRef = React.useRef(null)
  const {
    clipboardFlyoutBox,
    clipboardFlyoutOpen,
    closeClipboardFlyout,
    clipboardShortcutButtonHandlers,
    clipboardFlyoutHandlers,
  } = useClipboardShortcuts({
    open,
    mode,
    sidebarExpanded,
    panelRef,
    clipboardButtonRef,
    clipboardFlyoutRef,
  })
  /** Active synthetic mouse press: { pointerId, buttons:Set, ... }. */
  const mouseRef = React.useRef(null)
  /** Coalescing state for button-less hover moves. */
  const mouseHoverRef = React.useRef({ pending: null, timer: null, lastSentAt: 0 })
  /** Host-side mouse backend lifecycle: idle → pending → enabled. */
  const mouseBackendRef = React.useRef({ state: 'idle', mode: null, token: 0 })
  const [info, setInfo] = React.useState(null)
  const [debugOn, setDebugOn] = React.useState(false)
  const [stayAwakeBusy, setStayAwakeBusy] = React.useState(false)
  const [bitrate, setBitrate] = React.useState(0)
  const bytesRef = React.useRef(0)
  const syncTimerRef = React.useRef(null)
  const prepareTimerRef = React.useRef(null)
  const compositionRef = React.useRef(false)
  const imePollRef = React.useRef(null)
  const inputOpenRef = React.useRef(false)
  const autoInputRef = React.useRef(false)
  React.useEffect(() => { inputOpenRef.current = inputOpen }, [inputOpen])
  const inputValueRef = React.useRef('')
  React.useEffect(() => { inputValueRef.current = inputValue }, [inputValue])
  const inputReadyRef = React.useRef(false)
  React.useEffect(() => { inputReadyRef.current = inputReady }, [inputReady])
  const keyboardAutoInputRef = React.useRef(false)
  // Stateful sync: the browser owns the full desired text plus a monotonic
  // revision; the Host computes the delta from its last applied baseline.
  const pumpRef = React.useRef(null)
  const sessionIdRef = React.useRef(null)
  const preparedFieldIdRef = React.useRef('')
  const desiredTextRef = React.useRef('')
  const desiredRevisionRef = React.useRef(0)
  const ackedRevisionRef = React.useRef(0)
  const inFlightRef = React.useRef(false)
  const dirtyRef = React.useRef(false)
  const pendingSubmitRef = React.useRef(false)
  const loadingRef = React.useRef(false)
  const prepareTokenRef = React.useRef(0)
  const epochRef = React.useRef(0)
  const retryAttemptRef = React.useRef(0)
  const imeCheckPendingRef = React.useRef(false)
  const fallbackModeRef = React.useRef(false)
  const fallbackTextRef = React.useRef('')
  React.useEffect(() => () => {
    if (syncTimerRef.current !== null) clearTimeout(syncTimerRef.current)
    if (prepareTimerRef.current !== null) clearTimeout(prepareTimerRef.current)
    if (imePollRef.current !== null) clearTimeout(imePollRef.current)
    epochRef.current += 1
    prepareTokenRef.current += 1
  }, [])
  const [savedCodec, setSavedCodec] = React.useState(readStoredCodec)
  const h265RetriesRef = React.useRef(0)
  const [browserHevcSupported, setBrowserHevcSupported] = React.useState(WEB_CODECS ? null : false)
  const [phoneHevcSupported, setPhoneHevcSupported] = React.useState(null)
  const [hevcRuntimeFallback, setHevcRuntimeFallback] = React.useState('')
  const [fps, setFps] = React.useState(0)
  const canvasRef = React.useRef(null)
  const viewportRef = React.useRef(null)
  const imageBlobRef = React.useRef(null)
  const captureBusyRef = React.useRef(false)
  const h264RetriesRef = React.useRef(0)
  const avcNoDescriptionRef = React.useRef(false)
  const avcCRefUsed = React.useRef(false)
  const retryRef = React.useRef(null)
  // Hybrid H.265 support: the phone must have a hardware HEVC encoder AND
  // the browser must be able to decode the stream. A definitive "no" from
  // either side resolves to false; otherwise null means still checking.
  const hybridHevcSupported = browserHevcSupported === false || phoneHevcSupported === false
    ? false
    : browserHevcSupported === true && phoneHevcSupported === true
      ? true
      : null
  const effectiveCodec = hybridHevcSupported === null
    ? (savedCodec === 'h264' ? 'h264' : null)
    : hybridHevcSupported && savedCodec !== 'h264' ? 'h265' : 'h264'
  const hevcUnsupportedReason = hybridHevcSupported === true
    ? ''
    : browserHevcSupported === false && phoneHevcSupported === false
      ? '浏览器与手机均不支持'
      : browserHevcSupported === false
        ? '当前浏览器不支持 HEVC 解码'
        : phoneHevcSupported === false
          ? '手机不支持 HEVC 硬件编码'
          : '正在检测 H.265 支持…'
  const hevcFallbackNotice = savedCodec === 'h265' && hybridHevcSupported === false
    ? `不支持 H.265，已自动退回 H.264（${hevcUnsupportedReason}）`
    : ''
  const currentStreamKey = streamFrameKey(view, reload, effectiveCodec ?? 'pending', open, mode)
  const frameReady = mode === MODE.ready && !failed && frameReadyKey === currentStreamKey
  const captureDisabled = capturing || secureWindow || !frameReady
  const captureTitle = capturing
    ? '正在生成截图…'
    : secureWindow
      ? '当前画面受保护，无法截图'
      : !frameReady
        ? '画面尚未就绪，暂时无法截图'
        : '截取当前画面（下载 PNG 到本机）'
  const activeGroup = devices.find(group => group.transports.some(transport => transport.active === true)) ?? null
  const activeTransport = activeGroup === null
    ? undefined
    : (activeGroup.transports.find(transport => transport.active === true)
      ?? activeGroup.transports.find(transport => transport.state === 'device'))
  const activeDevice = activeGroup === null || activeTransport === undefined
    ? null
    : { ...activeTransport, model: activeGroup.model }
  const deviceLabel = activeDevice === null
    ? '未连接'
    : `${activeDevice.model ? `${activeDevice.model} · ` : ''}${activeDevice.transport === 'usb' ? 'USB' : activeDevice.transport === 'app' ? 'APP' : 'Wi-Fi'}`
  const stayAwakeOn = info !== null && typeof info.stayAwake === 'boolean' ? info.stayAwake : null
  const inputBarVisible = inputOpen && mode === MODE.ready && !keyboardOpen
  const infoAspect = info !== null
    && Number.isFinite(Number(info.deviceWidth))
    && Number.isFinite(Number(info.deviceHeight))
    && Number(info.deviceWidth) > 0
    && Number(info.deviceHeight) > 0
    ? Number(info.deviceWidth) / Number(info.deviceHeight)
    : null
  // The last decoded frame wins. Info is only a placeholder before the
  // first frame and never an authoritative orientation source.
  const layoutAspect = normalizeFrameAspect(frameAspect ?? infoAspect)
  const pendingMirrorWidth = Math.max(
    1,
    PANEL_WIDTH * initialZoomRef.current,
  )
  const effectiveArea = panelArea ?? mirrorAreaForWidth(pendingMirrorWidth, layoutAspect)
  const minMirrorWidth = Math.max(0, PANEL_MIN_WIDTH)
  const mirrorMaxWidth = Math.max(0, viewport.width - 16 - SIDEBAR_REACH)
  const mirrorMaxHeight = Math.max(
    0,
    viewport.height - viewport.caption - 16,
  )
  const fittedMirror = fitMirrorSize(
    effectiveArea,
    layoutAspect,
    mirrorMaxWidth,
    mirrorMaxHeight,
    minMirrorWidth,
  )
  const frameWidth = resizePreview === null ? fittedMirror.width : resizePreview.width
  const frameHeight = resizePreview === null ? fittedMirror.height : resizePreview.height
  const displayAspect = resizePreview === null
    ? layoutAspect
    : normalizeFrameAspect(resizePreview.width / resizePreview.height)
  const panelWidth = frameWidth
  const panelHeight = frameHeight
  const panelClampHeight = mode === MODE.ready ? panelHeight : 240
  /** Right-edge rail overhang reserved whenever the ready panel is shown. */
  const railReserve = mode === MODE.ready ? SIDEBAR_REACH : 0
  const resizeHandleVisible = mode === MODE.ready && frameAspect !== null
  const noteFrameSize = React.useCallback((width, height) => {
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return
    const next = width / height
    const previous = frameAspectRef.current
    if (previous !== null && Math.abs(previous - next) < 1e-6) return
    frameAspectRef.current = next
    setFrameAspect(next)
  }, [])

  React.useEffect(() => {
    if (panelArea !== null || frameAspect === null) return
    const area = mirrorAreaForWidth(Math.max(1, pendingMirrorWidth), frameAspect)
    setPanelArea(area)
    if (storePanelArea(area)) clearLegacyZoom()
  }, [panelArea, frameAspect, pendingMirrorWidth])

  React.useEffect(() => {
    if (panelArea !== null) clearLegacyZoom()
  }, [])

  // A recording belongs to exactly one mirror session (view, device, codec,
  // reload, sound mode). Any change finalizes and exports the current file
  // instead of letting it span a stream restart.
  const recordingSourceKey = `${currentStreamKey}|${activeDevice?.serial ?? ''}|${soundOn ? 'audio' : 'muted'}`

  // Browser side of the hybrid H.265 check: WebCodecs must expose an HEVC
  // decoder for the codec strings the stream can carry.
  React.useEffect(() => {
    if (!WEB_CODECS) return undefined
    let cancelled = false
    const probe = async () => {
      let supported = false
      try {
        const results = await Promise.allSettled([
          VideoDecoder.isConfigSupported({ codec: 'hev1.1.6.L93.B0' }),
          VideoDecoder.isConfigSupported({ codec: 'hvc1.1.6.L93.B0' }),
        ])
        supported = results.some(result => result.status === 'fulfilled' && result.value?.supported === true)
      } catch {
        supported = false
      }
      if (!cancelled) setBrowserHevcSupported(supported)
    }
    void probe()
    return () => { cancelled = true }
  }, [])

  // Browser side of the audio check: WebCodecs must decode Opus and the
  // Web Audio clock is used to schedule PCM chunks.
  React.useEffect(() => {
    if (!WEB_AUDIO) {
      setAudioDecoderSupported(false)
      return undefined
    }
    let cancelled = false
    const probe = async () => {
      let supported = false
      try {
        const results = await Promise.allSettled([
          AudioDecoder.isConfigSupported({ codec: 'opus', sampleRate: 48000, numberOfChannels: 2 }),
          AudioDecoder.isConfigSupported({
            codec: 'opus',
            sampleRate: 48000,
            numberOfChannels: 2,
            description: Uint8Array.from([0x4f, 0x70, 0x75, 0x73, 0x48, 0x65, 0x61, 0x64, 0x01, 0x02, 0x38, 0x01, 0x80, 0xbb, 0x00, 0x00, 0x00, 0x00, 0x00]),
          }),
        ])
        supported = results.some(result => result.status === 'fulfilled' && result.value?.supported === true)
      } catch {
        supported = false
      }
      if (!cancelled) setAudioDecoderSupported(supported)
    }
    void probe()
    return () => { cancelled = true }
  }, [])

  // Sound is only meaningful while the video stream is active; leaving the
  // panel/video view turns it off and the cleanup effect below closes the
  // AudioContext (so reopening never auto-plays without a user gesture).
  React.useEffect(() => {
    if (!open || mode !== MODE.ready || view !== VIEW.video) {
      setSoundOn(false)
      setSoundNotice('')
      setSoundError('')
    }
  }, [open, mode, view])

  React.useEffect(() => {
    if (soundOn) return undefined
    const context = audioContextRef.current
    audioContextRef.current = null
    if (context !== null && context.state !== 'closed') {
      try { void context.close().catch(() => {}) } catch { /* already closed */ }
    }
    return undefined
  }, [soundOn])

  React.useEffect(() => () => {
    const context = audioContextRef.current
    audioContextRef.current = null
    if (context !== null && context.state !== 'closed') {
      try { void context.close().catch(() => {}) } catch { /* already closed */ }
    }
  }, [])

  const refreshInfo = React.useCallback(async () => {
    try {
      const response = await fetch('/android/info', { cache: 'no-store' })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const data = await response.json()
      if (!data) throw new Error('empty info response')
      diagnostics.enabled = data.debug === true
      setDebugOn(data.debug === true)
      setInfo(data)
      applyCapabilityInfo(data)
      // Only true when the Host confirmed a hardware HEVC encoder.
      setPhoneHevcSupported(data.hevcHardwareEncoder === true)
    } catch {
      // Details stay at their previous values; unknown phone capability
      // stays conservative (H.265 unavailable) instead of hanging auto-pick.
      setPhoneHevcSupported(previous => (previous === null ? false : previous))
    }
  }, [])

  const refreshDevices = React.useCallback(async () => {
    try {
      const response = await fetch('/android/devices', { cache: 'no-store' })
      if (!response.ok) return null
      const data = await response.json()
      if (!Array.isArray(data?.devices)) return null
      setDevices(data.devices)
      return data.devices
    } catch {
      // The picker keeps the last known list.
      return null
    }
  }, [])

  const selectDevice = React.useCallback(async (serial, options = {}) => {
    const silent = options.silent === true
    const label = typeof options.label === 'string' && options.label !== '' ? options.label : serial
    if (!silent) setStatus(`切换设备 → ${label}…`)
    try {
      const response = await fetch('/android/select', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ serial }),
      })
      const body = await response.json().catch(() => ({}))
      if (!response.ok) throw new Error(body.message ?? `HTTP ${response.status}`)
      if (!silent) setStatus(`已切换到 ${label}`, 'info', { toast: '已切换设备' })
      storeDevice(serial)
      if (filesUi.state.filesOpen) {
        filesUi.setState({ filesOpen: false })
        setFilesOpen(false)
      }
      if (clipboardUi.state.clipboardOpen) {
        clipboardUi.setState({ clipboardOpen: false })
        setClipboardOpen(false)
      }
      setMode(MODE.ready)
      setDeviceSwitcherOpen(false)
      setDeviceBox(null)
      setFrame(null)
      setFailed(false)
      setInfo(null)
      resetCapabilityInfo()
      setPhoneHevcSupported(null)
      setHevcRuntimeFallback('')
      setReload(value => value + 1)
      await refreshDevices()
      await refreshInfo()
    } catch (error) {
      if (!silent) setStatus(`切换失败：${error.message}`, 'error')
    }
  }, [refreshDevices, refreshInfo])

  const resolveDeviceGate = React.useCallback(async () => {
    setMode(MODE.loading)
    const groups = await refreshDevices()
    if (groups === null) {
      // The list is unknown: let the user retry from the selection screen.
      setMode(MODE.select)
      return
    }
    const transports = groups.flatMap(group => group.transports)
    const stored = readStoredDevice()
    const rememberedOnline = stored !== null
      && transports.some(transport => transport.serial === stored && transport.state === 'device')
    if (!rememberedOnline) {
      // No usable remembered device: ask before showing a screen.
      setStatus('')
      setFailed(false)
      setFrame(null)
      setMode(MODE.select)
      return
    }
    setMode(MODE.ready)
    const active = transports.find(transport => transport.active === true)
    if (active === undefined || active.serial !== stored) void selectDevice(stored, { silent: true })
  }, [refreshDevices, selectDevice])

  React.useEffect(() => {
    if (!open) return undefined
    void refreshInfo()
    void resolveDeviceGate()
    return undefined
  }, [open, refreshDevices, refreshInfo, resolveDeviceGate])

  // Re-read the phone's Developer options switch whenever the details
  // window opens so a change made on the phone is picked up.
  React.useEffect(() => {
    if (!open || !detailsOpen) return undefined
    void refreshInfo()
    return undefined
  }, [open, detailsOpen, refreshInfo])

  // APP capability state can change while the panel is open (for example the
  // user grants Shizuku or enables accessibility). Poll the lightweight Host
  // snapshot, which reads current connection metadata without device RPCs.
  React.useEffect(() => {
    if (!open || mode !== MODE.ready || info?.transport !== 'app') return undefined
    const timer = setInterval(() => { void refreshInfo() }, 5_000)
    timer.unref?.()
    const onFocus = () => { void refreshInfo() }
    window.addEventListener('focus', onFocus)
    return () => {
      clearInterval(timer)
      window.removeEventListener('focus', onFocus)
    }
  }, [open, mode, info?.transport, refreshInfo])

  // Do not launch a video stream that the helper cannot provide; show the
  // native image stream instead. Once a video attempt fails we keep the
  // explicit error view (no automatic fallback after failure).
  React.useEffect(() => {
    if (!open || mode !== MODE.ready || info?.transport !== 'app') return
    if (info.videoStreamAvailable === false && view === VIEW.video) {
      setView(VIEW.image)
    }
  }, [open, mode, info, view])

  // The Host reports its own package version; fetch on each tooltip open so a
  // reloaded Host is reflected without a page refresh.
  React.useEffect(() => {
    if (!open || !versionOverlayOpen) return undefined
    let cancelled = false
    setHostVersionStatus(previous => (previous === 'ready' ? previous : 'loading'))
    fetch('/android/version', { cache: 'no-store' })
      .then(async (response) => {
        if (!response.ok) throw new Error(`version request failed: ${response.status}`)
        const data = await response.json()
        if (cancelled) return
        const next = typeof data?.version === 'string' && data.version !== '' ? data.version : null
        setHostVersion(next)
        setHostVersionStatus('ready')
      })
      .catch(() => {
        if (cancelled) return
        setHostVersionStatus('error')
      })
    return () => { cancelled = true }
  }, [open, versionOverlayOpen])

  React.useEffect(() => {
    if (!open || !versionOverlayOpen) return undefined
    const onKeyDown = (event) => {
      if (event.key !== 'Escape') return
      setVersionPinned(false)
      setVersionHover(false)
      setVersionFocus(false)
      setAboutOpen(false)
      setAboutBox(null)
      event.preventDefault()
      event.stopPropagation()
    }
    document.addEventListener('keydown', onKeyDown, true)
    return () => document.removeEventListener('keydown', onKeyDown, true)
  }, [open, versionOverlayOpen])

  React.useEffect(() => {
    if (!open || !versionPinned) return undefined
    const onPointerDown = (event) => {
      const wrap = versionWrapRef.current
      if (wrap !== null && event.target instanceof Node && wrap.contains(event.target)) return
      setVersionPinned(false)
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    return () => document.removeEventListener('pointerdown', onPointerDown, true)
  }, [open, versionPinned])

  React.useEffect(() => {
    if (!open || !aboutOpen) return undefined
    const onPointerDown = (event) => {
      const target = event.target
      if (!(target instanceof Node)) return
      if (aboutPopupRef.current?.contains(target)) return
      if (aboutButtonRef.current?.contains(target)) return
      setAboutOpen(false)
      setAboutBox(null)
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    return () => document.removeEventListener('pointerdown', onPointerDown, true)
  }, [open, aboutOpen])

  React.useEffect(() => {
    if (!open || !deviceSwitcherOpen) return undefined
    const onKeyDown = (event) => {
      if (event.key !== 'Escape') return
      setDeviceSwitcherOpen(false)
      setDeviceBox(null)
      event.preventDefault()
      event.stopPropagation()
    }
    document.addEventListener('keydown', onKeyDown, true)
    return () => document.removeEventListener('keydown', onKeyDown, true)
  }, [open, deviceSwitcherOpen])

  React.useEffect(() => {
    if (!open || !deviceSwitcherOpen) return undefined
    const onPointerDown = (event) => {
      const target = event.target
      if (!(target instanceof Node)) return
      if (devicePopupRef.current?.contains(target)) return
      if (deviceButtonRef.current?.contains(target)) return
      setDeviceSwitcherOpen(false)
      setDeviceBox(null)
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    return () => document.removeEventListener('pointerdown', onPointerDown, true)
  }, [open, deviceSwitcherOpen])

  // Re-read matchMedia/navigator each time the mode menu opens so a mouse
  // plugged in after the page loaded is reflected in the hint.
  React.useEffect(() => {
    if (!inputModeMenuOpen) return
    setInputCapabilities(detectInputCapabilities())
  }, [inputModeMenuOpen])

  React.useEffect(() => {
    if (!open || !inputModeMenuOpen) return undefined
    const onKeyDown = (event) => {
      if (event.key !== 'Escape') return
      setInputModeMenuOpen(false)
      event.preventDefault()
      event.stopPropagation()
    }
    document.addEventListener('keydown', onKeyDown, true)
    return () => document.removeEventListener('keydown', onKeyDown, true)
  }, [open, inputModeMenuOpen])

  React.useEffect(() => {
    if (!open || !inputModeMenuOpen) return undefined
    const onPointerDown = (event) => {
      const target = event.target
      if (!(target instanceof Node)) return
      if (inputModeWrapRef.current?.contains(target)) return
      if (inputModeMenuRef.current?.contains(target)) return
      setInputModeMenuOpen(false)
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    return () => document.removeEventListener('pointerdown', onPointerDown, true)
  }, [open, inputModeMenuOpen])

  // Esc collapses the expanded rail only when no popover or menu consumed
  // it first. Outside clicks intentionally leave the rail expanded.
  React.useEffect(() => {
    if (!open || !sidebarExpanded || aboutOpen || deviceSwitcherOpen || inputModeMenuOpen) return undefined
    const onKeyDown = (event) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      setSidebarExpanded(false)
      event.preventDefault()
      event.stopPropagation()
    }
    document.addEventListener('keydown', onKeyDown, true)
    return () => document.removeEventListener('keydown', onKeyDown, true)
  }, [open, sidebarExpanded, aboutOpen, deviceSwitcherOpen, inputModeMenuOpen])

  // The borderless rail only exists in the ready state; drop its transient
  // state whenever the panel falls back to the loading/selection card.
  React.useEffect(() => {
    if (mode === MODE.ready) return
    setSidebarExpanded(false)
    setAboutOpen(false)
    setAboutBox(null)
    setDeviceSwitcherOpen(false)
    setDeviceBox(null)
    setInputModeMenuOpen(false)
    railDragRef.current = null
    dragBarDragRef.current = null
    setDragBarDragging(false)
  }, [mode])

  React.useEffect(() => {
    if (!open) return undefined
    panelChannel.retain()
    return () => panelChannel.release()
  }, [open])

  // FLAG_SECURE windows render black in the mirror; surface that state.
  React.useEffect(() => {
    if (!open || mode !== MODE.ready) {
      setSecureWindow(false)
      return undefined
    }
    let cancelled = false
    const tick = () => {
      requestPanelOp('secure.get', {})
        .then((data) => { if (!cancelled && data) setSecureWindow(data.secure === true) })
        .catch(() => {})
    }
    tick()
    const timer = setInterval(tick, 2000)
    timer.unref?.()
    return () => {
      cancelled = true
      clearInterval(timer)
    }
  }, [open, mode])

  // Low-latency path: the host pushes WebSocket messages (one meta text frame
  // followed by binary video packets). A WebSocket avoids fetch-body
  // buffering, which could hold back the tail of a large key frame.
  const appTransport = activeDevice?.transport === 'app'
  const appInfoReady = info?.transport === 'app'
  const videoStreamAllowed = !(appTransport && !appInfoReady)
    && !(appInfoReady && info.videoStreamAvailable === false)
  const imageStreamAllowed = !(appTransport && !appInfoReady)
    && !(appInfoReady && info.imageStreamAvailable === false)

  React.useEffect(() => {
    if (!videoStreamAllowed) return undefined
    return startVideoSession({
      open,
      reload,
      setReload,
      setFrameReadyKey,
      setStatus,
      setFailed,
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
    })
  }, [open, mode, view, reload, effectiveCodec, soundOn, noteFrameSize, videoStreamAllowed])

  React.useEffect(() => {
    if (!imageStreamAllowed) return undefined
    return startMjpegSession({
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
    })
  }, [open, mode, view, reload, imageStreamAllowed])

  React.useEffect(() => () => {
    if (retryRef.current !== null) clearTimeout(retryRef.current)
  }, [])

  const { isFinalizing, isRecording, startRecording, stopRecording } = useRecording({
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
  })

  const { closeInputBar, closeKeyboardWindow, compositionEnd, compositionStart, inputKeyDown, openInputBar, openKeyboardWindow, refreshIme, scheduleImeCheck, sendAndroidKey, setInputText, submitInput, virtualBackspace, virtualEnter, virtualTypeChar } = useInputSync({
    setStatus,
    setInputOpen,
    setInputValue,
    setInputLoading,
    setInputReady,
    setInputError,
    setImeState,
    setKeyboardOpen,
    syncTimerRef,
    prepareTimerRef,
    compositionRef,
    imePollRef,
    inputOpenRef,
    autoInputRef,
    inputValueRef,
    inputReadyRef,
    keyboardAutoInputRef,
    pumpRef,
    sessionIdRef,
    preparedFieldIdRef,
    desiredTextRef,
    desiredRevisionRef,
    ackedRevisionRef,
    inFlightRef,
    dirtyRef,
    pendingSubmitRef,
    loadingRef,
    prepareTokenRef,
    epochRef,
    retryAttemptRef,
    imeCheckPendingRef,
    fallbackModeRef,
    fallbackTextRef,
  })

  const { closeDetailsWindow, closeFilesWindow, toggleClipboardWindow, toggleDetailsWindow, toggleFilesWindow } = useMirrorWindows({
    open,
    noticeDetail,
    setStatus,
    status,
    view,
    detailsOpen,
    setDetailsOpen,
    filesOpen,
    setFilesOpen,
    clipboardOpen,
    setClipboardOpen,
    setSilentClipboardOn,
    silentClipboardOn,
    clipboardBusy,
    setClipboardBusy,
    clipboardControllerRef,
    clipboardSupport,
    inputOpen,
    inputValue,
    inputLoading,
    inputReady,
    inputError,
    imeState,
    keyboardOpen,
    mode,
    panelRef,
    info,
    setInfo,
    debugOn,
    setDebugOn,
    setStayAwakeBusy,
    stayAwakeBusy,
    bitrate,
    setSavedCodec,
    setHevcRuntimeFallback,
    fps,
    hybridHevcSupported,
    effectiveCodec,
    hevcUnsupportedReason,
    activeDevice,
    deviceLabel,
    stayAwakeOn,
    railReserve,
    closeInputBar,
    closeKeyboardWindow,
    compositionEnd,
    compositionStart,
    inputKeyDown,
    openInputBar,
    sendAndroidKey,
    setInputText,
    submitInput,
    virtualBackspace,
    virtualEnter,
    virtualTypeChar,
  })

  const sendWake = React.useCallback(() => {
    setStatus('发送唤醒…')
    requestPanelOp('wake', {})
      .then((body) => {
        const timing = body.latencyMs === undefined ? '' : ` · ${body.latencyMs} ms`
        if (body.locked === true) {
          setStatus(
            `设备已唤醒，但仍停留在安全锁屏（需要在手机上解锁）${timing}`,
            'warning',
            { toast: '设备仍在锁屏，请解锁' },
          )
        } else {
          setStatus(`已唤醒屏幕，画面会自动恢复${timing}`)
        }
        // Keep the existing session: the server sends an IDR every second
        // (i-frame-interval=1), so frames resume without a reconnect.
        // Only restart when the stream had already given up.
        if (failed) setReload(value => value + 1)
      })
      .catch((error) => setStatus(`唤醒失败：${error.message}`, 'error'))
  }, [failed])

  /**
   * Capture the currently displayed stream on the client: copy the video
   * canvas or decode the latest JPEG blob into a detached canvas, encode
   * PNG and hand it to the browser as a local download. No host route or
   * device access is involved.
   */
  const captureFrame = React.useCallback(async () => {
    if (captureBusyRef.current || capturing) return
    if (secureWindow) {
      setStatus('当前画面受保护，无法截图', 'error')
      return
    }
    if (!frameReady) {
      setStatus('当前没有可截取的画面', 'error')
      return
    }
    const videoCanvas = view === VIEW.video ? canvasRef.current : null
    const imageBlob = view === VIEW.image ? imageBlobRef.current : null
    if (view === VIEW.video && videoCanvas === null) {
      setStatus('截图失败：画面尚未就绪', 'error')
      return
    }
    if (view === VIEW.image && imageBlob === null) {
      setStatus('截图失败：画面尚未就绪', 'error')
      return
    }
    captureBusyRef.current = true
    setCapturing(true)
    setStatus('正在生成截图…')
    let snapshot = null
    try {
      snapshot = view === VIEW.video
        ? copyFrameToCanvas(videoCanvas, videoCanvas.width, videoCanvas.height)
        : await snapshotImageBlob(imageBlob)
      const blob = await encodeCanvasPng(snapshot)
      triggerBlobDownload(blob, screenshotFilename())
      setStatus(`已开始下载截图（${snapshot.width}×${snapshot.height}）`)
    } catch (error) {
      setStatus(`截图失败：${error instanceof Error ? error.message : String(error)}`, 'error')
    } finally {
      if (snapshot !== null) {
        snapshot.width = 0
        snapshot.height = 0
      }
      captureBusyRef.current = false
      setCapturing(false)
    }
  }, [capturing, frameReady, secureWindow, view])

  const sendTap = React.useCallback((x, y, localX, localY) => {
    setMarker({ x: localX, y: localY })
    setStatus('发送点击…')
    // Normalized coordinates: independent of how the frame was scaled or
    // letterboxed, so the host never has to trust its own frame metadata.
    requestPanelOp('tap', { normalized: true, x, y })
      .then((body) => {
        const where = body.x === undefined ? '' : ` ${body.x}, ${body.y}`
        const timing = body.latencyMs === undefined ? '' : ` · ${body.latencyMs} ms`
        setStatus(`已点击${where}${timing}`, 'info', { toast: false })
        scheduleImeCheck()
      })
      .catch((error) => {
        setStatus(`点击失败：${error.message}`, 'error')
      })
  }, [scheduleImeCheck])

  const flushLiveMove = (state) => {
    if (state === null || state.active !== true || state.fallback || !state.holdDone) return
    state.lastSentAt = Date.now()
    state.moved = true
    setStatus('拖动中…')
    const payload = { normalized: true, x: state.lastX, y: state.lastY }
    if (panelChannel.trySend('move', payload)) return
    state.chain = state.chain
      .then(() => requestPanelOp('move', payload))
      .catch((error) => { setStatus(`拖动失败：${error.message}`, 'error') })
  }

  const queueLiveMove = (state) => {
    if (state === null || state.active !== true || state.fallback || !state.holdDone) return
    if (state.timer !== null) return
    const wait = Math.max(0, LIVE_MOVE_INTERVAL_MS - (Date.now() - state.lastSentAt))
    if (wait === 0) {
      flushLiveMove(state)
      return
    }
    state.timer = setTimeout(() => {
      state.timer = null
      if (liveDragRef.current !== state || state.active !== true) return
      flushLiveMove(state)
    }, wait)
  }

  const completeLiveRelease = (state) => {
    if (state === null || state.release === null) return
    const { x, y, startX, startY, durationMs } = state.release
    state.release = null
    if (state.fallback) {
      setStatus('拖放中…')
      requestPanelOp('drag', {
        normalized: true,
        fromX: startX,
        fromY: startY,
        toX: x,
        toY: y,
        durationMs: Math.max(800, Math.min(2000, durationMs)),
      })
        .then((body) => {
          const timing = body.latencyMs === undefined ? '' : ` · ${body.latencyMs} ms`
          setStatus(`已拖放${timing}`, 'info', { toast: false })
        })
        .catch((error) => setStatus(`拖放失败：${error.message}`, 'error'))
      return
    }
    if (state.holdFailed) return
    if (state.moved) {
      const movePayload = { normalized: true, x, y }
      if (!panelChannel.trySend('move', movePayload)) {
        state.chain = state.chain
          .then(() => requestPanelOp('move', movePayload))
          .catch(() => {})
      }
    }
    state.chain = state.chain
      .then(() => requestPanelOp('release', { normalized: true, x, y }))
      .then(() => setStatus(state.moved ? '已拖动' : '已长按', 'info', { toast: false }))
      .catch((error) => setStatus(`释放失败：${error.message}`, 'error'))
  }

  const beginLiveDrag = React.useCallback((normalizedX, normalizedY, localX, localY) => {
    setMarker({ x: localX, y: localY })
    setStatus('长按中…')
    const state = {
      active: true,
      fallback: false,
      holdDone: false,
      holdFailed: false,
      moved: false,
      lastX: normalizedX,
      lastY: normalizedY,
      lastSentAt: 0,
      timer: null,
      chain: Promise.resolve(),
      release: null,
      holdWaiters: [],
    }
    liveDragRef.current = state
    const notifyHoldWaiters = (ok) => {
      const waiters = state.holdWaiters
      state.holdWaiters = []
      for (const waiter of waiters) {
        try {
          waiter(ok)
        } catch {
          // A waiter must never break the single-finger hold path.
        }
      }
    }
    requestPanelOp('hold', { normalized: true, x: normalizedX, y: normalizedY }).then(
      () => {
        state.holdDone = true
        notifyHoldWaiters(true)
        if (state.release !== null) {
          completeLiveRelease(state)
          return
        }
        if (state.active && (state.lastX !== normalizedX || state.lastY !== normalizedY)) {
          queueLiveMove(state)
        }
      },
      (error) => {
        state.holdDone = true
        if (error?.status === 409) {
          // No control session (image mode): fall back to `input draganddrop`.
          state.fallback = true
        } else {
          state.holdFailed = true
          setStatus(`长按失败：${error.message}`, 'error')
        }
        notifyHoldWaiters(false)
        if (state.release !== null) completeLiveRelease(state)
      },
    )
  }, [])

  const moveLiveDrag = React.useCallback((normalizedX, normalizedY) => {
    const state = liveDragRef.current
    if (state === null || state.active !== true || state.fallback) return
    if (normalizedX !== state.lastX || normalizedY !== state.lastY) state.moved = true
    state.lastX = normalizedX
    state.lastY = normalizedY
    if (!state.holdDone) return
    queueLiveMove(state)
  }, [])

  const endLiveDrag = React.useCallback((normalizedX, normalizedY, startX, startY, durationMs) => {
    const state = liveDragRef.current
    liveDragRef.current = null
    if (state === null) return
    state.active = false
    if (state.timer !== null) {
      clearTimeout(state.timer)
      state.timer = null
    }
    state.release = { x: normalizedX, y: normalizedY, startX, startY, durationMs }
    if (state.holdDone) completeLiveRelease(state)
  }, [])

  const sendSwipe = React.useCallback((from, to, durationMs) => {
    setStatus('发送滑动…')
    requestPanelOp('swipe', {
      normalized: true,
      fromX: from.x,
      fromY: from.y,
      toX: to.x,
      toY: to.y,
      durationMs,
    })
      .then((body) => {
        const span = body.from === undefined ? '' : ` ${body.from.x},${body.from.y} → ${body.to.x},${body.to.y}`
        const duration = body.durationMs === undefined ? '' : ` · ${body.durationMs} ms`
        const timing = body.latencyMs === undefined ? '' : ` · 注入 ${body.latencyMs} ms`
        setStatus(`已滑动${span}${duration}${timing}`, 'info', { toast: false })
      })
      .catch((error) => {
        setStatus(`滑动失败：${error.message}`, 'error')
      })
  }, [])

  const { abortMultiSession, cancelInputModePress, cancelMouseHover, chooseInputMode, disableMouseBackend, gestureRef, liveDragRef, multiRef, onInputModeClick, onInputModeContextMenu, onInputModePointerDown, onInputModePointerEnd, onInputModePointerMove, onLostPointerCapture, onPointerCancel, onPointerDown, onPointerMove, onPointerUp, onSurfaceContextMenu, onSurfaceMouseDown, onSurfacePointerLeave, releaseMouseInput } = usePointerControl({
    control,
    setControl,
    inputMode,
    setInputMode,
    setInputModeMenuOpen,
    setInputModeMenuBox,
    setInputCapabilities,
    setLastPointerKind,
    setStatus,
    setMarker,
    setGesture,
    setMultiPoints,
    view,
    inputModeWrapRef,
    inputModePressRef,
    inputModeSuppressClickRef,
    pointerKindRef,
    mouseRef,
    mouseHoverRef,
    mouseBackendRef,
    frameReady,
    panelWidth,
    sendTap,
    beginLiveDrag,
    moveLiveDrag,
    endLiveDrag,
    sendSwipe,
  })

  // A raw multi-touch gesture belongs to one mirror session. Leaving the
  // view, switching device/stream, disabling control or closing the panel
  // must lift every pointer instead of leaking it into the next screen.
  React.useEffect(() => () => {
    const session = multiRef.current
    if (session !== null) abortMultiSession(session, { releaseVirtual: true })
    cancelMouseHover()
    releaseMouseInput()
    disableMouseBackend()
  }, [currentStreamKey])

  React.useEffect(() => {
    if (control) return
    const session = multiRef.current
    if (session !== null) abortMultiSession(session, { releaseVirtual: true })
    cancelMouseHover()
    releaseMouseInput()
    disableMouseBackend()
  }, [control])

  React.useEffect(() => {
    const release = () => {
      const session = multiRef.current
      if (session !== null) {
        abortMultiSession(session, {
          message: '窗口失去焦点，多点触控已结束',
          toast: false,
          releaseVirtual: true,
        })
      }
      cancelMouseHover()
      releaseMouseInput()
    }
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') release()
    }
    window.addEventListener('blur', release)
    window.addEventListener('pagehide', release)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      window.removeEventListener('blur', release)
      window.removeEventListener('pagehide', release)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [])

  React.useEffect(() => {
    if (!open) return undefined
    return panelChannel.subscribe(() => {
      if (panelChannel.isOpen()) return
      const session = multiRef.current
      if (session !== null) {
        abortMultiSession(session, {
          message: '面板连接断开，多点触控已结束',
          tone: 'error',
          releaseVirtual: true,
        })
      }
      cancelMouseHover()
      releaseMouseInput()
      disableMouseBackend()
    })
  }, [open])

  // Native wheel must be registered with passive: false so that handing a
  // scroll to the phone does not also scroll the Harness page. React's
  // synthetic wheel listener is passive and cannot preventDefault.
  React.useEffect(() => {
    if (!open || !control || view !== VIEW.video || !frameReady) return undefined
    const canvas = canvasRef.current
    if (canvas === null) return undefined
    const pending = { horizontal: 0, vertical: 0, x: 0.5, y: 0.5 }
    let timer = null
    let inFlight = false
    let disposed = false

    const limit = (value) => Math.min(WHEEL_MAX_UNITS, Math.max(-WHEEL_MAX_UNITS, value))
    const flush = () => {
      if (disposed || inFlight) return
      if (pending.horizontal === 0 && pending.vertical === 0) return
      const payload = {
        x: pending.x,
        y: pending.y,
        hScroll: pending.horizontal,
        vScroll: pending.vertical,
      }
      pending.horizontal = 0
      pending.vertical = 0
      inFlight = true
      requestPanelOp('scroll', payload)
        .catch((error) => {
          if (disposed) return
          // Do not replay a failed wheel: a retry would scroll twice if the
          // first request had already reached the phone.
          pending.horizontal = 0
          pending.vertical = 0
          setStatus(`滚动失败：${error instanceof Error ? error.message : String(error)}`, 'error')
        })
        .finally(() => {
          inFlight = false
          if (!disposed && (pending.horizontal !== 0 || pending.vertical !== 0)) arm()
        })
    }
    function arm() {
      if (timer !== null || inFlight || disposed) return
      timer = setTimeout(() => {
        timer = null
        flush()
      }, WHEEL_COALESCE_MS)
    }
    const onWheel = (event) => {
      // Ctrl/Cmd+wheel is browser zoom (also delivered for trackpad pinch).
      if (event.ctrlKey || event.metaKey) return
      if (gestureRef.current !== null || liveDragRef.current !== null
        || multiRef.current !== null || mouseRef.current !== null) {
        // A held pointer owns the control channel; drop the wheel instead
        // of mixing it into a live touch gesture.
        event.preventDefault()
        return
      }
      const delta = wheelScrollDelta(event)
      if (delta === null) return
      const point = elementPoint(event, canvas)
      pending.horizontal = limit(pending.horizontal + delta.h)
      pending.vertical = limit(pending.vertical + delta.v)
      pending.x = Math.min(1, Math.max(0, point.x / point.width))
      pending.y = Math.min(1, Math.max(0, point.y / point.height))
      event.preventDefault()
      arm()
    }
    canvas.addEventListener('wheel', onWheel, { passive: false })
    return () => {
      disposed = true
      if (timer !== null) clearTimeout(timer)
      canvas.removeEventListener('wheel', onWheel)
    }
  }, [open, control, view, frameReady])

  // Mouse side buttons are browser back/forward by default. While a press
  // starts over the mirror and control is on, take it over from the host
  // page and send Android's own Back/Forward keycode. The browser's
  // navigation default is attached to mouseup, and Chromium also focuses
  // on the side-button mousedown, so every event in the press is cancelled.
  // mouseup is the primary trigger; auxclick is a fallback for browsers
  // that omit it. Window capture still sees the release after the pointer
  // leaves the image.
  React.useEffect(() => {
    if (!open || !control || mode !== MODE.ready) return undefined
    /** @type {Map<number, { entry: { keycode: number, label: string }, sent: boolean }>} */
    const presses = new Map()

    const claim = (event) => {
      if (event.cancelable !== true) return false
      event.preventDefault()
      event.stopImmediatePropagation()
      return true
    }

    const dispatch = (entry) => {
      void sendAndroidKey(entry.keycode, [], 1, { statusLabel: `已发送${entry.label}键` })
    }

    const onMouseDown = (event) => {
      const entry = sideButtonAction(event.button)
      if (entry === null || event.defaultPrevented || event.cancelable !== true) return
      const viewport = viewportRef.current
      const target = event.target
      if (viewport === null || !(target instanceof Node) || !viewport.contains(target)) return
      if (!claim(event)) return
      presses.set(event.button, { entry, sent: false })
    }

    const onMouseUp = (event) => {
      const press = presses.get(event.button)
      if (press === undefined) return
      // A non-cancelable release means the browser already owns the
      // navigation. Do not duplicate its action on the phone.
      if (!claim(event)) {
        presses.delete(event.button)
        return
      }
      if (!press.sent) {
        press.sent = true
        dispatch(press.entry)
      }
    }

    const onAuxClick = (event) => {
      const press = presses.get(event.button)
      if (press === undefined) return
      const claimed = claim(event)
      presses.delete(event.button)
      if (!claimed || press.sent) return
      press.sent = true
      dispatch(press.entry)
    }

    const onBlur = () => presses.clear()
    window.addEventListener('mousedown', onMouseDown, true)
    window.addEventListener('mouseup', onMouseUp, true)
    window.addEventListener('auxclick', onAuxClick, true)
    window.addEventListener('blur', onBlur)
    return () => {
      presses.clear()
      window.removeEventListener('mousedown', onMouseDown, true)
      window.removeEventListener('mouseup', onMouseUp, true)
      window.removeEventListener('auxclick', onAuxClick, true)
      window.removeEventListener('blur', onBlur)
    }
  }, [open, control, mode, sendAndroidKey])

  const { beginPanelResize, closePanel, dragBarKeyDown, dragBarPointerDown, dragBarPointerEnd, dragBarPointerMove, finishPanelResize, onButtonPointerDown, onButtonPointerMove, onButtonPointerUp, onPanelPointerDown, onPanelPointerMove, onPanelPointerUp, onResizeKeyDown, onResizePointerMove, railClick, railPointerCancel, railPointerDown, railPointerMove, railPointerUp, railPopoverBoxFor, resetPanelSize } = usePanelControls({
    setOpen,
    setControl,
    setInputModeMenuOpen,
    setFrameReadyKey,
    detailsOpen,
    filesOpen,
    keyboardOpen,
    setSidebarExpanded,
    setAboutOpen,
    setAboutBox,
    setDragBarDragging,
    setDeviceSwitcherOpen,
    setDeviceBox,
    mode,
    setPanelArea,
    frameAspect,
    setResizePreview,
    anchor,
    setAnchor,
    setPanelPosition,
    setVersionHover,
    setVersionFocus,
    setVersionPinned,
    buttonRef,
    panelRef,
    panelHeaderRef,
    buttonDragRef,
    panelDragRef,
    panelResizeRef,
    resizeRafRef,
    railDragRef,
    railSuppressClickRef,
    dragBarDragRef,
    viewportRef,
    frameWidth,
    railReserve,
    stopRecording,
    closeKeyboardWindow,
    closeDetailsWindow,
    closeFilesWindow,
    cancelInputModePress,
    cancelMouseHover,
    disableMouseBackend,
    releaseMouseInput,
  })

  React.useEffect(() => {
    const clearDrags = () => {
      buttonDragRef.current = null
      panelDragRef.current = null
      railDragRef.current = null
      dragBarDragRef.current = null
      setDragBarDragging(false)
      finishPanelResize()
    }
    window.addEventListener('pointerup', clearDrags)
    window.addEventListener('pointercancel', clearDrags)
    window.addEventListener('blur', clearDrags)
    return () => {
      window.removeEventListener('pointerup', clearDrags)
      window.removeEventListener('pointercancel', clearDrags)
      window.removeEventListener('blur', clearDrags)
      if (resizeRafRef.current !== null) {
        cancelAnimationFrame(resizeRafRef.current)
        resizeRafRef.current = null
      }
    }
  }, [])

  React.useLayoutEffect(() => {
    if (!open) return
    const panel = panelRef.current
    if (panel === null) return
    const rect = panel.getBoundingClientRect()
    const width = rect.width || panelWidth
    const height = rect.height || panelClampHeight
    const footprintWidth = width + railReserve
    // Center the complete footprint (mirror + rail overhang) beside the
    // floating button, then keep the overhang inside the viewport.
    const position = panelRectForAnchor(anchorRef.current, footprintWidth, height)
    const next = clampPanelPosition(position.left, position.top, width, height, railReserve)
    setPanelPosition(previous => (previous === null ? next : previous))
  }, [open])

  // Derived size/aspect changes preserve the top-left corner, moving it
  // only as far as needed to keep the complete panel inside the viewport.
  React.useLayoutEffect(() => {
    if (!open || panelPosition === null || resizePreview !== null) return
    const next = clampPanelPosition(panelPosition.x, panelPosition.y, panelWidth, panelClampHeight, railReserve)
    if (next.x !== panelPosition.x || next.y !== panelPosition.y) setPanelPosition(next)
  }, [open, panelPosition, panelWidth, panelClampHeight, railReserve, resizePreview])

  // Content outside the geometry model (a loading/selection card, a theme
  // change) can still change the panel size; never re-anchor it, only pull
  // it back inside the viewport while reserving the rail overhang.
  React.useEffect(() => {
    if (!open) return undefined
    const panel = panelRef.current
    if (panel === null) return undefined
    let frame = 0
    const observer = new ResizeObserver(() => {
      if (frame !== 0) return
      frame = requestAnimationFrame(() => {
        frame = 0
        if (panelResizeRef.current !== null) return
        const rect = panel.getBoundingClientRect()
        if (rect.width === 0 || rect.height === 0) return
        setPanelPosition(prev => {
          if (prev === null) return prev
          const next = clampPanelPosition(prev.x, prev.y, rect.width, rect.height, railReserve)
          return next.x === prev.x && next.y === prev.y ? prev : next
        })
      })
    })
    observer.observe(panel)
    return () => {
      observer.disconnect()
      if (frame !== 0) cancelAnimationFrame(frame)
    }
  }, [open, railReserve])

  React.useEffect(() => {
    const onResize = () => {
      const nextAnchor = clampPosition(anchorRef.current.x, anchorRef.current.y, 52, 52)
      setAnchor(nextAnchor)
      setViewport({
        width: window.innerWidth,
        height: window.innerHeight,
        caption: windowsCaptionInset(),
      })
      // Fixed rail popovers are positioned from the old button rectangle;
      // close them so the next open recomputes against the new viewport.
      setAboutOpen(false)
      setAboutBox(null)
      setDeviceSwitcherOpen(false)
      setDeviceBox(null)
      setInputModeMenuOpen(false)
    }
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])

  return renderMirrorView({
    open,
    control,
    inputMode,
    inputModeMenuOpen,
    setInputModeMenuOpen,
    inputModeMenuBox,
    inputCapabilities,
    lastPointerKind,
    setReload,
    frame,
    setFrame,
    notices,
    setStatus,
    failed,
    setFailed,
    marker,
    setMarker,
    gesture,
    setGesture,
    multiPoints,
    setView,
    view,
    setSoundOn,
    soundOn,
    setSoundNotice,
    setSoundError,
    soundError,
    audioDecoderSupported,
    audioContextRef,
    recordingElapsedMs,
    recordingMeta,
    detailsOpen,
    filesOpen,
    clipboardOpen,
    clipboardFlyoutBox,
    clipboardFlyoutOpen,
    silentClipboardOn,
    inputOpen,
    inputValue,
    inputLoading,
    inputReady,
    inputError,
    imeState,
    keyboardOpen,
    setSidebarExpanded,
    sidebarExpanded,
    aboutOpen,
    setAboutOpen,
    aboutBox,
    setAboutBox,
    dragBarDragging,
    devices,
    deviceSwitcherOpen,
    setDeviceSwitcherOpen,
    deviceBox,
    setDeviceBox,
    mode,
    secureWindow,
    anchor,
    panelPosition,
    setVersionHover,
    setVersionFocus,
    setVersionPinned,
    versionPinned,
    hostVersion,
    hostVersionStatus,
    versionTooltipOpen,
    buttonRef,
    panelRef,
    panelHeaderRef,
    versionWrapRef,
    aboutButtonRef,
    aboutPopupRef,
    deviceButtonRef,
    devicePopupRef,
    clipboardButtonRef,
    clipboardFlyoutRef,
    buttonDragRef,
    panelDragRef,
    inputModeWrapRef,
    inputModeMenuRef,
    info,
    canvasRef,
    viewportRef,
    frameReady,
    captureDisabled,
    captureTitle,
    inputBarVisible,
    displayAspect,
    panelWidth,
    panelHeight,
    panelClampHeight,
    railReserve,
    resizeHandleVisible,
    noteFrameSize,
    refreshDevices,
    selectDevice,
    resolveDeviceGate,
    isFinalizing,
    isRecording,
    startRecording,
    stopRecording,
    closeInputBar,
    closeKeyboardWindow,
    compositionEnd,
    compositionStart,
    inputKeyDown,
    openInputBar,
    openKeyboardWindow,
    refreshIme,
    setInputText,
    submitInput,
    toggleClipboardWindow,
    toggleDetailsWindow,
    toggleFilesWindow,
    sendWake,
    captureFrame,
    chooseInputMode,
    onInputModeClick,
    onInputModeContextMenu,
    onInputModePointerDown,
    onInputModePointerEnd,
    onInputModePointerMove,
    onLostPointerCapture,
    onPointerCancel,
    onPointerDown,
    onPointerMove,
    onPointerUp,
    onSurfaceContextMenu,
    onSurfaceMouseDown,
    onSurfacePointerLeave,
    beginPanelResize,
    closePanel,
    dragBarKeyDown,
    dragBarPointerDown,
    dragBarPointerEnd,
    dragBarPointerMove,
    finishPanelResize,
    onButtonPointerDown,
    onButtonPointerMove,
    onButtonPointerUp,
    onPanelPointerDown,
    onPanelPointerMove,
    onPanelPointerUp,
    onResizeKeyDown,
    onResizePointerMove,
    railClick,
    railPointerCancel,
    railPointerDown,
    railPointerMove,
    railPointerUp,
    railPopoverBoxFor,
    clipboardShortcutButtonHandlers,
    clipboardFlyoutHandlers,
    closeClipboardFlyout,
    resetPanelSize,
  })

}

const clientPlugin = {
  inject: ['slots'],
  apply(ctx) {
    ensurePanelStyles()
    ctx.slots.inject('shell.overlay', () => ctx.slots.register({
      name: 'shell.overlay',
      id: 'android-mirror',
      order: 90,
    }, AndroidMirror))
    ctx.slots.inject('shell.overlay', () => ctx.slots.register({
      name: 'shell.overlay',
      id: 'android-keyboard',
      order: 91,
    }, AndroidKeyboard))
    ctx.slots.inject('shell.overlay', () => ctx.slots.register({
      name: 'shell.overlay',
      id: 'android-details',
      order: 92,
    }, AndroidDetails))
    ctx.slots.inject('shell.overlay', () => ctx.slots.register({
      name: 'shell.overlay',
      id: 'android-files',
      order: 93,
    }, AndroidFiles))
    ctx.slots.inject('shell.overlay', () => ctx.slots.register({
      name: 'shell.overlay',
      id: 'android-clipboard',
      order: 94,
    }, AndroidClipboard))
    ctx.slots.inject('settings.section', () => ctx.slots.register({
      name: 'settings.section',
      id: 'android-devices',
      order: 60,
      label: () => 'Android 设备',
    }, DevicePairingSettings))
    ctx.slots.inject('plugins.row.config', () => ctx.slots.register({
      name: 'plugins.row.config',
      key: 'dsh-android-control#android-control',
    }, AndroidPluginSettings))
  },
}

export default clientPlugin

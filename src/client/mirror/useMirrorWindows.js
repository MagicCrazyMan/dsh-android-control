/** Controls and shared-store synchronization for the details, files and clipboard windows. */

import { MODE, STAY_AWAKE_URL } from '../constants.js'
import { keyboardUi } from '../keyboard/AndroidKeyboard.js'
import { diagnostics } from '../platform/http.js'
import { storeCodec, storeSilentClipboard } from '../platform/storage.js'
import { React } from '../ui/runtime.js'
import { ClipboardManualController } from '../clipboard/ClipboardManualController.js'
import { clipboardApiUsable, clipboardAutoSupport } from '../clipboard/ClipboardSyncController.js'
import { clipboardUi } from '../windows/Clipboard.js'
import { detailsUi } from '../windows/Details.js'
import { filesUi } from '../windows/Files.js'
import { useCapabilities } from '../ui/Capability.js'

export function useMirrorWindows({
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
}) {
  const capabilities = useCapabilities()
  const clipboardGate = capabilities.gate(['clipboard.read', 'clipboard.write'])

  const closeDetailsWindow = React.useCallback(() => {
    detailsUi.setState({ detailsOpen: false })
    setDetailsOpen(false)
  }, [])

  const toggleDetailsWindow = React.useCallback(() => {
    if (detailsOpen) closeDetailsWindow()
    else setDetailsOpen(true)
  }, [detailsOpen, closeDetailsWindow])

  const closeFilesWindow = React.useCallback(() => {
    filesUi.setState({ filesOpen: false })
    setFilesOpen(false)
  }, [])

  const toggleFilesWindow = React.useCallback(() => {
    if (filesOpen) closeFilesWindow()
    else setFilesOpen(true)
  }, [filesOpen, closeFilesWindow])

  const closeClipboardWindow = React.useCallback(() => {
    clipboardUi.setState({ clipboardOpen: false })
    setClipboardOpen(false)
  }, [])

  const openClipboardWindow = React.useCallback(() => {
    clipboardUi.setState({ clipboardOpen: true })
    setClipboardOpen(true)
  }, [])

  const toggleClipboardWindow = React.useCallback(() => {
    if (clipboardOpen) closeClipboardWindow()
    else if (clipboardGate.available) openClipboardWindow()
  }, [clipboardOpen, closeClipboardWindow, openClipboardWindow, clipboardGate.available])

  const clipboardManualRef = React.useRef(null)
  if (clipboardManualRef.current === null) {
    clipboardManualRef.current = new ClipboardManualController({
      readPhone: () => clipboardControllerRef.current.manualReadPhone(),
      writePhone: text => clipboardControllerRef.current.manualWritePhone(text),
      writeBrowserText: text => navigator.clipboard.writeText(text),
      readBrowserText: () => navigator.clipboard.readText(),
      isApiUsable: clipboardApiUsable,
      openWindow: openClipboardWindow,
      notify: (message, tone) => setStatus(message, tone),
      onState: state => clipboardUi.setState(state),
    })
  }
  const clipboardManualSerialRef = React.useRef(activeDevice?.serial ?? null)

  React.useEffect(() => {
    const serial = activeDevice?.serial ?? null
    const serialChanged = clipboardManualSerialRef.current !== serial
    clipboardManualSerialRef.current = serial
    if (serialChanged || !clipboardOpen || mode !== MODE.ready) clipboardManualRef.current.reset()
  }, [clipboardOpen, mode, activeDevice?.serial])

  const setSilentClipboard = React.useCallback(async (on) => {
    const controller = clipboardControllerRef.current
    if (on !== true) {
      storeSilentClipboard(false)
      setSilentClipboardOn(false)
      controller.setEnabled(false)
      return
    }
    if (!clipboardGate.available) throw new Error(`剪贴板同步不可用：${clipboardGate.text}`)
    // Record the enabling click without extending it across the async
    // permission request; after enabling we only start if the browser
    // still reports a valid transient activation.
    controller.noteGesture(true)
    const support = clipboardAutoSupport()
    if (!support.supported) throw new Error(support.reason)
    setClipboardBusy(true)
    clipboardUi.setState({ busy: true })
    try {
      // Runs inside the enabling click so a permission prompt is allowed
      // once; the read value is discarded and never transferred.
      await controller.prepareEnable()
      storeSilentClipboard(true)
      setSilentClipboardOn(true)
      controller.setEnabled(true)
      controller.noteGesture()
    } finally {
      setClipboardBusy(false)
      clipboardUi.setState({ busy: false })
    }
  }, [clipboardGate.available, clipboardGate.text])

  React.useEffect(() => {
    keyboardUi.setState({
      keyboardOpen,
      inputOpen,
      inputValue,
      inputLoading,
      inputReady,
      inputError,
      imeState,
      mode,
      status,
    })
  }, [keyboardOpen, inputOpen, inputValue, inputLoading, inputReady, inputError, imeState, mode, status])

  React.useEffect(() => {
    keyboardUi.actions = {
      openInputBar,
      closeInputBar,
      setInputText,
      compositionStart,
      compositionEnd,
      inputKeyDown,
      submitInput,
      sendKey: sendAndroidKey,
      typeChar: virtualTypeChar,
      backspace: virtualBackspace,
      enter: virtualEnter,
      closeKeyboardWindow,
    }
  }, [
    openInputBar, closeInputBar, setInputText, compositionStart, compositionEnd,
    inputKeyDown, submitInput, sendAndroidKey, virtualTypeChar, virtualBackspace,
    virtualEnter, closeKeyboardWindow,
  ])

  // Capture the panel's current screen bounds so the details window can
  // open beside it on first use (before the user drags it anywhere).
  React.useEffect(() => {
    if (!detailsOpen && !filesOpen && !clipboardOpen) return
    const panel = panelRef.current
    if (panel === null) return
    const rect = panel.getBoundingClientRect()
    // Reserve the right-edge rail so child windows open beside the whole
    // borderless footprint instead of overlapping the buttons.
    const bounds = { left: rect.left, top: rect.top, right: rect.right + railReserve, bottom: rect.bottom }
    if (detailsOpen) detailsUi.setState({ panelBounds: bounds })
    if (filesOpen) filesUi.setState({ panelBounds: bounds })
    if (clipboardOpen) clipboardUi.setState({ panelBounds: bounds })
  }, [detailsOpen, filesOpen, clipboardOpen, railReserve])

  React.useEffect(() => {
    detailsUi.setState({
      detailsOpen,
      mode,
      deviceLabel,
      info,
      view,
      fps,
      bitrate,
      codec: effectiveCodec,
      debugOn,
      stayAwakeBusy,
      hevcSupported: hybridHevcSupported,
      hevcReason: hevcUnsupportedReason,
      notice: noticeDetail,
    })
  }, [detailsOpen, mode, deviceLabel, info, view, fps, bitrate, effectiveCodec, debugOn, stayAwakeBusy, hybridHevcSupported, hevcUnsupportedReason, noticeDetail])

  React.useEffect(() => {
    detailsUi.actions = {
      closeDetailsWindow,
      selectCodec: (next) => {
        if (next !== 'h264' && next !== 'h265') return
        if (next === 'h265' && hybridHevcSupported !== true) return
        setSavedCodec(next)
        storeCodec(next)
        setHevcRuntimeFallback('')
      },
      toggleDebug: () => {
        const next = !debugOn
        setDebugOn(next)
        diagnostics.enabled = next
        setInfo(previous => (previous === null ? previous : { ...previous, debug: next }))
        fetch('/android/debug', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ on: next }),
        }).catch(() => { setDebugOn(!next); diagnostics.enabled = !next })
      },
      toggleStayAwake: () => {
        if (stayAwakeBusy || stayAwakeOn === null) return
        const next = !stayAwakeOn
        setStayAwakeBusy(true)
        setStatus(next ? '正在开启充电时屏幕不休眠…' : '正在关闭充电时屏幕不休眠…')
        fetch(STAY_AWAKE_URL, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ on: next }),
        })
          .then(async (response) => {
            const body = await response.json().catch(() => ({}))
            if (!response.ok) {
              const error = new Error(
                typeof body.message === 'string' && body.message !== '' ? body.message : `HTTP ${response.status}`,
              )
              error.current = typeof body.on === 'boolean' ? body.on : null
              throw error
            }
            return body
          })
          .then((body) => {
            const on = body.on === true
            setInfo(prev => (prev === null ? prev : { ...prev, stayAwake: on }))
            setStatus(on ? '已开启充电时屏幕不休眠' : '已关闭充电时屏幕不休眠')
          })
          .catch((error) => {
            if (typeof error?.current === 'boolean') {
              setInfo(prev => (prev === null ? prev : { ...prev, stayAwake: error.current }))
            }
            setStatus(`切换失败：${error.message}`, 'error')
          })
          .finally(() => setStayAwakeBusy(false))
      },
    }
  }, [closeDetailsWindow, hybridHevcSupported, debugOn, stayAwakeOn, stayAwakeBusy])

  React.useEffect(() => {
    filesUi.setState({
      filesOpen,
      mode,
      deviceLabel,
      serial: activeDevice?.serial ?? null,
    })
  }, [filesOpen, mode, deviceLabel, activeDevice?.serial])

  React.useEffect(() => {
    filesUi.actions = { closeFilesWindow }
  }, [closeFilesWindow])

  React.useEffect(() => {
    if (!open && filesOpen) closeFilesWindow()
  }, [open, filesOpen, closeFilesWindow])

  React.useEffect(() => {
    clipboardUi.setState({
      clipboardOpen,
      mode,
      deviceLabel,
      serial: activeDevice?.serial ?? null,
      silentOn: silentClipboardOn,
      supported: clipboardSupport.supported,
      supportReason: clipboardSupport.reason,
      busy: clipboardBusy,
    })
  }, [
    clipboardOpen, mode, deviceLabel, activeDevice?.serial, silentClipboardOn,
    clipboardSupport.supported, clipboardSupport.reason, clipboardBusy,
  ])

  React.useEffect(() => {
    clipboardUi.actions = {
      closeClipboardWindow,
      openClipboardWindow,
      setSilent: setSilentClipboard,
      pullFromPhone: options => clipboardManualRef.current.pullFromPhone(options),
      retryBrowserCopy: options => clipboardManualRef.current.retryBrowserCopy(options),
      pushToPhone: options => clipboardManualRef.current.pushToPhone(options),
      sendPastedText: options => clipboardManualRef.current.sendPastedText(options),
      setPasteText: text => clipboardManualRef.current.setPasteText(text),
      clearManualNotice: () => clipboardManualRef.current.clearManualNotice(),
      setManualNotice: text => clipboardManualRef.current.setManualNotice(text),
      resetManual: () => clipboardManualRef.current.reset(),
    }
  }, [closeClipboardWindow, openClipboardWindow, setSilentClipboard])

  React.useEffect(() => {
    if (!open && clipboardOpen) closeClipboardWindow()
  }, [open, clipboardOpen, closeClipboardWindow])

  React.useEffect(() => {
    const available = open && mode === MODE.ready && clipboardGate.available
    clipboardControllerRef.current.setTarget({
      serial: activeDevice?.serial ?? null,
      available,
    })
    if (available) clipboardControllerRef.current.noteGesture()
  }, [open, mode, activeDevice?.serial, clipboardGate.available])

  React.useEffect(() => {
    const enabled = silentClipboardOn && clipboardGate.available
    clipboardControllerRef.current.setEnabled(enabled)
    if (!clipboardGate.available && silentClipboardOn) {
      // Shizuku/clipboard capability disappeared: stop silent sync and clear
      // the persisted preference so it cannot keep calling a disabled
      // feature or unexpectedly resume later.
      storeSilentClipboard(false)
      setSilentClipboardOn(false)
    }
  }, [silentClipboardOn, clipboardGate.available])

  React.useEffect(() => {
    if (!silentClipboardOn || !clipboardGate.available) return undefined
    const controller = clipboardControllerRef.current
    const onGesture = (event) => {
      if (event.isTrusted === true) controller.noteGesture(true)
    }
    const onCopy = (event) => {
      if (event.isTrusted !== true) return
      controller.noteGesture(true)
      controller.scheduleCopiedTextSync()
    }
    const onEnvironment = () => controller.handleEnvironmentChange()
    document.addEventListener('pointerdown', onGesture, true)
    document.addEventListener('keydown', onGesture, true)
    document.addEventListener('touchstart', onGesture, true)
    document.addEventListener('copy', onCopy, true)
    document.addEventListener('cut', onCopy, true)
    window.addEventListener('blur', onEnvironment)
    window.addEventListener('focus', onEnvironment)
    document.addEventListener('visibilitychange', onEnvironment)
    return () => {
      document.removeEventListener('pointerdown', onGesture, true)
      document.removeEventListener('keydown', onGesture, true)
      document.removeEventListener('touchstart', onGesture, true)
      document.removeEventListener('copy', onCopy, true)
      document.removeEventListener('cut', onCopy, true)
      window.removeEventListener('blur', onEnvironment)
      window.removeEventListener('focus', onEnvironment)
      document.removeEventListener('visibilitychange', onEnvironment)
    }
  }, [silentClipboardOn, clipboardGate.available])

  React.useEffect(() => () => {
    clipboardControllerRef.current.setEnabled(false)
  }, [])

  return {
    closeDetailsWindow,
    closeFilesWindow,
    toggleClipboardWindow,
    toggleDetailsWindow,
    toggleFilesWindow,
  }
}

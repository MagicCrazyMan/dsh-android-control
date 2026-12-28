/** Pure render view for the mirror panel, its cards, rail, popovers and resize handle. */

import { CLIENT_VERSION } from '../build-info.js'
import { INPUT_MODE_DESC, INPUT_MODE_LABEL, INPUT_MODE_ORDER, MODE, VIEW, VIEW_LABEL, WEB_AUDIO, Z_INDEX } from '../constants.js'
import { deviceGroupLabel, transportDisplayLabel } from '../platform/format.js'
import { RAIL_ORDER, clampPanelPosition, floatingPosition } from '../platform/geometry.js'
import { inputCapabilitySummary } from '../platform/inputCapabilities.js'
import { RECORDING_SUPPORTED, formatRecordingDuration, pickRecordingFormat } from '../platform/media.js'
import { InputBarView } from '../ui/InputBar.js'
import { Gated, useCapabilities } from '../ui/Capability.js'
import { BrandIcon, Button, Card, IconButton, UiIcon } from '../ui/primitives.js'
import { h } from '../ui/runtime.js'
import { CLIPBOARD_SHORTCUTS_ID, ClipboardShortcutsFlyout } from '../windows/ClipboardShortcuts.js'

export function renderMirrorView({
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
}) {
const capabilities = useCapabilities()
const videoGate = capabilities.gate('scrcpy.h264')
const audioGate = capabilities.gate('scrcpy.audio')
const captureGate = capabilities.gate('screen.capture')
const filesGate = capabilities.gate('files.list')
const clipboardGate = capabilities.gate(['clipboard.read', 'clipboard.write'])
const controlGate = capabilities.gate('scrcpy.start')
const wakeGate = capabilities.gate('input.wake')
const fieldReadGate = capabilities.gate('ui.field')
const inputWriteGate = capabilities.gate(['ui.field.setText', 'input.text'])
const inputGate = !fieldReadGate.available ? fieldReadGate : inputWriteGate
const keyboardGate = inputGate
const messageLayer = notices.length === 0
  ? null
  : h('div', {
    className: 'dsh-android-ui dsh-android-messages',
    role: 'region',
    'aria-label': '提示消息',
  }, notices.map(item => h('div', {
    key: item.id,
    className: `dsh-android-message is-${item.tone}`,
    role: item.tone === 'error' ? 'alert' : 'status',
  },
    h('span', { className: 'dsh-android-message-icon', 'aria-hidden': true },
      h(UiIcon, { name: item.tone === 'error' ? 'error' : item.tone === 'warning' ? 'warning' : 'info', size: 15 })),
    h('span', { className: 'dsh-android-message-text' }, item.message))))
const recordingIsland = isRecording
  ? h('div', {
    className: 'dsh-android-ui dsh-android-island',
    role: 'timer',
    'aria-label': '正在录制视频',
  },
    h('span', { className: 'dsh-android-island-icon', 'aria-hidden': true },
      h(UiIcon, { name: 'record', size: 13 })),
    h('span', { className: 'dsh-android-island-time', 'aria-hidden': true },
      formatRecordingDuration(recordingElapsedMs)))
  : null

if (!open) {
  return h('button', {
    type: 'button',
    ref: buttonRef,
    className: 'dsh-android-ui dsh-android-fab',
    style: { zIndex: Z_INDEX.mirror, ...floatingPosition(anchor, 52, 52), touchAction: 'none' },
    title: '查看手机画面（可拖动）',
    'aria-label': '查看手机画面',
    onPointerDown: onButtonPointerDown,
    onPointerMove: onButtonPointerMove,
    onPointerUp: onButtonPointerUp,
    onPointerCancel: () => { buttonDragRef.current = null },
  }, h(BrandIcon, { size: 52 }))
}

const renderDeviceOptions = (titleText) => h('div', {
  style: { display: 'flex', flexDirection: 'column', gap: 6 },
},
  titleText === null || titleText === ''
    ? null
    : h('div', { className: 'dsh-android-caption' }, titleText),
  devices.map(group => {
    const groupLabel = deviceGroupLabel(group)
    return h('div', {
      key: group.id,
      style: { display: 'flex', flexDirection: 'column', gap: 4 },
    },
      h('div', { className: 'dsh-android-caption' },
        `${group.model || 'Android 设备'}${groupLabel ? ` · ${groupLabel}` : ''}`),
      group.transports.map(transport => {
        const label = transportDisplayLabel(transport)
        return h(Button, {
          key: transport.serial,
          variant: 'row',
          active: transport.active,
          disabled: transport.state !== 'device',
          title: transport.state === 'device' ? `切换到 ${label}` : `设备状态：${transport.state}`,
          onClick: () => { if (transport.state === 'device') void selectDevice(transport.serial, { label }) },
        },
          h('span', { style: { minWidth: 40, opacity: 0.85 } }, transport.transport === 'usb' ? 'USB' : transport.transport === 'app' ? 'APP' : 'Wi-Fi'),
          h('span', { style: { flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, label),
          transport.state === 'device'
            ? (transport.active ? h('span', { style: { flex: 'none', opacity: 0.7 } }, '使用中') : null)
            : h('span', { style: { flex: 'none', opacity: 0.6 } }, transport.state),
        )
      }),
    )
  }),
)

const hostVersionText = hostVersionStatus === 'ready'
  ? (hostVersion === null ? '未知' : hostVersion)
  : hostVersionStatus === 'error'
    ? '无法获取'
    : '获取中…'
const versionMismatch = hostVersionStatus === 'ready'
  && hostVersion !== null
  && hostVersion !== CLIENT_VERSION
const soundBlockedReason = view !== VIEW.video
  ? '声音仅在视频流下可用'
  : !WEB_AUDIO || audioDecoderSupported === false
    ? '当前浏览器不支持音频解码'
    : audioDecoderSupported === null
      ? '正在检测浏览器音频支持…'
      : info !== null && info.audioCaptureSupported === false
        ? '手机系统不支持声音采集（需要 Android 11+）'
        : ''
const soundDisabled = !soundOn && soundBlockedReason !== ''
const toggleSound = () => {
  if (soundOn) {
    setSoundOn(false)
    setSoundNotice('')
    setSoundError('')
    return
  }
  if (soundBlockedReason !== '') return
  try {
    let context = audioContextRef.current
    if (context === null || context.state === 'closed') {
      const Ctor = window.AudioContext || window.webkitAudioContext
      context = new Ctor({ latencyHint: 'interactive' })
      audioContextRef.current = context
    }
    // Resume inside the click handler so autoplay policy allows playback.
    if (context.state === 'suspended') {
      context.resume().catch(() => {
        setSoundError('浏览器阻止了声音播放')
        setSoundNotice('声音不可用：浏览器阻止了声音播放，请点击声音按钮重试')
      })
    }
  } catch (error) {
    setSoundError(String(error?.message ?? error))
    setSoundNotice(`无法创建音频输出：${error?.message ?? error}`)
    return
  }
  setSoundError('')
  setSoundNotice('正在开启声音…')
  setSoundOn(true)
}
const recordingIdleFormat = RECORDING_SUPPORTED ? pickRecordingFormat(false) : null
const recordingBlockedReason = !RECORDING_SUPPORTED
  ? '当前浏览器不支持录制视频'
  : view !== VIEW.video
    ? '仅视频流支持录制'
    : secureWindow
      ? '当前画面受保护，无法录制'
      : !frameReady
        ? '画面尚未就绪，暂时无法录制'
        : recordingIdleFormat === null
          ? '当前浏览器没有可用的视频录制格式'
          : ''
const recordingDisabled = !isRecording && (isFinalizing || recordingBlockedReason !== '')
const recordingSoundHint = isRecording
  ? (recordingMeta?.hasAudio === true ? '含声音' : '无声')
  : soundOn && soundError === ''
    ? '已开启声音，将尽量一并录制'
    : '无声；先开启声音再录制可包含声音'
const recordTitle = isRecording
  ? `停止录制并导出${recordingMeta?.container ? ` ${recordingMeta.container}` : ''}视频（${formatRecordingDuration(recordingElapsedMs)}，${recordingMeta?.hasAudio === true ? '含声音' : '无声'}）`
  : isFinalizing
    ? '正在导出录制视频…'
    : recordingBlockedReason !== ''
      ? `无法录制：${recordingBlockedReason}`
      : `开始录制视频（${recordingIdleFormat.format.container}，${recordingSoundHint}），结束后自动下载`

const versionContent = [
  h('div', { key: 'host', style: { display: 'flex', justifyContent: 'space-between', gap: 12 } },
    h('span', { style: { color: 'var(--ac-text-tertiary)' } }, 'Host 版本'),
    h('span', { style: { fontVariantNumeric: 'tabular-nums' } }, hostVersionText)),
  h('div', { key: 'client', style: { display: 'flex', justifyContent: 'space-between', gap: 12 } },
    h('span', { style: { color: 'var(--ac-text-tertiary)' } }, 'Client 版本'),
    h('span', { style: { fontVariantNumeric: 'tabular-nums' } }, CLIENT_VERSION)),
  versionMismatch
    ? h('div', {
      key: 'mismatch',
      className: 'dsh-android-caption dsh-android-warn',
      style: {
        marginTop: 4,
        paddingTop: 4,
        borderTop: '1px solid var(--ac-border)',
        whiteSpace: 'normal',
        maxWidth: 180,
      },
    }, '版本不一致，请强制刷新页面（Ctrl+F5）')
    : null,
]

const stopMirrorEvent = (event) => { event.stopPropagation() }
const resizeHandle = resizeHandleVisible ? h('button', {
  type: 'button',
  className: 'dsh-android-resize-handle',
  title: '拖动调整面板大小（方向键微调，双击恢复默认）',
  'aria-label': '调整面板大小',
  onPointerDown: beginPanelResize,
  onPointerMove: onResizePointerMove,
  onPointerUp: finishPanelResize,
  onPointerCancel: finishPanelResize,
  onLostPointerCapture: finishPanelResize,
  onKeyDown: onResizeKeyDown,
  onDoubleClick: resetPanelSize,
},
  h('span', {
    className: 'dsh-android-resize-hit',
    'aria-hidden': 'true',
  }),
  h('span', {
    className: 'dsh-android-resize-icon',
    'aria-hidden': 'true',
  },
    h('svg', {
      width: 24,
      height: 24,
      viewBox: '0 0 24 24',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 2,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': 'true',
      focusable: 'false',
    },
      h('path', {
        d: 'M21 8 8 21',
      }),
      h('path', {
        d: 'm21 15-6 6',
      }),
    ),
  ),
) : null

if (mode === MODE.ready) {
  const railButton = (options) => {
    const button = h(IconButton, {
      key: options.key,
      name: options.name,
      size: 15,
      buttonRef: options.buttonRef,
      className: `dsh-android-railbtn${typeof options.className === 'string' && options.className !== '' ? ` ${options.className}` : ''}`,
      title: options.title,
      ariaLabel: options.ariaLabel,
      active: options.active,
      disabled: options.disabled === true,
      'aria-expanded': options.expanded,
      'aria-controls': options.controls,
      'aria-haspopup': options.haspopup,
      onPointerDown: railPointerDown,
      onPointerMove: railPointerMove,
      onPointerUp: railPointerUp,
      onPointerCancel: railPointerCancel,
      ...(options.extra ?? {}),
      onClick: railClick(options.onClick),
    })
    if (options.gate !== undefined && options.gate !== null && options.gate.available === false) {
      return h(Gated, { key: options.key, gate: options.gate }, button)
    }
    return button
  }

  const toggleAbout = () => {
    if (aboutOpen) {
      setAboutOpen(false)
      setAboutBox(null)
      return
    }
    const box = railPopoverBoxFor(aboutButtonRef.current, 220, 150)
    if (box === null) return
    setDeviceSwitcherOpen(false)
    setDeviceBox(null)
    setAboutBox(box)
    setAboutOpen(true)
  }
  const toggleDeviceMenu = () => {
    if (deviceSwitcherOpen) {
      setDeviceSwitcherOpen(false)
      setDeviceBox(null)
      return
    }
    const box = railPopoverBoxFor(deviceButtonRef.current, 220, 240)
    if (box === null) return
    setAboutOpen(false)
    setAboutBox(null)
    setDeviceBox(box)
    setDeviceSwitcherOpen(true)
    void refreshDevices()
  }
  const toggleInputBar = () => {
    if (!inputOpen && !inputGate.available) return
    if (inputOpen) {
      closeInputBar()
      return
    }
    openInputBar(false)
    void refreshIme()
  }
  const toggleKeyboardWindow = () => {
    if (!keyboardOpen && !keyboardGate.available) return
    if (keyboardOpen) closeKeyboardWindow()
    else openKeyboardWindow()
  }
  const refreshStream = () => {
    const gate = view === VIEW.video ? videoGate : captureGate
    if (!gate.available) return
    setFrame(null)
    setFailed(false)
    setReload(value => value + 1)
  }
  const switchView = () => {
    if (view === VIEW.image && !videoGate.available) return
    setStatus('')
    setFailed(false)
    setMarker(null)
    setGesture(null)
    setView(view === VIEW.video ? VIEW.image : VIEW.video)
  }

  const railItems = {
    about: railButton({
      key: 'about',
      name: 'info',
      buttonRef: aboutButtonRef,
      title: aboutOpen ? '关闭关于' : '关于（版本信息）',
      ariaLabel: '关于',
      active: aboutOpen,
      haspopup: 'dialog',
      expanded: aboutOpen,
      controls: aboutOpen ? 'android-about-popover' : undefined,
      onClick: toggleAbout,
    }),
    device: railButton({
      key: 'device',
      name: 'smartphone',
      buttonRef: deviceButtonRef,
      title: deviceSwitcherOpen ? '关闭设备列表' : '切换设备',
      ariaLabel: '切换设备',
      active: deviceSwitcherOpen,
      haspopup: 'dialog',
      expanded: deviceSwitcherOpen,
      controls: deviceSwitcherOpen ? 'android-device-popup' : undefined,
      onClick: toggleDeviceMenu,
    }),
    details: railButton({
      key: 'details',
      name: 'details',
      title: detailsOpen ? '关闭详细信息浮窗' : '打开详细信息浮窗',
      ariaLabel: '详细信息',
      active: detailsOpen,
      onClick: toggleDetailsWindow,
    }),
    refresh: railButton({
      key: 'refresh',
      name: 'refresh',
      disabled: isRecording,
      gate: view === VIEW.video ? videoGate : captureGate,
      title: isRecording ? '录制中，请先停止录制再刷新视频流' : '刷新视频流',
      ariaLabel: '刷新视频流',
      onClick: refreshStream,
    }),
    view: railButton({
      key: 'view',
      name: view === VIEW.video ? 'image' : 'video',
      disabled: isRecording,
      gate: view === VIEW.image ? videoGate : null,
      title: isRecording
        ? '录制中，请先停止录制再切换画面模式'
        : `当前${VIEW_LABEL[view]}，点击切换为${view === VIEW.video ? VIEW_LABEL.image : VIEW_LABEL.video}`,
      ariaLabel: view === VIEW.video ? '切换图片流' : '切换视频流',
      onClick: switchView,
    }),
    sound: railButton({
      key: 'sound',
      name: soundOn && soundError === '' ? 'sound' : 'mute',
      active: soundOn && soundError === '',
      disabled: soundDisabled || isRecording,
      gate: soundOn ? null : audioGate,
      title: isRecording
        ? '录制中，请先停止录制再切换声音'
        : soundOn
          ? (soundError !== '' ? `声音不可用：${soundError}（点击关闭）` : '关闭手机声音')
          : (soundBlockedReason === '' ? '开启手机声音（同步播放手机声音）' : `开启声音不可用：${soundBlockedReason}`),
      ariaLabel: soundOn ? '关闭声音' : '开启声音',
      onClick: toggleSound,
    }),
    record: railButton({
      key: 'record',
      name: isRecording ? 'stop' : 'record',
      active: isRecording,
      className: isRecording ? 'is-recording' : undefined,
      title: recordTitle,
      ariaLabel: isRecording ? '停止录制并导出视频' : '开始录制视频',
      disabled: recordingDisabled,
      gate: isRecording ? null : videoGate,
      onClick: isRecording ? () => stopRecording('manual') : startRecording,
    }),
    capture: railButton({
      key: 'capture',
      name: 'camera',
      title: captureTitle,
      ariaLabel: '截取当前画面',
      disabled: captureDisabled,
      gate: captureGate,
      onClick: () => { void captureFrame() },
    }),
    files: railButton({
      key: 'files',
      name: 'folder',
      active: filesOpen,
      title: filesOpen ? '关闭文件传输浮窗' : '文件传输',
      ariaLabel: '文件传输',
      gate: filesOpen ? null : filesGate,
      onClick: toggleFilesWindow,
    }),
    input: railButton({
      key: 'input',
      name: 'type',
      active: inputOpen,
      title: inputOpen ? '关闭输入框' : '打开输入框（输入文本到手机焦点）',
      ariaLabel: '输入框',
      gate: inputOpen ? null : inputGate,
      onClick: toggleInputBar,
    }),
    clipboard: railButton({
      key: 'clipboard',
      name: 'clipboard',
      buttonRef: clipboardButtonRef,
      active: clipboardOpen || silentClipboardOn,
      title: `${clipboardOpen ? '关闭' : '打开'}剪贴板同步浮窗（仅纯文本${silentClipboardOn ? '；静默同步已开启' : ''}）`,
      ariaLabel: '粘贴板',
      gate: clipboardGate,
      expanded: clipboardFlyoutOpen,
      controls: clipboardFlyoutOpen ? CLIPBOARD_SHORTCUTS_ID : undefined,
      extra: {
        ...clipboardShortcutButtonHandlers,
        onPointerDown: (event) => {
          railPointerDown(event)
          clipboardShortcutButtonHandlers.onPointerDown?.(event)
        },
      },
      onClick: toggleClipboardWindow,
    }),
    control: railButton({
      key: 'control',
      name: 'pointer',
      buttonRef: inputModeWrapRef,
      title: `回控：${control ? '已开启' : '已关闭'} · 输入模式：${INPUT_MODE_LABEL[inputMode]}（长按或右键切换模式）`,
      ariaLabel: '回控',
      active: control,
      gate: control ? null : controlGate,
      haspopup: 'menu',
      expanded: inputModeMenuOpen,
      extra: {
        onPointerDown: (event) => {
          railPointerDown(event)
          onInputModePointerDown(event)
        },
        onPointerMove: (event) => {
          railPointerMove(event)
          onInputModePointerMove(event)
        },
        onPointerUp: (event) => {
          railPointerUp(event)
          onInputModePointerEnd(event)
        },
        onPointerCancel: (event) => {
          railPointerCancel(event)
          onInputModePointerEnd(event)
        },
        onPointerLeave: onInputModePointerEnd,
        onContextMenu: onInputModeContextMenu,
      },
      onClick: onInputModeClick,
    }),
    keyboard: railButton({
      key: 'keyboard',
      name: 'keyboard',
      active: keyboardOpen,
      title: keyboardOpen ? '关闭虚拟键盘窗口' : '打开虚拟键盘窗口（独立浮窗）',
      ariaLabel: '虚拟键盘',
      gate: keyboardOpen ? null : keyboardGate,
      onClick: toggleKeyboardWindow,
    }),
    wake: railButton({
      key: 'wake',
      name: 'sun',
      title: '唤醒屏幕（息屏后重新点亮）',
      ariaLabel: '唤醒屏幕',
      gate: wakeGate,
      onClick: sendWake,
    }),
  }
  const railList = RAIL_ORDER.map(id => railItems[id])

  const rail = h('aside', {
    className: `dsh-android-panel-rail${sidebarExpanded ? ' is-expanded' : ''}`,
    'aria-label': '面板工具栏',
  },
    h('div', { className: 'dsh-android-rail-top' },
      railButton({
        key: 'close',
        name: 'x',
        className: 'is-close',
        title: isRecording ? '收起（将自动结束录制并导出视频）' : '收起',
        ariaLabel: '收起',
        onClick: closePanel,
      })),
    h('div', {
      id: 'dsh-android-rail-list',
      className: 'dsh-android-rail-list',
      role: 'group',
      'aria-label': '面板工具',
      onScroll: () => {
        if (clipboardFlyoutBox !== null) closeClipboardFlyout({ animate: false })
        // Fixed popovers are anchored to a button's viewport rectangle;
        // scrolling the list moves that button, so close them first.
        if (!aboutOpen && !deviceSwitcherOpen) return
        setAboutOpen(false)
        setAboutBox(null)
        setDeviceSwitcherOpen(false)
        setDeviceBox(null)
      },
    }, railList),
    h('div', { className: 'dsh-android-rail-collapse' },
      railButton({
        key: 'collapse',
        name: 'chevron-left',
        title: '收起侧栏',
        ariaLabel: '收起侧栏',
        controls: 'dsh-android-rail-list',
        onClick: () => {
          setSidebarExpanded(false)
          setInputModeMenuOpen(false)
          setAboutOpen(false)
          setAboutBox(null)
          setDeviceSwitcherOpen(false)
          setDeviceBox(null)
        },
      })),
    h('div', { className: 'dsh-android-rail-bottom' },
      railButton({
        key: 'rail-keyboard',
        name: 'keyboard',
        active: keyboardOpen,
        title: keyboardOpen ? '关闭虚拟键盘窗口' : '打开虚拟键盘窗口（独立浮窗）',
        ariaLabel: '虚拟键盘',
        gate: keyboardOpen ? null : keyboardGate,
        onClick: toggleKeyboardWindow,
      }),
      railButton({
        key: 'rail-wake',
        name: 'sun',
        title: '唤醒屏幕（息屏后重新点亮）',
        ariaLabel: '唤醒屏幕',
        gate: wakeGate,
        onClick: sendWake,
      }),
      railButton({
        key: 'rail-expand',
        name: 'chevron-right',
        title: '展开侧栏工具',
        ariaLabel: '展开侧栏',
        expanded: sidebarExpanded,
        controls: 'dsh-android-rail-list',
        onClick: () => setSidebarExpanded(true),
      })),
  )

  const dragHandle = h('div', {
    className: `dsh-android-panel-dragzone${dragBarDragging ? ' is-dragging' : ''}`,
  },
    h('button', {
      type: 'button',
      className: 'dsh-android-panel-draghandle',
      title: '按住拖动移动面板（方向键微调）',
      'aria-label': '拖动移动面板',
      onPointerDown: dragBarPointerDown,
      onPointerMove: dragBarPointerMove,
      onPointerUp: dragBarPointerEnd,
      onPointerCancel: dragBarPointerEnd,
      onLostPointerCapture: dragBarPointerEnd,
      onKeyDown: dragBarKeyDown,
      onContextMenu: (event) => event.preventDefault(),
    }),
  )

  const viewport = h('div', {
    className: 'dsh-android-viewport',
    ref: viewportRef,
    style: {
      cursor: control ? 'crosshair' : 'default',
      aspectRatio: String(displayAspect),
      minHeight: 0,
    },
    onContextMenu: onSurfaceContextMenu,
    onMouseDown: onSurfaceMouseDown,
    onPointerLeave: onSurfacePointerLeave,
  },
    view === VIEW.video
      ? h('canvas', {
        ref: canvasRef,
        onPointerDown: onPointerDown,
        onPointerMove: onPointerMove,
        onPointerUp: onPointerUp,
        onPointerCancel: onPointerCancel,
        onLostPointerCapture: onLostPointerCapture,
        style: {
          display: 'block',
          width: '100%',
          height: 'auto',
          touchAction: control ? 'none' : 'auto',
          cursor: control ? 'crosshair' : 'default',
        },
      })
      : frame === null
        ? h('span', {
          className: 'dsh-android-caption',
          style: { padding: '28px 0' },
          title: captureGate.available ? undefined : captureGate.text,
        }, failed ? '画面断开' : !captureGate.available ? `图片流不可用：${captureGate.text}` : '连接中…')
        : h('img', {
          src: frame,
          alt: '手机实时画面',
          onLoad: (event) => {
            const image = event.currentTarget
            noteFrameSize(image.naturalWidth, image.naturalHeight)
          },
          onError: () => setFailed(true),
          onPointerDown: onPointerDown,
          onPointerMove: onPointerMove,
          onPointerUp: onPointerUp,
          onPointerCancel: onPointerCancel,
          onLostPointerCapture: onLostPointerCapture,
          draggable: false,
          style: {
            display: 'block',
            width: '100%',
            height: 'auto',
            userSelect: 'none',
            touchAction: control ? 'none' : 'auto',
          },
        }),
    // No viewBox: one SVG user unit is one CSS pixel, matching pointer coords.
    gesture === null ? null : h('svg', {
      style: { position: 'absolute', inset: 0, width: '100%', height: '100%', pointerEvents: 'none' },
    },
      h('line', {
        className: 'dsh-android-gesture-line',
        x1: gesture.startX,
        y1: gesture.startY,
        x2: gesture.x,
        y2: gesture.y,
        strokeWidth: 3,
        strokeLinecap: 'round',
        strokeDasharray: '6 4',
      }),
      h('circle', { className: 'dsh-android-gesture-dot', cx: gesture.startX, cy: gesture.startY, r: 5 }),
    ),
    multiPoints.length === 0 ? null : multiPoints.map(point => h('span', {
      key: `multi-${point.id}`,
      className: 'dsh-android-marker dsh-android-touch-marker',
      style: {
        position: 'absolute',
        left: point.x,
        top: point.y,
        width: 14,
        height: 14,
        marginLeft: -7,
        marginTop: -7,
      },
    })),
    marker === null ? null : h('span', {
      className: 'dsh-android-marker',
      style: {
        position: 'absolute',
        left: marker.x,
        top: marker.y,
        width: 14,
        height: 14,
        marginLeft: -7,
        marginTop: -7,
      },
    }),
    secureWindow
      ? h('div', {
        className: 'dsh-android-secure',
      },
        h('div', { style: { fontWeight: 600, marginBottom: 2 } }, '受保护内容'),
        h('div', { style: { opacity: 0.8 } }, '当前页面设置了 FLAG_SECURE，画面被系统屏蔽；点击、滑动与按键仍然有效'))
      : null,
    view === VIEW.video && failed
      ? h('div', {
        className: 'dsh-android-stream-failed',
        role: 'alert',
      },
        h('div', { style: { fontWeight: 600, marginBottom: 2 } }, '视频流失败'),
        h('div', { style: { opacity: 0.8 } }, '点击右侧「刷新」重试，或切换到图片流'))
      : null,
    messageLayer,
    recordingIsland,
    inputBarVisible
      ? h('div', {
        className: 'dsh-android-panel-inputbar',
        onPointerDown: stopMirrorEvent,
        onMouseDown: stopMirrorEvent,
        onClick: stopMirrorEvent,
        onDoubleClick: stopMirrorEvent,
        onContextMenu: stopMirrorEvent,
        onWheel: stopMirrorEvent,
      }, h(InputBarView, {
        value: inputValue,
        loading: inputLoading,
        ready: inputReady,
        error: inputError,
        imeState,
        onChange: setInputText,
        onCompositionStart: compositionStart,
        onCompositionEnd: compositionEnd,
        onKeyDown: inputKeyDown,
        onSubmit: submitInput,
        onClose: closeInputBar,
        autoFocus: true,
        overlay: true,
      }))
      : null,
  )

  const inputModeMenu = inputModeMenuOpen
    ? h('div', {
      ref: inputModeMenuRef,
      role: 'menu',
      'aria-label': '回控输入模式',
      className: 'dsh-android-popup is-inputmode',
      style: inputModeMenuBox === null
        ? undefined
        : {
            left: inputModeMenuBox.left,
            width: inputModeMenuBox.width,
            maxHeight: inputModeMenuBox.maxHeight,
            ...(inputModeMenuBox.bottom !== undefined
              ? { bottom: inputModeMenuBox.bottom }
              : { top: inputModeMenuBox.top }),
          },
    },
      h('div', { className: 'dsh-android-caption' },
        `设备输入：${inputCapabilitySummary(inputCapabilities)}`),
      lastPointerKind === null
        ? null
        : h('div', { className: 'dsh-android-caption' },
          `最近指针：${lastPointerKind === 'mouse' ? '鼠标' : '触摸'}`),
      INPUT_MODE_ORDER.map(mode => h('button', {
        key: mode,
        type: 'button',
        role: 'menuitemradio',
        'aria-checked': inputMode === mode,
        className: `dsh-android-mode-item${inputMode === mode ? ' is-active' : ''}`,
        onClick: () => chooseInputMode(mode),
      },
        h('span', { className: 'dsh-android-mode-name' },
          `${inputMode === mode ? '✓ ' : ''}${INPUT_MODE_LABEL[mode]}`),
        h('span', { className: 'dsh-android-mode-desc' }, INPUT_MODE_DESC[mode]),
      )),
    )
    : null

  const aboutPopover = aboutOpen && aboutBox !== null
    ? h('div', {
      id: 'android-about-popover',
      ref: aboutPopupRef,
      role: 'dialog',
      'aria-label': '关于',
      className: 'dsh-android-popup dsh-android-rail-popover',
      style: {
        left: aboutBox.left,
        top: aboutBox.top,
        width: aboutBox.width,
        maxHeight: aboutBox.height,
      },
    }, versionContent)
    : null
  const devicePopover = deviceSwitcherOpen && deviceBox !== null
    ? h('div', {
      id: 'android-device-popup',
      ref: devicePopupRef,
      role: 'dialog',
      'aria-label': '切换设备',
      className: 'dsh-android-popup dsh-android-rail-popover',
      style: {
        left: deviceBox.left,
        top: deviceBox.top,
        width: deviceBox.width,
        maxHeight: deviceBox.height,
      },
    }, renderDeviceOptions('切换设备'))
    : null

  const clipboardShortcuts = clipboardFlyoutBox === null
    ? null
    : h(ClipboardShortcutsFlyout, {
      box: clipboardFlyoutBox,
      closing: !clipboardFlyoutOpen,
      rootRef: clipboardFlyoutRef,
      ...clipboardFlyoutHandlers,
    })

  const panelPositionStyle = panelPosition === null
    ? {}
    : (() => {
        const next = clampPanelPosition(panelPosition.x, panelPosition.y, panelWidth, panelClampHeight, railReserve)
        return { left: next.x, top: next.y, right: 'auto', bottom: 'auto' }
      })()

  return h('div', {
    ref: panelRef,
    className: 'dsh-android-ui dsh-android-panel',
    style: {
      zIndex: Z_INDEX.mirror,
      width: panelWidth,
      height: panelHeight,
      ...panelPositionStyle,
    },
  }, rail, viewport, resizeHandle, dragHandle, inputModeMenu, aboutPopover, devicePopover, clipboardShortcuts)
}

return h(Card, {
  ref: panelRef,
  style: { zIndex: Z_INDEX.mirror, width: panelWidth, ...floatingPosition(panelPosition, panelWidth, panelClampHeight) },
  onPointerDown: onPanelPointerDown,
  onPointerMove: onPanelPointerMove,
  onPointerUp: onPanelPointerUp,
  onPointerCancel: () => { panelDragRef.current = null },
  onLostPointerCapture: () => { panelDragRef.current = null },
},
  h('div', { style: { position: 'relative' } },
    h('div', {
      ref: panelHeaderRef,
      style: {
        display: 'flex',
        alignItems: 'center',
        gap: 4,
        cursor: 'move',
        touchAction: 'none',
        userSelect: 'none',
      },
    },
      h(BrandIcon, { size: 18 }),
      h('div', { style: { flex: 1 } }),
      h('div', { style: { display: 'inline-flex', flex: '0 0 auto' } },
        h(IconButton, {
          name: 'smartphone',
          title: deviceSwitcherOpen ? '关闭设备列表' : '切换设备',
          ariaLabel: '切换设备',
          active: deviceSwitcherOpen,
          'aria-expanded': deviceSwitcherOpen,
          'aria-haspopup': 'dialog',
          'aria-controls': deviceSwitcherOpen ? 'android-device-popup' : undefined,
          buttonRef: deviceButtonRef,
          onClick: () => {
            setDeviceSwitcherOpen(open => !open)
            void refreshDevices()
          },
        }),
      ),
      h('div', {
        ref: versionWrapRef,
        style: { position: 'relative', display: 'inline-flex', flex: '0 0 auto' },
        onMouseEnter: () => setVersionHover(true),
        onMouseLeave: () => setVersionHover(false),
      },
        h(IconButton, {
          name: 'info',
          title: '版本信息',
          ariaLabel: '版本信息',
          'aria-expanded': versionTooltipOpen,
          'aria-describedby': versionTooltipOpen ? 'android-version-tooltip' : undefined,
          active: versionTooltipOpen,
          style: { width: 20 },
          onClick: () => {
            if (versionPinned) {
              setVersionPinned(false)
              setVersionFocus(false)
            } else {
              setVersionPinned(true)
            }
          },
          onFocus: (event) => {
            if (event.currentTarget.matches?.(':focus-visible') === true) setVersionFocus(true)
          },
          onBlur: () => setVersionFocus(false),
        }),
        versionTooltipOpen
          ? h('div', {
            id: 'android-version-tooltip',
            role: 'tooltip',
            className: 'dsh-android-tooltip',
          }, versionContent)
          : null,
      ),
      h(IconButton, {
        name: 'x',
        size: 14,
        title: isRecording ? '收起（将自动结束录制并导出视频）' : '收起',
        onClick: closePanel,
      }),
    ),
    deviceSwitcherOpen
      ? h('div', {
        id: 'android-device-popup',
        ref: devicePopupRef,
        role: 'dialog',
        'aria-label': '切换设备',
        className: 'dsh-android-popup',
        style: { width: Math.min(220, Math.max(120, panelWidth - 24)) },
      }, renderDeviceOptions('切换设备'))
      : null,
  ),
  mode === MODE.loading
    ? h('div', { style: { marginTop: 8, minHeight: 120, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 10 } },
      h('svg', { className: 'dsh-android-spinner', width: 26, height: 26, viewBox: '0 0 24 24', role: 'img', 'aria-label': '加载中' },
        h('circle', {
          cx: 12,
          cy: 12,
          r: 9,
          fill: 'none',
          strokeWidth: 3,
          strokeLinecap: 'round',
          strokeDasharray: '42 16',
        })),
      h('span', { className: 'dsh-android-caption' }, '正在获取设备…'))
    : mode === MODE.select
      ? h('div', { style: { marginTop: 8, display: 'flex', flexDirection: 'column', gap: 6 } },
        renderDeviceOptions(devices.length === 0 ? '没有已连接的设备' : '选择要控制的设备'),
        h(Button, {
          label: '刷新设备列表',
          style: { alignSelf: 'flex-start', marginTop: 2 },
          onClick: () => { void resolveDeviceGate() },
        }),
      )
      : null,
)
}

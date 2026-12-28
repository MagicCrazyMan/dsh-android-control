/** Device details, capabilities and stream diagnostics window. */

import { MODE, VIEW, VIEW_LABEL, Z_INDEX } from '../constants.js'
import { clampPosition, detailsDefaultPosition, floatingPosition, readPosition, storePosition } from '../platform/geometry.js'
import { Button, Card, IconButton } from '../ui/primitives.js'
import { React, h } from '../ui/runtime.js'
import { Gated, useCapabilities } from '../ui/Capability.js'

export const DETAILS_POS_KEY = 'dsh-android-control-details-pos'

export const DETAILS_WIDTH = 288

/** Cross-window state bridge: panel data and actions for the details window. */
export const detailsUi = {
  state: {
    detailsOpen: false,
    mode: MODE.loading,
    deviceLabel: '未连接',
    info: null,
    view: VIEW.video,
    fps: 0,
    bitrate: 0,
    codec: null,
    debugOn: false,
    stayAwakeBusy: false,
    hevcSupported: null,
    hevcReason: '',
    notice: '',
    panelBounds: null,
  },
  actions: {},
  listeners: new Set(),
  setState(patch) {
    let changed = false
    for (const key of Object.keys(patch)) {
      if (detailsUi.state[key] !== patch[key]) {
        detailsUi.state[key] = patch[key]
        changed = true
      }
    }
    if (changed) {
      for (const listener of detailsUi.listeners) listener()
    }
  },
  subscribe(listener) {
    detailsUi.listeners.add(listener)
    return () => { detailsUi.listeners.delete(listener) }
  },
}

export function useDetailsUi() {
  const [, forceRender] = React.useState(0)
  React.useEffect(() => detailsUi.subscribe(() => forceRender(value => value + 1)), [])
  return detailsUi
}

export function AndroidDetails() {
  const ui = useDetailsUi()
  const capabilities = useCapabilities()
  const state = ui.state
  const actions = ui.actions ?? {}
  const [position, setPosition] = React.useState(() => readPosition(DETAILS_POS_KEY))
  const [, setViewportTick] = React.useState(0)
  const windowRef = React.useRef(null)
  const dragRef = React.useRef(null)

  React.useEffect(() => {
    const onResize = () => setViewportTick(value => value + 1)
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])

  if (!state.detailsOpen || state.mode !== MODE.ready) return null

  const width = Math.min(DETAILS_WIDTH, Math.max(200, window.innerWidth - 16))
  const effectivePosition = position ?? detailsDefaultPosition(width, 320, state.panelBounds)

  const onHeaderPointerDown = (event) => {
    if (event.button !== undefined && event.button !== 0) return
    const target = event.target
    if (target instanceof Element && target.closest('button') !== null) return
    const rect = windowRef.current?.getBoundingClientRect()
    if (!rect) return
    dragRef.current = {
      pointerId: event.pointerId,
      offsetX: event.clientX - rect.left,
      offsetY: event.clientY - rect.top,
      moved: false,
    }
    try { event.currentTarget.setPointerCapture(event.pointerId) } catch { /* ignore */ }
    event.preventDefault()
  }
  const onHeaderPointerMove = (event) => {
    const drag = dragRef.current
    if (drag === null || drag.pointerId !== event.pointerId) return
    const height = windowRef.current?.offsetHeight ?? 320
    const next = clampPosition(event.clientX - drag.offsetX, event.clientY - drag.offsetY, width, height)
    drag.moved = true
    setPosition(next)
  }
  const onHeaderPointerUp = (event) => {
    const drag = dragRef.current
    if (drag === null || drag.pointerId !== event.pointerId) return
    dragRef.current = null
    if (drag.moved) {
      const height = windowRef.current?.offsetHeight ?? 320
      const rect = windowRef.current?.getBoundingClientRect()
      if (rect) storePosition(DETAILS_POS_KEY, clampPosition(rect.left, rect.top, width, height))
    }
  }

  const videoGate = capabilities.gate('scrcpy.h264')
  const h265Gate = capabilities.gate('scrcpy.h265')
  const stayAwakeGate = capabilities.gate('input.stayAwake')
  const info = state.info
  const stayAwakeOn = info !== null && typeof info.stayAwake === 'boolean' ? info.stayAwake : null
  const codecKnown = state.codec === 'h264' || state.codec === 'h265'
  const codecLabel = state.codec === 'h265' ? 'H.265' : state.codec === 'h264' ? 'H.264' : '检测中…'
  const hevcSupported = state.hevcSupported === true && h265Gate.available
  const hevcChecking = state.hevcSupported === null
  const codecTitle = hevcSupported
    ? '视频编码（H.264 / H.265）'
    : hevcChecking
      ? '正在检测 H.265 支持…'
      : `H.265 当前不可用：${h265Gate.available ? (state.hevcReason || '不支持') : h265Gate.text}`
  const detailsRows = [
    ['设备', state.deviceLabel],
    ['手机型号', info ? `${info.model}（Android ${info.android}）` : '—'],
    ['手机名称', info && info.name ? info.name : '—'],
    ['分辨率', info ? `${info.deviceWidth}×${info.deviceHeight}` : '—'],
    ['浏览模式', VIEW_LABEL[state.view]],
    [
      '帧率',
      state.view === VIEW.video
        ? `${state.fps} fps${state.bitrate > 0 ? ` · ${state.bitrate.toFixed(1)} Mbps` : ''}`
        : '—',
    ],
    ['编码', state.view === VIEW.video ? codecLabel : 'JPEG'],
    ['充电不休眠', info && typeof info.stayAwake === 'boolean' ? (info.stayAwake ? '开' : '关') : '—'],
    ['调试日志', state.debugOn ? '开' : '关'],
    ['提示信息', state.notice !== '' ? state.notice : '—'],
  ]

  return h(Card, {
    ref: windowRef,
    role: 'dialog',
    'aria-label': '详细信息',
    style: {
      zIndex: Z_INDEX.details,
      width,
      ...floatingPosition(effectivePosition, width, 320),
    },
  },
    h('div', {
      style: {
        display: 'flex',
        alignItems: 'center',
        gap: 6,
        marginBottom: 4,
        cursor: 'move',
        touchAction: 'none',
        userSelect: 'none',
      },
      onPointerDown: onHeaderPointerDown,
      onPointerMove: onHeaderPointerMove,
      onPointerUp: onHeaderPointerUp,
      onPointerCancel: () => { dragRef.current = null },
      onLostPointerCapture: () => { dragRef.current = null },
    },
      h('span', { style: { fontWeight: 600, flex: 1 } }, '详细信息'),
      h(IconButton, {
        name: 'x',
        title: '关闭详细信息浮窗',
        ariaLabel: '关闭详细信息浮窗',
        onClick: () => { if (typeof actions.closeDetailsWindow === 'function') actions.closeDetailsWindow() },
      }),
    ),
    ...detailsRows.map(([label, value]) => h('div', {
      key: label,
      className: 'dsh-android-detail-row',
    },
      h('span', { className: 'dsh-android-detail-label' }, label),
      label === '调试日志'
        ? h(Button, {
          variant: 'link',
          active: state.debugOn,
          label: value,
          title: '调试日志（stream.log 与客户端阶段上报）',
          onClick: () => { if (typeof actions.toggleDebug === 'function') actions.toggleDebug() },
        })
        : label === '充电不休眠'
        ? h(Gated, { gate: stayAwakeGate }, h(Button, {
          variant: 'link',
          active: stayAwakeOn === true,
          label: state.stayAwakeBusy ? '切换中…' : value,
          title: stayAwakeGate.available
            ? '开发者选项：充电时屏幕不休眠（点击手动切换；连接时从手机同步状态）'
            : stayAwakeGate.text,
          disabled: state.stayAwakeBusy || stayAwakeOn === null || !stayAwakeGate.available,
          onClick: () => {
            if (state.stayAwakeBusy || stayAwakeOn === null || !stayAwakeGate.available) return
            if (typeof actions.toggleStayAwake === 'function') actions.toggleStayAwake()
          },
        }))
        : label === '编码' && state.view === VIEW.video
        ? h(Gated, { gate: videoGate }, h('select', {
          className: 'dsh-android-input dsh-android-codec-select',
          value: codecKnown ? state.codec : '',
          'aria-label': '视频编码',
          title: videoGate.available ? codecTitle : videoGate.text,
          disabled: !codecKnown || !videoGate.available,
          onChange: (event) => {
            const next = event.target.value
            if (next !== 'h264' && next !== 'h265') return
            if (next === 'h265' && state.hevcSupported !== true) return
            if (typeof actions.selectCodec === 'function') actions.selectCodec(next)
          },
        },
          codecKnown ? null : h('option', { value: '', disabled: true }, '检测中…'),
          h('option', { value: 'h264' }, 'H.264'),
          h('option', { value: 'h265', disabled: !hevcSupported },
            hevcSupported ? 'H.265'
              : h265Gate.available
                ? (hevcChecking ? 'H.265（检测中…）' : 'H.265（不支持）')
                : 'H.265（需要 Shizuku 或设备支持）'),
        ))
        : h('span', { style: { flex: 1, wordBreak: 'break-all' } }, value),
    )),
  )
}

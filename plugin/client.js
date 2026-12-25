/**
 * Browser half of dsh-android-control: a floating live mirror of the phone.
 *
 * It renders into the frame-wide `shell.overlay` slot: a small button while
 * collapsed, and a panel with the MJPEG stream from `/android/live.mjpg` when
 * expanded. The stream is read with `fetch` + AbortController so collapsing the
 * panel really closes the HTTP request (unmounting an `<img>` is not reliable
 * for an infinite multipart response). The optional "回控" switch turns
 * clicks, drags, mouse side buttons and wheel scrolling on the mirror into
 * phone input; native wheel scrolling uses the scrcpy control channel while a
 * video stream is open.
 * @module dsh-android-control/client
 */

window.__ModuleLoader__.load({
  id: 'dsh-android-control',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    /** Default mirror width in CSS pixels for a browser without a stored area. */
    const PANEL_WIDTH = 288
    /** Smallest usable mirror width. */
    const PANEL_MIN_WIDTH = 144
    /**
     * Borderless right-edge rail: a circular button centered on the mirror's
     * right edge is half hidden behind the viewport; hover/focus (or the
     * expanded list) slides it fully out, leaving this much overhang. The
     * mirror width and stored area never include the rail.
     */
    const SIDEBAR_BUTTON_SIZE = 32
    // Collapsed buttons sit mostly outside the screen: only 40% of the circle
    // is covered by the viewport (button base shifted right by 10% of its
    // width). Hover/focus reveals it exactly at the screen edge; any point
    // that hovered the visible part stays inside the revealed button.
    const SIDEBAR_HIDDEN_RATIO = 0.4
    const SIDEBAR_BASE_OFFSET = Number((SIDEBAR_BUTTON_SIZE * (0.5 - SIDEBAR_HIDDEN_RATIO)).toFixed(1))
    const SIDEBAR_HOVER_SLIDE = SIDEBAR_BUTTON_SIZE / 2
    // The expanded rail keeps a small padding between its buttons and the
    // mirror, and the whole column is anchored toward the collapse button.
    const SIDEBAR_PADDING = 6
    const SIDEBAR_SLIDE = SIDEBAR_HOVER_SLIDE + SIDEBAR_PADDING
    const SIDEBAR_REACH = SIDEBAR_BUTTON_SIZE + SIDEBAR_PADDING
    const SIDEBAR_GAP = 6
    const SIDEBAR_WIDTH = SIDEBAR_BUTTON_SIZE / 2 + SIDEBAR_REACH + 2
    const SIDEBAR_BOTTOM_RESERVE = 28
    const RAIL_POPOVER_GAP = 6
    /** Expanded-sidebar actions, top to bottom (matches the design spec). */
    const RAIL_ORDER = Object.freeze([
      'about',
      'device',
      'details',
      'refresh',
      'view',
      'sound',
      'record',
      'capture',
      'files',
      'input',
      'clipboard',
      'control',
      'keyboard',
      'wake',
    ])
    const PANEL_SIZE_KEY = 'dsh-android-control-panel-size'
    const PANEL_SIZE_VERSION = 1
    const MAX_PANEL_AREA = 100_000_000
    /** Typical portrait phone, only used before the first device info arrives. */
    const DEFAULT_FRAME_ASPECT = 1080 / 2400
    /**
     * Stacking order of the plugin's own overlays. The host mounts
     * `shell.overlay` inside its own z-index 20 layer, so these values order
     * the floating button, keyboard, details and HUD windows among themselves;
     * 66-72 keeps them clear of the host chrome scale (60/65/70/71) if the
     * slot is ever portalled to the document body.
     */
    const Z_INDEX = Object.freeze({ mirror: 66, keyboard: 67, details: 68, files: 69, clipboard: 70, hud: 72 })
    /** Must stay equal to plugin/package.json's version (checked by tools/validate.mjs). */
    const CLIENT_VERSION = '0.23.0'
    /** Legacy width multiplier, migrated once to a resolution-independent area. */
    const LEGACY_ZOOM_KEY = 'dsh-android-control-zoom'
    /** Last device picked in the panel (adb serial / Wi-Fi endpoint). */
    const DEVICE_KEY = 'dsh-android-control-device'
    const LEGACY_ZOOM_MIN = 0.5
    const LEGACY_ZOOM_MAX = 2
    const CLIPBOARD_POS_KEY = 'dsh-android-control-clipboard-pos'
    const CLIPBOARD_SILENT_KEY = 'dsh-android-control-silent-clipboard'
    const CLIPBOARD_WIDTH = 312
    /** A gesture window is also bounded by our own idle timer, so a paused user always re-baselines. */
    const GESTURE_WINDOW_MS = 5000
    /** Only poll while a gesture window is alive. */
    const CLIPBOARD_POLL_MS = 1000
    /** Give a fresh copy priority over an already scheduled phone poll. */
    const CLIPBOARD_COPY_DEFER_MS = 100

    function normalizeFrameAspect(aspect) {
      return Number.isFinite(aspect) && aspect > 0 ? aspect : DEFAULT_FRAME_ASPECT
    }

    /**
     * Read the user's visual size intent. The mirror area is measured in CSS
     * pixels and deliberately does not include the device's pixel resolution,
     * DPR or the panel's fixed chrome.
     */
    function readStoredPanelArea() {
      try {
        const raw = window.localStorage.getItem(PANEL_SIZE_KEY)
        if (raw === null || raw === '') return null
        const data = JSON.parse(raw)
        if (data === null || typeof data !== 'object' || data.version !== PANEL_SIZE_VERSION) return null
        const area = Number(data.area)
        if (!Number.isFinite(area) || area <= 0 || area > MAX_PANEL_AREA) return null
        return area
      } catch {
        return null
      }
    }

    /** Persist the area; returns false when storage is unavailable. */
    function storePanelArea(area) {
      if (!Number.isFinite(area) || area <= 0) return false
      try {
        window.localStorage.setItem(PANEL_SIZE_KEY, JSON.stringify({
          version: PANEL_SIZE_VERSION,
          area: Math.min(MAX_PANEL_AREA, Math.max(1, Math.round(area))),
        }))
        return true
      } catch {
        return false
      }
    }

    /**
     * Read the pre-area width zoom for a one-time migration. The size becomes
     * an area at the first real frame aspect, after which this key is deleted.
     */
    function readLegacyZoom() {
      try {
        const raw = window.localStorage.getItem(LEGACY_ZOOM_KEY)
        if (raw === null || raw === '') return null
        const value = Number(raw)
        if (!Number.isFinite(value) || value === 0) return null
        const clamped = Math.min(LEGACY_ZOOM_MAX, Math.max(LEGACY_ZOOM_MIN, value))
        return Math.round(clamped * 10) / 10
      } catch {
        return null
      }
    }

    function clearLegacyZoom() {
      try { window.localStorage.removeItem(LEGACY_ZOOM_KEY) } catch { /* private mode */ }
    }

    /** Mirror-box area for a requested CSS width. */
    function mirrorAreaForWidth(width, aspect) {
      const safeWidth = Number.isFinite(width) ? Math.max(0, width) : 0
      return safeWidth * safeWidth / normalizeFrameAspect(aspect)
    }

    /**
     * Derive the mirror box from a stored area. It is first fitted uniformly
     * into the available box, then only raised to the minimum usable width if
     * that still fits. The stored intent itself is never modified here.
     */
    function fitMirrorSize(area, aspect, maxWidth, maxHeight, minWidth = 0) {
      const ratio = normalizeFrameAspect(aspect)
      const safeArea = Number.isFinite(area) && area > 0 ? area : 1
      const idealWidth = Math.sqrt(safeArea * ratio)
      const widthLimit = Number.isFinite(maxWidth) ? Math.max(0, maxWidth) : 0
      const heightLimit = Number.isFinite(maxHeight) ? Math.max(0, maxHeight) : 0
      const limit = Math.min(widthLimit, heightLimit * ratio)
      const minimum = Math.min(Math.max(0, Number.isFinite(minWidth) ? minWidth : 0), limit)
      const width = Math.max(minimum, Math.min(idealWidth, limit))
      return {
        width,
        height: width / ratio,
        area: width * width / ratio,
        limited: idealWidth > limit + 1e-9,
        minApplied: idealWidth < minimum - 1e-9,
      }
    }

    /** Clamp a requested mirror width to the space left at a fixed top-left. */
    function clampMirrorWidth(width, aspect, maxWidth, maxHeight, minWidth = 0) {
      const ratio = normalizeFrameAspect(aspect)
      const widthLimit = Number.isFinite(maxWidth) ? Math.max(0, maxWidth) : 0
      const heightLimit = Number.isFinite(maxHeight) ? Math.max(0, maxHeight) : 0
      const limit = Math.min(widthLimit, heightLimit * ratio)
      const minimum = Math.min(Math.max(0, Number.isFinite(minWidth) ? minWidth : 0), limit)
      return Math.max(minimum, Math.min(Number.isFinite(width) ? width : 0, limit))
    }

    /**
     * Project a free 2-D pointer delta onto the locked-aspect diagonal. This
     * makes rightward and downward drags both grow the corner instead of
     * silently ignoring movement on one axis.
     */
    function mirrorWidthFromDrag(startWidth, startHeight, dx, dy, aspect) {
      const ratio = normalizeFrameAspect(aspect)
      const safeWidth = Number.isFinite(startWidth) && startWidth > 0 ? startWidth : 1
      const safeHeight = Number.isFinite(startHeight) && startHeight > 0 ? startHeight : safeWidth / ratio
      const targetWidth = safeWidth + (Number.isFinite(dx) ? dx : 0)
      const targetHeight = safeHeight + (Number.isFinite(dy) ? dy : 0)
      return (ratio * ratio * targetWidth + ratio * targetHeight) / (ratio * ratio + 1)
    }

    function readStoredDevice() {
      try {
        const value = window.localStorage.getItem(DEVICE_KEY)
        return value === null || value === '' ? null : value
      } catch {
        return null
      }
    }

    function storeDevice(serial) {
      try { window.localStorage.setItem(DEVICE_KEY, String(serial)) } catch { /* private mode */ }
    }

    function readStoredSilentClipboard() {
      try {
        return window.localStorage.getItem(CLIPBOARD_SILENT_KEY) === '1'
      } catch {
        return false
      }
    }

    function storeSilentClipboard(on) {
      try { window.localStorage.setItem(CLIPBOARD_SILENT_KEY, on ? '1' : '0') } catch { /* private mode */ }
    }
    const MIRROR_SRC = '/android/live.mjpg'
    const TAP_URL = '/android/tap'
    const SWIPE_URL = '/android/swipe'
    const SCROLL_URL = '/android/scroll'
    const WAKE_URL = '/android/wake'
    const STAY_AWAKE_URL = '/android/stay-awake'
    const HOLD_URL = '/android/hold'
    const MOVE_URL = '/android/move'
    const RELEASE_URL = '/android/release'
    const DRAG_URL = '/android/drag'
    const PANEL_WS_PATH = '/android/panel.ws'
    /**
     * Absolute WebSocket URL for one of this plugin's Host routes. A browser
     * page uses its own origin; the Desktop shell serves the page from
     * `dsh-app://app/` and publishes the owned Host's loopback HTTP origin as
     * `globalThis.__DSH_TRANSPORT__.streamBaseUrl` (Electron only rewrites
     * Origin and attaches credentials for that Host's `ws://127.0.0.1` URLs).
     * @param {string} path route beginning with `/`
     * @returns {string}
     */
    function websocketUrl(path) {
      const transport = globalThis.__DSH_TRANSPORT__
      const raw = typeof transport?.streamBaseUrl === 'string' && transport.streamBaseUrl !== ''
        ? transport.streamBaseUrl
        : window.location.origin
      let base
      try {
        base = new URL(raw)
      } catch {
        base = new URL(window.location.origin)
      }
      const scheme = base.protocol === 'https:' ? 'wss:' : 'ws:'
      return `${scheme}//${base.host}${path}`
    }
    const WS_RECONNECT_BASE_MS = 300
    const WS_RECONNECT_MAX_MS = 5000
    const WS_REQUEST_TIMEOUT_MS = 60_000
    /** Hold this long without moving to trigger a long press. */
    const LONG_PRESS_TRIGGER_MS = 550
    /** How long the finger stays down for the injected long press. */
    const LONG_PRESS_HOLD_MS = 650
    /** Minimum interval between live-drag move frames. */
    const LIVE_MOVE_INTERVAL_MS = 28
    /** Coalesce raw multi-touch moves to one batch per frame-ish interval. */
    const MULTI_MOVE_INTERVAL_MS = 16
    /** Simultaneous touch pointers accepted by scrcpy-server. */
    const MAX_TOUCH_POINTERS = 10
    /** Coalesce high-rate wheel events into roughly one batch per frame. */
    const WHEEL_COALESCE_MS = 16
    /** Browser wheel units: one standard notch maps to one Android scroll unit. */
    const WHEEL_PIXELS_PER_UNIT = 100
    const WHEEL_LINES_PER_UNIT = 3
    const WHEEL_PAGE_UNITS = 8
    /** The scrcpy SCROLL message carries signed fixed-point values up to ±16. */
    const WHEEL_MAX_UNITS = 16
    /**
     * Mouse buttons 3/4 are the browser back/forward side buttons. Map them to
     * Android's Back and Browser Forward keycodes (`MouseEvent.button` uses
     * 3/4; the `buttons` bitmask uses 8/16).
     */
    const SIDE_BUTTON_ACTIONS = Object.freeze({
      3: Object.freeze({ keycode: 4, label: '返回' }),
      4: Object.freeze({ keycode: 125, label: '前进' }),
    })
    const H264_URL = '/android/live.h264'
    /** Panel view modes: `video` = WebCodecs H.264/H.265, `image` = MJPEG stills. */
    const VIEW = Object.freeze({ video: 'video', image: 'image' })
    const VIEW_LABEL = Object.freeze({ video: '视频流', image: '图片流' })
    /** Panel input modes; stored as the user's manual preference. */
    const INPUT_MODE = Object.freeze({ touch: 'touch', mouse: 'mouse' })
    const INPUT_MODE_KEY = 'dsh-android-control-input-mode'
    const INPUT_MODE_ORDER = Object.freeze([INPUT_MODE.touch, INPUT_MODE.mouse])
    const INPUT_MODE_LABEL = Object.freeze({
      touch: '触摸',
      mouse: '鼠标（实验性）',
    })
    const INPUT_MODE_DESC = Object.freeze({
      touch: '触屏手势：点击、拖动、长按、多指',
      mouse: '系统光标、左右中键与滚轮（需要视频流）',
    })
    /** Long press on the control button opens the mode menu. */
    const INPUT_MODE_LONG_PRESS_MS = 500
    /** Coalesce high-rate mouse motion to about one frame. */
    const MOUSE_MOVE_INTERVAL_MS = 16
    const MOUSE_HOVER_INTERVAL_MS = 20
    /** MouseEvent.button → Android mouse button name. */
    const MOUSE_BUTTON_NAMES = Object.freeze({ 0: 'left', 1: 'middle', 2: 'right' })
    const DISCONNECT_NOTICE = '画面断开，重连中…'
    /** Default lifetime of a top-right message toast. */
    const NOTICE_DURATION_MS = 3000
    /** Drop identical Error/Warning toasts repeated by automatic retries. */
    const NOTICE_REPEAT_WINDOW_MS = 5000
    const MAX_ACTIVE_NOTICES = 5

    /**
     * Shorten a status message for a toast: the full text stays available in
     * the details window. Timings, explanatory parentheticals and coordinate
     * tails are dropped; failures keep only their short prefix.
     */
    function compactNotice(text) {
      let value = String(text ?? '').trim()
      if (value === '') return ''
      value = value
        .replace(/\s*·\s*注入\s*\d+(?:\.\d+)?\s*ms\b/g, '')
        .replace(/\s*·\s*\d+(?:\.\d+)?\s*ms\b/g, '')
        .replace(/（[^（）]*）/g, '')
        .replace(/\([^()]*\)/g, '')
      const colon = value.indexOf('：')
      if (colon > 0) value = value.slice(0, colon)
      value = value.replace(/^(已点击|已滑动|已拖放)\s+\S.*$/, '$1')
      return value.replace(/\s+/g, ' ').replace(/[\s，,;；:：]+$/g, '').trim()
    }

    function readStoredInputMode() {
      try {
        const value = window.localStorage.getItem(INPUT_MODE_KEY)
        return value === INPUT_MODE.mouse ? INPUT_MODE.mouse : INPUT_MODE.touch
      } catch {
        return INPUT_MODE.touch
      }
    }

    function storeInputMode(mode) {
      try { window.localStorage.setItem(INPUT_MODE_KEY, String(mode)) } catch { /* private mode */ }
    }

    function mediaMatches(query) {
      try {
        return typeof window.matchMedia === 'function' && window.matchMedia(query).matches === true
      } catch {
        return false
      }
    }

    /**
     * Hardware input capabilities for the mode-menu hint. Hybrid devices report
     * touch and mouse together; pointer events follow the selected input mode.
     */
    function detectInputCapabilities() {
      const rawTouchPoints = typeof navigator === 'object' && navigator !== null ? Number(navigator.maxTouchPoints) : 0
      const maxTouchPoints = Number.isFinite(rawTouchPoints) && rawTouchPoints > 0 ? rawTouchPoints : 0
      const anyFine = mediaMatches('(any-pointer: fine)')
      const anyCoarse = mediaMatches('(any-pointer: coarse)')
      const primaryFine = mediaMatches('(pointer: fine)')
      const primaryCoarse = mediaMatches('(pointer: coarse)')
      const hover = mediaMatches('(any-hover: hover)')
      const touch = maxTouchPoints > 0 || anyCoarse
      const mouse = anyFine || primaryFine || !touch
      const primary = primaryFine ? 'mouse' : primaryCoarse ? 'touch' : 'unknown'
      return { touch, mouse, maxTouchPoints, primary, hover }
    }

    function inputCapabilitySummary(caps) {
      if (caps.touch && caps.mouse) return '触摸 + 鼠标（可同时使用）'
      if (caps.touch) return '触摸设备'
      if (caps.mouse) return '鼠标设备'
      return '未检测到输入设备'
    }

    /** Coarse pointer kind for a PointerEvent, used only for UI hints. */
    function pointerKindOf(pointerType) {
      if (pointerType === 'mouse') return 'mouse'
      if (pointerType === 'touch' || pointerType === 'pen') return 'touch'
      return null
    }
    /** Panel lifecycle: fetch devices → pick one → stream. */
    const MODE = Object.freeze({ loading: 'loading', select: 'select', ready: 'ready' })
    /** @param {number} button @returns {{ keycode: number, label: string }|null} */
    function sideButtonAction(button) {
      return button === 3 || button === 4 ? SIDE_BUTTON_ACTIONS[button] : null
    }
    /**
     * Persisted codec preference. `null` means the user never picked one, so
     * the panel auto-selects H.265 only when both the phone encoder and the
     * browser decoder support it.
     */
    const CODEC_STORAGE_KEY = 'dsh-android-control-codec'
    function readStoredCodec() {
      try {
        const value = window.localStorage.getItem(CODEC_STORAGE_KEY)
        return value === 'h264' || value === 'h265' ? value : null
      } catch {
        return null
      }
    }
    function storeCodec(codec) {
      try {
        window.localStorage.setItem(CODEC_STORAGE_KEY, codec)
      } catch {
        // Private mode: keep the in-memory choice only.
      }
    }
    /** WebCodecs is required for the low-latency H.264 path. */
    const WEB_CODECS = typeof window !== 'undefined' && typeof window.VideoDecoder === 'function'
    /** WebCodecs audio decoding plus Web Audio playback are required for sound. */
    const WEB_AUDIO = typeof window !== 'undefined' && typeof window.AudioDecoder === 'function'
      && (typeof window.AudioContext === 'function' || typeof window.webkitAudioContext === 'function')
    /** Replaced with the packaged artwork's data URL after writing this file. */
    const ICON_DATA_URL = 'data:image/webp;base64,UklGRqJSAABXRUJQVlA4WAoAAAAQAAAA/wAA/wAAQUxQSHwPAAAB7yc2IeL/02WOiCQsh8CHbf/5t93QNvPqdrZt296eZ7bxszXbtm2rs82aYz0XS7q0SV7ncaT5qt98Pu/vvxH9h+C2jSRJsHfSV02qZqY72ScAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAOjRu98ue+6yyy6bDuhee8+t77P/eW9MboqIiIj2qfcf3lhTo4UPebo5IiIiIooOTTy+R82Mlr1qekRElA/e6F0bo8XPmx0RFeqzgTUwqtt3UkRUrttq4JPm1raYJ1o2q3Ve8dWImDedV+Pcd2jMM8NqnAfHvDO7Xy3zwGHFq/vLi+cfv/eKiy++xj4XPz6xnLavYW54qvCbNejU9RtLp7PFEzNK8n8Ddjnuvv89Mfjddz568D8rNtQU/tlZX394Yr/yH8dyJ0wryZDSRclvg09etHZ4zZZof2ib+rLZLPTHcc3zeCOael7/GuFur8cHm5fPZYvrvo8q3IqnHFAb2CdG9CmXydKnf94eEdXQnG1rAp+8vVTpNLpv/8xvERFV0rXdqN/u1NuOXTrh7j97+ZJZNO742dzyu4qM+fb87Ud2JjDr0S0bkt1unVgyiSWfbY2IiIiIiIiqfgRtb69dA36Cm0yIiOi6oPWmnqn3qp1lRtcGE46qK3Cyf4HPRkSXB2+ulXReikJ18UVXz5/ka3e++t7L+zguIhPB0MWTG9UfPrxzvR69tCUyoue6JdaLD4qIiIiIrNC+dVqv2mtqROb0UErd84qOQiuDfJhQ7z8lIotcksyozwMR2WTGgYl038ERkdXg3u5JfNw+H5FhjV6mbqX1U1eE7xWRaX3yesTba6SN5yIiIuOnzkxaBXJQRD6UsBF/iZxo2WRxVkRO9HGy2tAXIzc6PVUc0JobmlZK0LFuJ474ftBX+XkZsWBy3PBQREREfnRNcrg68kbreqkZMyJ3ejUtXnJCB/l7WT8lrrsvIof6X0pYvTmXvJKSZvvZyCVvJYT/b8ul2w5JyPEn8/n6UX06WGpG5FNXpoPtI6e0H9mQChb5LfIa3JqMg2dEbnVbItQ4PPKro/K4yn2Omr9cIv97uSXH/LxE/rzP9/FsmX777IiIHOvo3Plv7RHx15KJHBGlyWP3mT93TrZl3VINZ3Pe+XGhfPnA9sLZft5YnMl/IvKu1fPFI8WzvbAokfnH558/5oueTxfNds6GhYms055/JjdmX2WeMucVLfRnPQryuCMi/zo4dwPNLJzuWQUd5+cp4NPcDbrSZwXTfaEzh/qODyEF2iA/Kr7XXhcRTxT83FdrTwJ35bD0PqTp4cIjx0YSmL5EDjVfUb+3eHMatG8eFrrXZ2Nu2KpHJfk8GbVrs2xv2Tm/KVesW1c2n77TksC0jNfeBc/XEUVTHPWPZToTKtV2tKXhZYvss3qpOc5+freSdWhH25EGzsk+h3fMsmQwX3E6jZ/EXGpi6XVG6Vm+WyKdkyIVzOqTeW4uPcv/lUjnvEiGts48G9/+7ODBM4omuVWJdF5KB3/KR7HVrUePVbfYYsuDS73Dpx0k48D6kMPy86+RDrVulE/2jITo5nyybEoYnp+Oa48bdi6RRL+mhPBRPvb02O+eaRFvlNxdU6nf+MafC6bYvmFRJot8lRJey74b3po7xUIOL0rlhEgJl2Sf7r8WzfCrPYvrkM+Twtk52HiqYH5zrp2/OJEN5iSFt3LALp3TG1qywr80ksL0RbJP3dPRdEaPkvfhsWmgxM1wYA5eev13xdJprBBpoW2B/BWdx6aC4qdBXf64MzHclcOmY2RieCB/7jmrk5T0HfljlUgMX9fnjiMjNbovd9o7OpSaw/PnjvTo+e754i+RIP07V9636MrE1N6n5MgntkYkSX9uyIu3nhIRaQrur89JzTUhIll6bdHsumTH/UFEwjRxg+y77p6IpKnpT92yzh8jInHBM4tl23tFpE9T98+y122KckrUA/jJJTLrlcZHRBKDKXtn1Ct2OpXBzZl8s+XnOqH6rHf2vMJcJ1WPZ9GJZXrWivAdJqbWM4/JmovfNZkXXrZk1jrtIqex6vjl9YsPnD9zxXZ7Ape7ZUzBSD8ds+jAuuy90U5zUvh1G9xjx8sffvqvfTNZbi05KY0/t2Uz3GzckMj7zZUZ5vjZlc1z9tlL/jExj5q+GdZqN37T1jm11sLxHpgcMf3Ojbg7MS97ZPv/DUttd/BOK21038xZYy9bVsPKO86H5ZoTw/AeQLaH617ymVZ3U3IO/wcA8vAZrJeek38YmDOeSNAgV+XLh7SnqPbsmyf3/CZJtcfZeeL6NNVeX3fPj/+/LVHF56658UJjUlV835IbHpvbfCRqsz4fUf1fW9PVfa6cC/d+LGXd5y558JrjktZ9H5eD0/42M5LGCZl3r2cibW5bJ+tereN5mzg+zrr3nVLkdF25T8a942+ROu7JuHdrjuTxxoGNWfZyhZ1m8g6skl3XfRCRRLVc2iur/CEiEhl8c9T8mfSCc0dPZ/DMgEy+V0RKNXSpDHJ5pFU/rps9bo3EavoameOSSK2G9c8aB0Zy9VxdxujZkl6dlLWXG9LLtCUzxoAf06trsuXGbe/tILkDZqgJG3jSoJkRkV7tkZVolyfbIiLJXJSNaOU32iNSzcuZ8H5zb7fp5stMeHYknSx0mx1OOi92vVf/OdLOX7rc3d5LvGcu3uX8KRLPKV3uvtMT7xu7vvH8b+J9Yde7fkzSoxmbZuDfDqumPT4zCyXXCYm/IgucmnK3HpKJjuP8pP9pP6Ohgxp/5b2Va8Hde1aLLSL1qq9wNff5Or7oWyUax6Ve/6loLXte1xYRJ1brZavmxDNrqwpWcuWPCzJ6uWqHdxqTeH2xSLllXP7UHwoTGlLF0nOdbWYmXaeV3nPiG20lvpELVPN9/pV0vuxe/P3Z56nS95CWRap1bNOB1L2fdG1RsHzznfBFuXSaq+Xu4zuf3Rsknf91rt7+X3ak00VsObs31kw6j9LrzkrS6VjPKrFdnLpo99VeSTpPqHusonR+W7BKrBXR9P2stA96lv9Vls5H1dro8XNE6kvP7bdurSydoVV7iz8l3yP7ja0wn5vmneLH9R2pZ68N5lSYz/7VK7rqDnnn6/aE+0w3VJjPnKU6ys4qBvsl3IN7dptUYUKjO8qpaurhdHvqBnauNKNTq+pF0j3QiGU5o9LtdarKDqmOvv1XZ2n5SYU5vVVfVY6K+GF6gn1jwZ2lV0uFSe2nqpwecXOKK++z6wr6hgpz+rShupwccdBtKd64Zn78p7KM2nZQXXaJWPyIJB94egAVfl/uqqsy80+KPgs3JVkzzlx1VEXpTJzbcldZR8bB7kr0gDNnVtRxb6yAqhaeV0/YevHmiIiISG0fWpH3RPWDLc7u+fea4y44/dHa4O/nusvUeGst8EvL0IWq/8u01Ecf7VvXZecW1mkL/5r2qPWSbl13/RI3Fvy5O/HxhXVdOM5Ss0/dcMND3k28p83XpWOMqwWjjSjTale/8kzo8s5e5fRfKs1owy6lx4sJ1eVPPXj+4Mr+23CvLtWC97cW9azffpw6Xpz01J+fHvz0R63lE/pxQV0brP77R7+PmS9vXrdHslz0vdjrwbHft0x95aMps8unVOq/DV1Xei/e+dF1G5k25mxw0sSIGXdf8Je/3ls2pb8Dun64pb9MmwZPmvj9J39YfxFuLJvRczKjtVoSF961UWNBrTyhbEKvZ8IFE3o7cYcnrGfpJbBY+YQmZoZrkzdo+2ejO9k+syyatHOnjO+8bsjK5p2urcEmpozjG4+68B/7FnbJ22V34+CE+Z6GksuzWeVkoPw4J1m+pbH08izwU9m0ptZnZ6g/z0nRnulv7l52XW8vm9nbZEeHJ8hjlq9gcVZtLV93Zkn3Jcfj+1a0ONeXy239AjIz+M0JccGTdsnixSlzeFzp3EbMPZKpYM+P2hPiJ/pVujYbziiZ3L/JmFaclozoq6PmYW1OKpXdtD6ZY/M0DP7rqIsP6zZPi/NwiQzvoEgZer8kbJ63wLyuTd8pRQn+tpIM6pCZCeDKeV+bo4oSvJwsaoWHmnLP9fO+NAtNLcjvm55kM+i/x7aP55tHq7AyBQXC7O0hqzsWvnFynnmoCsuyZWd6p9KpzJ5w+DOjPm1qjRHfZ3Wpy7dPr5VIoeW8hVVhc3rEWch2sOgxjz393vjxd43OxaN48pX7twxpaYtoa3lxyeosyt+/uxgyv2OxPzw2YUbL4NMeyfCO9smtrWNe/DFm/NTUNOTLD249qF/1vhWQix31ezw8ccjX7e0TW7PKqGtemfnUG9Pbf5naNvWBA6v9IMnNjm7bn/HGS/84ckRX/Ndg+DwnNvPB5tZx06aPfvjWJ644YvWuaaHyc3m//d5t7YKK9IUjJxSU0eXyKtk1/Gubt9vHv/fASSs2AJIW7PTky9WOZgzavvPPT4OO/LLCvNqamj+//vZ33zhnq8XqSKB6rL3bqKpFBUVR/HLwkZ/+HBHNdxx41uBP33/r3Xc/KfnTnTOzbdglV/zrkK1X6AEkccfFVeWaEe3jX31xQkTzN2M+ntD666u3v/nYoHffff790RN/+OGHH7798M6Lj9qwf8HvLaFscs/Dd1avkNjkoWnt3474pblpwsQfZsz65Z3Xrzlmsz6NAACUVgqHWO7cKdWg4F770r3/2W3/g0/+w98vffi6c0/YeeXiOiH5wYKnVOPYx1+1jx/67TnlK6haoYbPyi3yhEqeN+fc/uvPt+0x93Zao7TCt6WWuPmVD1/9vIKueeYLN1+6ydxHac3SIk8WXT/opmevOeu6F2/Y67JhJf3l7y5frmHg3Naxhqlup3sHX3joSkstt/Yma/avL7gfr3LKM98VRLMe+MfqfefljJr2acy/8dEXDbpvmxp9DAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAEBNfhACVlA4IABDAABwggCdASoAAQABPlEmkEWjoiGSGP18OAUEsiRZuE9wH+q8ZnaN+9/lD/aewf/G/2D8M+aDy3+xf531Avwz+Wf3n8ie7lzukgP5J/QP9R/hv8B4Bfxm9bjw/vM+k26X9Q341/1Xrx/oP+R/pP8d6j/13/P/8z/K+43+df1D/W/2P92O95/cD2L/4BQ1PEfsB+icCz/EDTAP4x+Gf6wbJX/ZvwA2zn8bt0g8wHME8W/6T7ZvoB/Fv5T/avxv/fPjcvJp6/27sCuiasiNwK9mT/AepnxHumJ5kv259a3omepV3lu6AP0zux/SxgjvgyxbKHExpL8c3oPdwHtW+lfYE/WD/f+tB6+P209iv9Wutb9WpwjfeTnpnjBagmfhdzhIVU7g8ncROEzJF1k3BEZ2+ALmivzAFRQElcJu7kzJGEE1yBXBJSMwNQwUUPSxNWo/0HyNOVE01ZpAIXFvpAyKqhTZwi1Ofg5Vl/ITp0aZx52shll4QTXIFcC99Wr55y8UBjGOcYZANR17JQEtGYic18lQJlNcgTl00anq3+ZuKlTPfvRId5TbgcjdUbz5UG3YKWFVe/NtDKgn0Kn0TplNcYy7rHH+RjAuDrD2QIkMXpGFt15ivd5IwgmqRvUcf/rVCAl12i8QjluDA13MW5moYD6SBauDTp8RxJ8w2I1M7+DkzplNMAby1jz7qKuNq3z9K4MzzMpWH1cijz/ltQtrGnvgZjUcr/w6UZtDE791jln/TEjDlvFCu5stpHH6w1wJqo18g8XkhRVK95gRezyVc7jzuiFixtfP1LyWEv/ZR8k1ongLumGqT0E1qoRu++KdjPBvcETrEQTXGMjrDbdWMPNDO5Q5IG79zhSNZV+IlOAC3kt9edtSdPC4wbCohz+eC9F3r/TMRN4zrE++yNsjHo38TVieVc87SgHCx6ol1eg9R10dX/9yL5y5xWn6ZPmQFKCLTcgTNNKBb11ROCYHsPEX3+HK53BlcHS+OGvMzwNgP7/AVpuB80LBygoZAm/53rsMl9BkJUsnGeBPogO92fLhQYy3pEIza0OoJAvw2yoBdVfo+DGLk4d77dg+fAr2MBgf9mp8kp27PO7SoR8+da0TeRBUQweY+09E1x3ZAwZEx2oyZ9otma/SjgTpPPDRiuiZC99mBtNk/2myJVImCYMcSmKw0+P5krmxgQvDcSwPRg/M/VrZjR71OXctc10PKP9rs51TfGqqlbXFhgxwVGniB5PP7umoR4WF5V6XNwnCZX7XbEU/mc+7Bb3OYcuA/wLChbwFA0scmbZiJQe9xNdw7KFRpU8S5oiQEs6lLB5nT5RtpbBcDKa5A37vZDTCVJaNdAmxvB+Fm88eU+/CYCEaN6So8h/8eAboeW02++fxi4jDf7S3+9WgaEbfaAD+/qVTQWteVv0XemlZ8LfR2KVfx5y/FzVOW4l73FmtHW0rBNyxXy2Q/a8s/l1AMSfsHtl7ljNpg1xk9xvJlPemESeR1ub/z5CNIMJq4bBF6x2UlASEb2jPG+O1bdiDx/30LF2VF6rfOwmPK33pI4pgP+cYmklzTjfZ8fiGD7FK437EAP2AdnOzTeS24iASoeHeiDowOxEhYlexOX0fwPL/bRXJ1WBmUKQhocMxFK3gXPHoEj5hczuaH7UnWNAvzYJrn0P/hksVhHXQ7V8+Gh9wapF2e9uRsPmwlRC1OyBblcguJBCFHfyHiFrLABo7hF2NaCLsa0EXY1oIuxrQR3g/fOFs+VPWSHsS5BjGf9Dl253BOyQAck1MbsqER5+HryqDKcbt/nS8wj1vq6mtgX++g2Y43Bj+ZlQiretfofuRZHLb8ySXQR2VETn7W31RwVgCYbEbCBNRcpcwX679S63s23aoHkLpxQu23i2Y4Thf+H79HfNVu/Yq3ztXbFzs4X1n9VtULH/lhyPABtDEls0ssQ7CQa7h24PoZK1kb4NxSz5MGM5/7pLqX5skPrTJ5wGGotNRiSXwbLSIVjLv0ePC/PX1T5Q9Ehu9UIwY7KOcdYPQnRzQI17HW44bD8jI68cR57EHq8zhk4NKYfKKtFuTQ4GXGa7+NUsTbQL+cVYdRyzYzQ6xS12Kav+KvTxwt/N9Ovi2+zXUM1SP5q/GTn1Fe3v2x7BpwO9vFQuiQBagH4HEjts2XBI4a4f+XcETnct2sI9Uao7Svt7VvkC9YN9eJusM5dw2wc5sory6pc8v1sXyfL8gNVn/YK5yc5H2pFlZUDxJsgsnY7/y0bLVJHaqsXlTW3r/Djw6XNvQOq4/+S7ukOmbNMbvGwm648fmadG1yQsg4Sw0FXduh2fJQIuwRE50VO7u1beZF7nxfF6mwwluPTp6QEL3P/y7O7Q2vyo0+kWV0EATh4dIyza6OnbNRnfDwXxsejTxMg3zYmVNgjZ+CFXbEBVmFMUAH8A2D26H4RNHuMu5hBozSuUGQbG7oUOKQdT1Dz861KxFsE/kMQMXxhPhuIncmH+JS+xD/8tsr323fphyP4jVw9BL9BFAZQoRHXc+X/g1cKTK53881WSS3tPhFeyUBst9UFLmVXOp240l888ceuEYu9L5vux0hl/FiP/n2J8Jf+/r4pFpD6+vvPiai61M9ntLWPGt/0ehgrzsJsqzT/yci7YNRHBNSylzGk0HgE7qsTdqDfooC+//+/fCHRos5L8sr/Q41OlPlwQOyxgNpmrrNnosmFVtcZ6GsIv+GWoSN1j79+bixGQC6c+LcGp4vYpOdBxJheAERuOXwK6YfEQAzfuWGq5i7p1AV1DvEOcWev48aX3JP3kjmlPNAH2nM2JaOlHaUUNPIPDb0aKFWRikJTHXoy73hoj8NvFOetpJj3RTl5B3k3KFeQi0djGkcKs11Cr+RRWakrViAy7Y5NHGWLlLzlyRPDSfZTJ0a4FJhDRp6GkXTbZPBuPDxLgg9P0fpqbD9g1XEs5gGfzMztQ+nNGrS4zyZhuI5oZo0Y1zrqGFv+/LOrX02I4qZfObdXuuRUn+C/Fnxb8f+eH+5FfAd9qoyiSRoDzgBmOcvL/oLTa+RKozjGGWbCQ302LOuTIas4MgdmNeTXowdPpNYi9pBikazPxegCo13TqVXLKVkJnJEH1+sg3AfnSpisk+JCbadx6f0f4iKHcQtqLP3a0GRrwgNpD6yetjTV+Bo762antSKXiuwTZtwyuzThb9zAjhHcwrVzYl8G4Fx2VhmD6vlRN9Q9iDmNFaL/nqr8cfp2Mdsmg/vQXwURaDYaMvVAhc3sOJe3EtUjQ/9DwXxjxZtAPTww6MVdKmMBI4tCQDiFnZ0k1CrKH/BT6+bymAQEz0b+rE2fx/w/U7Ok0PCvl4L82PWJaZzYOTuvbddbWaSL/oO8XNYaqykX6zUnHJK2OhhCX2p1x1qC7upA231eZlUb32zAMxrinxWIOz8YctNLxSvgx6UvEWsCaoMntrtnFefbAf8YslS8CFC9yJDfVRkDMn7RjoLHWDBSyUnMxeas1PnPNYJN+NnOIhfTZSnObyw/5yrCy1wOTSCFYvB4WvyLlhdr8CQSeOv/Pm6mdHiiaXLp8D8EbwPijhEH+k7j0FA5/egbhXI9bv4HZtyUbLyYf/aGY/9b1SzNCfysFP9v251vVU8S5Ft1CfpkAGRWk6qtU5hUNlvzLpeaDhhxRKAw4ZAl/12wgaigOUyJtBEMMLcirS1MVE/3UX0pCdBHxn6EOkWCytdfLEDe/KzxujCNalvBr6dj0ubZBsLeqYb+yihHCx6D523zG4r6AbAL5/uL35WDA2EstttPtrsESxTBKqL8zIibMF1vTVH4F/b/DsLNlaeDi9EngpXyxrpyQYMZqSgm5j/xOlR4Z8f8XzWGP9oC7tSa2bLsEfSpBcsO/EGBSW6vz9i/Qj5w4z2yobwYDHT7MOUAioyoC8qdhmbfBEREGBuUB4zAbp/llRsY1EndscQgvJZ/hwLWPQDsE+WHm6Ojh31DPT2s0fKSf8fgTs2U1qnAbaYovqtOrE+wlg9wOPFPg9otwEaa3aa0A4l3/2/9GX6qluJ9pAp+snRcCrFJXYTjoGJfbwUOdOkzP6BRYZKgCXLduRkeXheQ+nFP2cCty+gaQ8Wx1LZ5f3gvRZlycZsnsIpNfkVB0kILPDyOf+stva8L6J7YCwNF1OjPU8pjx/vd9wce3FRK3ESz+AZA/i3+lKDgIZnjqyzkdodMYdH88oD8DS1sog+ItBpTTcHJl2tAFNoI7gDMXXWfttA8YRgdFgTkbP9V609ymC5QBUpwvZiXX4ogzbP90GUvxlAjcnyUapTByFJKJPs10udr7S2wtyXcjrwP+jjeyxvW57lgpRLOQ4a5xJTvugX0KqqbmB5jWNBUuOYa9v+6mW2cimIXfELpT0nX30eQAEd/6U0RYIQjZag7v2GzG/9e84aCrw/H5z8f0+WaKayFnLEq8RGtHw3PtABn0FUItrvy9ptGehl4WnYxQm3Xz/Ch1b6O7gAI5NYPvCXHRB2fktf+BeKK/ra3qCCl/HKXp6sxxutq72ePA5ElcCU7jh9HweR3C64X/o5ojJwf7mv3NlLd8TDO2UEzM92b/r786ZvnYIv06nICr433zzm8y3rhwVL8uGsDnPRvhxF/yI8Nbg6bvqCOUOvmKOHq/p3k7YWDdWCjRdC4iZaxNA8+TWpXQjdcpCVkgg61JaqR8VArHLEDlz/z9v96l7/yxFSqB7usOgpKfSKNL/0qB9yqZ3TOXr/of5Xb7mpJSaJ7m99fd9AkuVvfyOSFAL4uRazqaBONTesSzQWBv3bUSH/qOu2dmUD2luvHyHjp++evdTbfqhWEWWLrnea908c8idZO0M1DEAyncL4uu1MCASRGbB8fu022xc0qYGB1k0R/2lT2Ye5l8C/xtBAaWlsAq9mev+j2oDUYln/Wa/0XqIcQN5vY7xDiSlVZ4AYNVG9I2ip9El3HI3pOU6R3XYjJOH7Tde+/yi2iqsDXraPUqZN9ohdsBFUBHTrMiI5O7aKjfpohVMmsJY7JS97QBA3ePbgmbxkyeBL8KNzTMqAz7gGZ0C1VccV3Hh35HRFe60DP/0Ke1PBMf1XdGHQa91+aWojEK+CZC7HBNYmNw7eEFixzejnCd4tM4cj6uPTYX2GhC3LYK3pVjqCmB1NwUPmq9eEATxqtD5urzuNVV3+IPwN8PBG7/kjbJcinl3AseYJl3kTFq8Thg7fPy+wAVGKCxL42OebsVqbn/HDH2Bs5b6yhvsTjJ7YUfjyUUvBsU8ymIJehQpwQxHVHcuqAcUgtEnSg/Ew+vXqNGeOfIlx7ehzvzCtoBKf8lUdgXgV9wgj/Hh76PBOYJs228V6iDlWjV0pC7LZPnz58RacK8zkfiH/x2Y65R75e4/nGNMbvHeE2PKPLv+fmb1/RAp9TTL+scFHZf8lszfdHa3LTmIit7Tt559bXqy0sJJakJq2m+/jEPlOrE5r+RY30reG0t5SluY1NSSP3QkWJcyJ2RVDqb1of6JDIKTBd8rUIWelS/Dl/lvt96dmZjWRaT8g6/28MuPnl97PNDoYtaK1Nn9DaWBbXwwksipJAAG6Lxy+++/SJI9qD5cGE9z9q1aftUiVMo6ML5k8NXETalw6BEVV2xM/9Df844/33yTGPax//LXqF/+Zlb/yb13YmKd+jVKAyjZtZf65S9ZhYOF6xlsYU7iaQoejTJG3wjEV09yCN4E2QgB7YZbdBm5XpRKbclmVvcYvWngF8j6nQT5Ns1cFx7OzPTQEuTiv0B154+fpPzK6+bnH/VOgdfB/ArvI/zhzi8CahrieBGpuWReQN4Wm1XM97dArULdK6rqf/QiTmh4fTKi+Fbc5benWod8e6pzOqT+N//E730/eabAaRJaSl2c5sedwE4FLslxu6q3QCki8kfkS8yi+UJpb//77EQ7DJg+QwYHr+eS2/zr9anyQmJEQN+4/cPmO9FiObkQT7VHMkG9fAz/5FOsDK+U5LzE+NjxfHzpPQwK2mB5+ixf+b+95m9VYDWE9QrGIdiCGKt9fn3Y9xv8+2FhQwsMIDKXYQw2/8oYc3/6ly9+3qCBEETEV/7/1WlmS38CzwH4IpQ6LpA5pm+kXDI3SoIW3C9vqi7Bd1XsJmZplPBaXu5FFcazgRc0zmlgWWYtmx9AvuAfm0na2a7/xYqjmlFUyYDUIlarWU6Wsv8uag/aUi1ZY+vZfEfuf1uau7Oyfr6SQxXdl0DfaHIcXP3jwhD164sbpz38Svq6xP3dKGzX79IRLhxl6qvdfjwmyVfT8K3BqAy1tPqaR2qiTeDxNkHjcs9i9flP+alh1tf9nXk7l0oYrWExBK5ulNzjQGi3fIB0hZ29t//9nmRcsp+FP5cHtomjNRO1o2SOFeBOYXd/YTum5wwXZ9zqdHWhuY8ueueuOtNQWMwhn3wSyuNn8NJixMLdVs98v8aMi5hLGw2D48d/RxLpq0CA5fBvEZ2FKtpkFiUQbIVU7fH3FTvyQzAxxyt98i34eE/81zKYUp5Lh7hyivzl2sBdORXyr/TtkyUkzuOvMmnFxKIwxwGXRil9T5v/aB0DvAPOtoxHsuki3PR35v93hZjndh0C0fkeaq94yr9LyXvvkpdfHnGoTwLn36yQa4lKhxqH++heMnResgH+i2OegRDjhA0aqBvyDvhuTFedDI856ZTHuWXr+AuRnmmO87+PoPGL221bFCPylSC8jJUQxqvk+z7PbYCW2qFQRoVZyz+l8tRH9t0tZer0QUx6mSyLUS0pPTf+/gk3zi/bX5N9vMqz186cfyTVT2O+6HLKz/NsGq7B+KVDUQlNCuxIDJG9WxqBRhvd3zDAfRVWGOvI/xzjrIQQac3+pWD9goJEMPgCFhN69Vb2RT0izwoUU/b4gyNTOFnaHTFn/g2z6cRv0tBsNKd+gKf/4KfQO7K3wBfCV//y8on538YHIdv/bV5u2pMag7arPov93+mTi+RAmpTDtYR+P/b6cK29P3FW7nYNvL33/b8KFfWXP+3rB3KeuYA1WbX1lua/9EFp3jYy1qGLZ6xCISfwUEy+Vplzrcv3j4oYm0bCCsbF/KTrfoozeoyQKMO4o2OtB0rwKniFVAvjhSSAf5FAWjcQjmbz9v/Ovm/8f+kOFb/zMZF356XLSxz2kt3hCJhFK8fSn9/wlKXrc/F4tWMuqWaT96pHlhxmjRT8gEvGtzF+FnQ2usd9M6v891lztcVtWPtb0oQl0TLvXpfdIS+hAkSwcfG2Kj6M87gTLUBapbehHtWgfECy0SODvFdyVPk8O+GufVdcH2slp1w9ydvAQgln+fR/halGA13bXo1HA0zEOZpoYqVTQDHyUDfxYuD7b/jV6COPerpM4pjt395if0BTBBS1Qs8j9RGhpGfdKWArMH/u45ya5t+yXa3T3aQTIRBouIAdJUmepzgTgjn6lfXezumlKycXcSxwv8u3ySAaDahuPvD8agnwU4Df7zxzn7yTams0+ollPaYvRrqPsJ/NSj5B7agjP4oGkKcYOjV6hti1hMoefE2sFoGVppubK0xA3LyD+OPpAypl/mfgqDEQNYMB9Nfx5/oL7x/vb5qrcQbWbKc/U3eAUMvxZCj5EEbI++iXD1bi2uCsuywbR/4H1mfSEIZ/vRWXDD+dc7WhAT7mu81gJz4oQkqrHJOX5jAF6jD+fhCiLPhZ+bXwO36wCoe2/VaLGULUb5osCfAzFkpA1hcwrvtXT58yIVKwAHqddwIkDUsmU1SEKbfWvly1vP/zyJi1isOuAP+6XXXjlxaKkt8kb5eHZOPjLGts0eXcIVJaappedCaDb/SgVUey2TfZPgK1Kzi0Laj6D89lzvLf9QiZ+Xu+slUMEUYxD7JgHrpCluKXUuOqhhvmVSNsBqdNjycexV3dPlgLDoKqRFOSBb/fX2Sv3DepeIvJ3Zv3FI9rqZ2JhkQ0ejELmN+lyWu+qnuRtI5DuiPGZLSxNFBASfz8aLCTL+Mea5/KsqQG5Uzaag4ue6a6MsS1LHOgvMRTpF3IEysP4a6Ze0plHgWaXsLz1Yj0pL9Aggl+RTj5aoD+v/r+r4QSH6Uzv6vh0fXYt84woB7A0jU5q9M2e2SCngAOae4cphSVsUScd8cjdQcEjJxncFrs5Mkj6JW25n67MsVsFItvqMvqGjJb6Isg6bLQt8xMByp9I8iLOfzr95cN21PUcULzVH7jjzLqyZ/8gXTn/R8Ne5SIV6UXuxuL+JyHP+Uw/CnkqlSdLbaWjN30TMhw3TPirxgqqIWs5YH+LxCjtLe/e4z//hP6SCyo2H5tU1nUcd6Pq3dP6JtTD6439cYzm7qX+6ecNSUo/ibV8EFdxWRmCeLQ3G+a/1JMbf+QtbPLVTRcvvb89n+DRbs1yvp/75IwFx5ft4uzHv4J8tX6Xdhyl2P6HKcz84LRvwP/6r0WRCqgO90tPU5hs8ET3wNZmoIh2TD7Ggo/MBV3bvvrebg722XB9eSt8aluhnmwsclfWlE7hSdbaKSzaQHZ9QeJz1J5x/eP1plTvS/WzwWSTFJZENH6QUk0ltaXgvOy3lxl6kCk4MXPbBQhMfL3CbKeGb5tMHlr/w0rGMmxU53WRqV95NJ3o+ORhJ+UPwrjDWSv8KFSE3r4L0FH5yuLX/4LfETVvryJt8qFjT7z+Qj0H3f3Xtv5/EUaAJfC214KGxEr3ZRz0XqoEivK3uLvxTJhvM9r10n1mUefaeeL5Uqivb++/4vu5wMxfPwZc1xOwhSrApoR80s/jyI19S///NAhfmM6H/8+GFpks8Us0+mxNQOSYV1nNmK5IjuI78JmTBzd+koiyhBpIKBQrkZbne9oZDmJ0CqnBJ4wu2388qp6IRFyu/Tnn9hDXHeeQ1MNFG6RN/fjalVb7Xh/6HJRsLa0AlUE0JD5+GwXZ45M4gdXnBVl7x5QKZdXxzz9+xI1/9v8NxvYK/9L/GocjnRbHbX/+UP3aTEX09ife+uUWW/PKBoUfczsAB5ovDTJDXaHUgEAnrjlBSnLsZpPEur9b6HnqoRz7dTmfZ/cmb17ZMZ/XgdeB6X8m1aRxVEHmlE9VIqYxqzoWRq++fi+vrDhXRBDDIhBrpknsMLpiRqj5kG2O6xqxrcK+F2mel5K8blTH28AhFWJtd4HbjgbUSCK+FGnsJOQWf+HvKmo0RtpjfFdSmGmC5+oIIDrdKKU9k4vseB3EgLoPEzGcNocf4M5yVf06iasY1cfeXUdrwN/+/k5pF+sPHHd3ZKaCtX/6rgsShFtGkmD/4s6Ueh0fmMMoeFeTprjPbpqFLUq51NjVG1YrBf9KD9hn0pnsnM8bKbC5yuFW2XfvTZyk4rn4decDjceWQfzfjRSgvs7CbO8upCQWnzbwUdXx3G3+rXK8OuTV1xIVOEtbfNG46Y63lxPehE1rbeT59WAowexnmEktQJtFSR8EKPXBye2OBtc8lzKoMGEi+QYVJnfal2+1v9OOaCDp2T9AGBE6wCV04le6rVR3gzzcJzbmZM5G+q2tVgf/8PCUIlTSyhse8ETxMMNm5MWNXc2mNhO3P89Vey6K/hknv/zsYzkaBO4S1xjx+jC+VgFPJx+57AdlSjOssAqQTKPO+qiU1nbPEWdgqGF0oazCOgRtr5a8ikY8+1A56YsewSaiNQQGf9/RkCgWRnclVOcOMu8SHDrQadXMD/7q/ODnZ142fbHPvvfnnXhrO2+PO4T4+8ttP/hYY/akKWAscf+1drzgNo6fLx/QPTmuN3+mT4330VcbQRsbvb2zq7KZuCc3IlWNyD3zpj/RxA/SXpcH6uoL+ZZ7dPpY7/aZfsk7atrLhpuUHapUw5/ie9ksjMty1R1FXq19uGRYEtx8HLoMZ2PSovHpFGKiIXD3JT9BBlvd7I5FabYkkPzSu/4U5hN5xjioW9eu36FY9s+GcmcVsH3f3IEjzzXW28+y8Q8mbv49JhiSyw/x9TAho6zgTbA+eH/TiZGIXHeD/PGMCXwRnhd3wKbrweRnhKcq33aETOPXWvxKzltPHFE37F8tPG3YAgDCKtjpxb3P8LhDpuKydCidOH5y9tvtnFDPP09Kzy9igzD/LheOXjvlNWZHcfkCDHAB6e1yUqEbAdVPS3b6/s0ciQHRmEVMUDjwDi4hfgj/pDw+0PNB20IgpkmSQE/YqqDxn7BwzlKROTWgdQcPJFdnP7F6+Dd5UJN1sVjVYLI7n9KJY+ga/LwPnfpci4YxYI4OQQv+RmOhq5NQwp8fh11ymiwny2tl6zxc35SxNYs7TuvMm6aSId2HvPX7Cv67dGmUS9GeJf+lKyOGHrhlq4Cgebg2sb08ac6XOzZv+PhukITicRqzmEc6SLy4FVBQWVgANRlu8VunfWS7IvvoERYDLdtpRX3K28ZvTeDJZRx2SXmuh65cFcto71Ccq/7NTIepR4/B3nXUuadeIlMw/Kz28fTwqjOuAx0mhjxXEZuynJwA/nvI/1BurnPPCHPoCv/4ki+NL2Yt04xkqP0xcIMlWy/lwpLFMQ/f6Y37AgCVwDzHuVuWIsySK34Dv3/XoqnTikms0aCA+6VFF6R/mJhBsbNk+3/sgaQ7rSvUt0vWhlmiPSxYtGjghP8SDIHrwGKqZwgfbnpCYdv1Dvk9k25g6/i5mwsjxkRguTgr3cuhKrp/mkZd3XXgWFLojQdTrP88RxSMr9roylbV9YJVMS9aTbID0OLLpOtmaVRYJoyzft5b/Q48GYOB/tbDzcRNebAK5mVYE6+Gn/5Heb51La+9x5e7vMfR41eMiZ9BoUf8x7DTYqamTnFQidTdZ7KCcII7uSZw2gftcHZIuV/3KyXdZBJJjftJQOOKFHnMQr/vjkSH9k5RyprV/wiGEmUjbX/mFWt2Xkg82eV8hM47yJCIRIRgXCZlIFN590ZJrW7/oXfhynQ5OquYbXZ8M4zquvUhnV7CGxRYb8bfBsUN0dJLU6gI+u/2cPA7KhN/jb1xOupC0ZbHV4mUYQgqVx1aRd899vpdKd/5yZ3z55+QPNf/wCf/6svzP6OX4X/hjQZ4bvm8HwIWKe89v+sasVfMxyR/80jwjaWaL4ncTVqqq10MzXMHJbZrbvjfSt24/Jp/6CFKiAe3YB8UCZ+zhe/MwAHxftEb8weS4ANBC7hmb4aa8vsr1r/WNRpGUahi7Fv1/8fPOn8kd/1Kao3dtJLX9h4zSdGX3PvbvCviR0ntLcJimccAAunRQGEsaEGwQfQXmPL9NLTycO//H3Wmbn2/K+xh0a5P2u3LSH2ZVZbS08ePftBUNWN+zXlYdXmVs35wqk4XzbeYNwNtQNeeSVdvPSrGNSmSpvm1Qs0KpUzMjg4jmSeLN97wb/P/n6XX5OWuyKYDP83qLV0/ka8HLrOqulZ2/9zZ9TIwn/pb//wO0WTvv39xT4xwTl/5p5GfkBWxYtOQXJxGHLn18eX8FJhyhW7Sgy+s8XRsfLwZga8ogb8O2It0bioYzgHAxLD4oPxFVJZVCtta7bnB2eUXHX8sr3pxS03x6/OEGDjn+TIhVKarq/1NQuG4ZKYdbnPETV73uo4mnXQtkr0NpV0cFPne2aBoBncxKGSORRhBv0b4iTqK37R3bRod1/d45C7colOia27ax7nWwcEgjR57yKHYbVVv0i1W/jRZZqOTEV02wgi7Ajdru4Qe+YQDuRKTjPeDGeyYA/9W1DtdsImG7VxyuFVPv5Q0UC38iRLOi5Lld8JK4azUAU+puuOixiC9LWeCbv39K6+5LLxO5jxUY1NUSsKR/1r3/n8kk/DEfGwiWm3Xss5Prvz9GXuf92FjxzYVxLsO9zil0JneAbQvVt1AGWxdrVx7WKiMA4BQWbUexu6wcpdlgQ7wb/bv8LrkZzR9SYWTNEP3Pog137ghWp6dC5vxdYZ1KCN5bxgEWnUcxbfDUim3Q3LDXn31oXIsrGnuXuj9hBqovD85iwxz6Hic2TujDdM/zREUe9l3rgi6x91Frm801a4vf22oWQPRulowWlJIpI/4YNEPDP38n0ZMYBCQ67/X8T+W/GM23/YSX/wZfx3ntg63NbVXZ07Spb4+ErFVLYFY2HPaoeMLNS4cQPrUGP9cv3hObOup9EUnnT4xr5zwy9Zi5NGxr3hQuw/Y5CE5z1Tz9K6enCXf6TP9oPnRM+wtlYuiRqISqLLXoeDK7897/v7Q+SbBMbMYcQ60J452Ss5yDUA6LkMD9/9gP29wQONLmnkvMdEav3Eb3qpssZVybU0xGJ+OuNi8JbBfh5uH/yTe5pyiTEJ06GRYqZyYq+s0wf7ZDrcnf6s7kfjeUKQeiQwOhd9QhL7Ntvk85+//y+O+T9mWpRhsnS6A6CHRLVQ+6n0UdS2wWVwcUXBkL6nbjRIerOod4SoOb21q6svP2Bv7edP6SMIEyACZmPEP0SrpKTjAJJgdh/7WCAAioNmlA11GBeXwKBKNUyoEf9GBijD+Bnhhje9GmYyxFLqJzKrgweCAuvVU1Nm9D9Xvs036e+TEFocNqMGIus2spzE6Mo+1kcvbqa0O1sVrm2fcUmDmj6x8rfSsZJHb/M5mwa7DZvsW/JwqypE8tsp4hY/gFc9Jf+JRnxqTZElazftyn8Pm0ny0hpgWe0XG6xQXf6yBgj9i/7nwhDeZScHaUDpMZ4U+HrguvPRLyuvfMrY6C9igDkbl94LF1X2wyUYY1MbGWNIkcHrzadkH5feG1va64irYwJQR3+PA/qgAA5SCxwh1R0tNgMW9YerlVxoioQtBt8DVaQqW700/UHzg7PQ8/3nkbdrHv+cJfVHNjnqTesHA/nWBkAjw8zyqumH9Y3VEC92QmkvUGJAw0ehOzT3BCu2jliwy9YJCjIfvBv8ZvzYH8sb1HuNdRTTclZd/4pvEbpI+JCD8WRDOI/wSNzSfjXrwfC+BSZBJMPmZZ+lCvyz2/7IJUzuybxgsqj+Bq5mjUEtvjzQ2HDpjx/xOzIemnFxcOvv+8o049Er0a892W/Fz/RCbcZH8CT4r519fPNmC6lJX+nXaue8TQ0XcffZfUP7GP/5V+CkLSnG/OeD2f9NbbMjbEaTt16jaDi4wtsufI9uVd1REy2gH2oqpCdxjOGWzrVDxRmS/NS16IQcNisSv6axdxPu8m2T+6kycyRgLglv1mH/ldYTrd/MHuIPTmBHjewhvEJvW8nSPqzMOCvp/2MJgj8FlvKgKufrKvQ/9frh6AIXCG/jjM2nblsdZ5gKuwd7poDbPzFmCxeKaU9maRMVSgYBll21pWv/a76ZjvT7E5KtR23EP3mbcCMAL81onNUAZfpEiIoA3EKIf5JCnOyYgBD3eHoep5ZBtwEoiDq+BSzeBc6+rqgvt5B1SmEa4h9xG3uS7SPkfx9OUe3oonnSUQrVMWn1ZSdqGBb/Pz9kv1mecJ5Wei8yxToGYAdx7QOMtKyB4agdBS/Nhge5cZcnj93udTx3Ng2RPUeJeQNodbdGTzznXzP+qLHa62x3/Rj6PUnwv6osDn62gH0dmZ433IezjtCyIXCEgm+IByIMl+QQfsAfZsONYDMPTZbkEd47xuI6wHQ7xTTdiRYF7U/uWaPj5Ys/N8UV559/MuhhxTYnoDsCqs5/Ekckdlu3yR4qgKOZ91zjVUeCxytKxv7ynojgwd/prwKjh1vWC2Pf/s8RTXLzfhnj3SXS5ssx1hAchdbum0OPGFxDy7Ya3GqX3Bbb0Z36QzAFNtIFeLRjuHZjsRdaqU0eIzx2+uG9MOedAw1TErpUkOUxv5sfk3rssSfcTOKOQBMJf2TfzcYn7rpHb/v2VPWixHa2EDfIzPfUimXakYsQFV6zFZrQ/GGj4/KybFvyJk2SWFTaqU+V1FFjrM38rB8eHv4SLx1jwX9/U+9zgbYH2Tof5OgXCXlWggbdvnm73JW8xoCxg3MtMtpLT/mTDsXB9dcuLMo7Gb+cYsrvix5vrn+1pSmSXr+YEHZSJ3bj4OBQC5lfuyHwUu8UM7L3ZaUMESxO5Mcj1VAx4xFZ9F+1Xe2j4RUpfuzX9ezRsfL5uqcfG1t+aGDQW8U5YvAtjvWXT9VVpaUFebQEhI7wej7An/89KEdxeU76htot1T6GmHp8MufygzjDsTIOZ3C/LsYHS8FIqGakwaSyiOmLCC/suyHQJMXH86571gy3gFKCXYH2Hqmrz/FeTY6Kjz3vHSDkMl2OYH38GXkXfvjYH/xfsvLDvx/wl4z/S5DKpKSwYyNSt5xXjE2im15pXIJW0daQ6AyX8pu7NtlgH4y+Z6XirGBxQBwi9QKZ/e64hTBGf7/W/xKDg/ULykAhtNSJuCJp38cd5VFO5yHlFTb6CGDBdFHMz8/a+ZWSPe2l4XtgsnW88sY+PwXpmSHW++y8Kn/jC8zA/pD2+Y4G5X/oRaL1km/WHsh0mwXdCC+thxiAqMvj6uaky/UBd5OGS0wgVPZyPpBeLbv5oZiLxMwIdLJvw7W49+z4WVJwLV/2PN6N1/YPUFv8NK+/Z+/yMr+tS4jC4O9HzicGmPN7V34/vCS6qW9HYMFIhpZLzrlhc3ozV/Zvjpsr9ZEmsZmqkCbPxj4N+i1OxIUL9YGBp2/9RlpKn1dJcHKLJ1w9f/5CXsYM8ijZvw47h0nrbKHMMnOeFx39TnMDHk8Uld+z7SntKxqXo4HbMb1gb942LDqQe93Zj3hr+fKewg3szZgD3AZWw+ReGyYG4IPaE6DuOBJSaEQc22sKYpVc3BcFw1HlAUZkMHVjj0W2PkF0duqhwR/OyQ+d3Xwq8X0HKPK8mZDLklHzRSdo8bPwPd8of8hp5/Sj53/zewY+nE97DO1pt9Dev6svkm/uFvkzzEnPijbR6TmKuc1kcgfbgNYsyKxc6IJlR3vX/sAePvIKyVL421N+P5z/+f+KkSeecTHZlZv2PBtn6lXyoXjfdhnlrKynFl3W3e+ign/mALIy+M9Fh1e/3Vzk3S1s1pmfMwoyKTGoZXq1L/YztY8XvE8GoV+W8N8BL4tcCh45jlWaNP7mHVltr6Ww0OAIq0QstPDYyvjvY9v/ojeqZV/ggYGUn43qsjZA8mw7RyIejPQ2G2OvS1h8q4rw0i8/Garg6ajG6rZdxkt1ptZEgc7PMaoWlDldecVPxGmZaRSIJu4ac4nVLJwDaAXiCsfFbAOH/bFsgvc/64v35Je5wOaxkuB4NiwktnSbyefVENY7Ie13Oaf/GAo/c99n5vRjQyIHSwN0N5xzuzYNyelMQdp//Ik0W+WtR1ow3VE5exa/ib9UGNyVgYDg3Q/+nGXrWOzoYAarP/fP5hFcP1HhMjstTsKALqzZdkdTtUf/mKnkNy/+5aaL/UMRnTM6e9l0z7Fmkne2lIoVk+DvyBVaYPXYO85c3R1RkqF1uLD8el8h/NJ4bVfUP9dbXAdRhpGGpjaM6uuUYVrV/JaMvRuayZ8aJnfi/IrXhGULMPvd/bMf/w8+9qzPj25yk0pPnH7OzgmPV/m68uKnink8zTiYojJYM1yD6qUOybcoBZAbiM9kd7JlihD4DtHruxb9eptORjUpw5fV2BuswdBwG9a5mnroJQjJrl3dJ6N1zASkMpO6+OkeG/2PVw2JZkX+IsMbwxR6WD6RsGZI03ddrka5D4TxfqnuB5NwgI0VcTyrvJwoncsetrFwA2hHfx3l9SfJ2L45N+N0jfCHfVDMdx1eovf3jEmr6I/VGG+OdW814A5b6dPabfZtJ4OSgmQnJD525FL2bUmsjRl34rYTtr+s5pD65efO3hVqQ1+MQZ+kLiofvy4FeFBg7yTbeUa+c5ildsuy5dOkZeew290WyYhpcTsGzyWnQcw9GwQEf2nYxQ4uORrFdTRz39VeJY9hnjQ9sgvPaYHz55MnCDz9QWfmGO6/L+RT6TUpf7JhYTSgCGY+4v739oSeHpehyjQtvSOVR3KLaTrM/lnHYZ6tAPo80MXR/iqY1pGk8o3nK1qaWm9PdyK+q5lQdo3g/2qcY8fQA/0DT+4aRmkbNF9W9TZknmDwG8kypjNZcvOVNN5oHRyuWP4/COv+eA5hKOVbFx2caBmC5+34tBBnUnOAhYvqWrIdE5K5xzAh1nSWgnIMg+RcNA95iOV5JtNtINWJBPEaAfAm/eUmZ6Rc3hcwhBxcKqbRtgo6speU5aD0wCruBrLK4e8L0s1Y9/xIlqN9gfJL7M/yf3RFPtrrJWk9y/7f+6ptkPZtn9KD1/97fQoUr0RoVX2sd7MVrxyS6gtFRA2CNFxZQG0CVRlXNnP3AJVndIwEb5qSBbQm3MuhJglyQ3Gkd7Qmt3MoI8cQeO2fr3XjPPB7ibYthILeb8ThszPa6d2vsxsiX//CTb7KLto9gGcRJEvQkmXX3TZZvcWQipcQDEKWVmOGKFeIPrlDQZDNkYv20fIojOEQsAULOLHoIsUmcFgcUfbclzN1S11T/eeYny4iD8FyOSyCv2P++71x/IUfxcx/r6/wtP9h1HZLmymQfoKiBAeq9P86MmPyCM5DrJR5rw0E+7Ujbtl+5m2P6ezw9IJiW8Vpy2GeWeOpcX/v3R1nn0r+fx2MzRI25ijeOzXU1DyqqQDHkmPumc2AxR7mWdev7PJJlv3HnNJLuOZTvH8bMeG6irMLGfgwMX5c1+Vdufc9s8oyPlt+J+3RK94ZiHFw/XtoqNNQ2xjg2x0lwt0HsZxtoGeMfC7Ir7mJ9CA5cV6e3HESwSPJx8D5mmZ9LLkSR+LnGqA7C8rUKIqjnGa7M+xq97n6cb7oy0P5oHN/PaL3O/3BpbZaLP/oCR7urNGsASbdgajBnx76DD7ucOxc0/owqSy7kVCSCP93YVTuVmFZ1qpJP7iWQmLAJJo6LvZZt++Ouamf1/P/4GPVZqGae/4/NviGf/yR//y3JRyzQe1N+09Otx8bKOAIjzkUt3AD54LOM+myG9dH36za7tbt19DSvXR/oijSmPH8qDtfCHvsbbNPqYNXsb6JaaA1wLUHA7enW+IzcJ/HsTgAFS5DHHZZK5Qmf6egV2SRJyj+TdWtDH/ve3xAKP9avyx7/KYd944/raEDmBj45t2ya0hopJar7MYSSelTD87imGwIjT5BQccEvE5lO6i0ub4YUIXE3E+H7Pm4bFERZx/vB7oQTQ0cnToPqKU0Q18E3UgRYoqJ0oaUIrzy1OpvKB83SNv9N8HFe6Xt+rOnnMUTCU2Ztx4t37jwg1XKC4A2l+iDg/fH1xp1LSwOwDVSVB++7wV0ajJcszblmutKgCdoRWixMZ6fSt4NF5O8eB5QKkAkM0Oe8XeFPuyI3EzwJCqprTl16yzkfb/uOTBIbZ55ef9S8OcAa+nOFn1WsfmutxQ5q6Kozgp3Dw9cmE52Gfy0lzhSceDCqL23SKXwZtjWuaRYpbnMIBohd9EqoZtlfuoEKPy7+Ll7OrxCTxEzxD4NupXxBxQ5yHz4Z6xcE6QOEFYPwWiDNwvYBnRFjxtEkI2P6FX+YtCFIkMZtHtCMoEO01YHCtnx6YyIbSKX6wbMzx0kjcFhVsPz6vcuvsds3ApKYte28Pqdy4s7RRSYff+vKoxAoOv5MOKO8d2gWvkDIcI8oXghNrw0B231wa07m4Cb3xLcCM+Y3nkCQHqtogNHC0B4BKWG05UIkt24MMgMz2z1PuGQZpRWd/r2U1zu7TqdbcLaPAwllpeFEj32v345pJ4Fo/g5TVwY1Jry9DKj49V2NA65gnHVcBXk76cg4yJ+3Pngu/p/G5eqzxG3qp/YebdG+t0yM2VKhjPvXLlv/sv/g1/B6f8xZKlzzACjIv/cS1hh/hYvRWtb3oI/6JK3x/0o/3QtbwC6Sx8lwFlRPVmmvzuh7jObvm4fubHjV8hUUfmGtQvMnv5RkMAoSN1JV5yicFAfdJuXkYQJqaCpm43G+Jghqo8pvdwqsZ/wrf4uJAJ0pG40VfyUN8MQX/hoja0amPHPnvmXuuw1G+RbN8INjzEVIaCyqosYMLBzncOck3aiQP+Td/5/46ibt/U1FbVrjBLiBQKyDaws4mjbUrbGf+xDdTTvniRLVnW4s4vLNQPNV13yDfUSvEZVOw3LziVS+7L/kgyQz26pavlsTP8UAbASJcSexZK3qGYLZ1kMGu8yQDw5zjK+RZyw4CwxewRK7sX/5+R6CNfUrIaz1dnIzw8HxXr+oqehf8RMxUpNEYDnht7zUft7FL9snvYYM71C7FslyrMV+yOKgJr5lkEjCdjso8Ci8sYxkX6CrUbuh861Xpkj50Hu4ZznMGQ/qikPG/KA44ycPnbve3kJ+6f48dzQXBrz/ahF3fFBlmXIcvRtR6VPxlYD8ZmtmDS3fQ5X/0rLvA7uz/ej0eDqWMJGn5TvwO3i2uiBbtcOICvbK475/P/v9+PZeZWbY48VfyPaTaGDulgFBs3Onpdh3mvIb1lLHDYs47vu3gyvsUjEXzpvlWE+9tBk1zdoT/4DR495BrwNyj/RJ6/B883dTNr/zp4dcaeicqLYVMyDcA3v1h/16IbCpymYneOI9/0784swM/627/l5ybZTiMEiN6v38Mq0/B5j3ihK4AU4vXhY1YtlBLTFWKXDpd5KhoTBrFKuxTe6eb5viZzC8XKsgff0wxhQX1OF+jl4Zw4Uo9FmU+1kQ70lusKHA6df8Gj838fbU7XZYjfL8rCey4goKTVdoqOr8frFkcm3Iycif+apGkz6FxEP+9K39alY6l/HA5X5a7Nc9P/wNn77JKmLtfSdKVdEHo5Yc9tL0s7YsTM6nZ1Lbq/jenKRwjyP/tO/6X9xqFxqf/qQCAfjcLTDEi1I8XlA66Cpfi76eH5DnsOW6q4K9qJTDIgqMziu4g7y0PEec/3EJGNOw7VOPu3YrI/e3k43/xcvOLvPI/7sR//AZ7gWCWlIlwkTxpqh4Szj0ev4WvPybunppXSf8qvdOD0rT+C65i/EXDQa788o+WPGqFOP1btsw6fYi3CuSjCwfzgd/1aKGfEkJNBkBWDNfVW+0ZDL/IY6ottnqLF9Y3/+OzFrEb4k6A1yF+Vxe8OmaMN7YvF4IL+eAi5/vI6vRzK0c0i1Rh7Pitk+Fth5e7eftPjk6HRxw656tYt+0h+J/D424bf5PeQnsVL5QEnGudycWbdDzRMwA3gHyqUwUoIwf+NvJRVKh9Ma3wcui0dv3lia+8kWjT8mMU02p5d9y5e5mUPhr4Gc90KY1E68xJPgmyn6foNsxhrsULWPEeA+Ir6D2qhmE4E/Da0kUEVJHLBnaErlGVNYmUKx08307+Ifez63nin1azqrCYeeNS7t2tjMNMNpbr+ah8d53jY5I/+OA3ucunTo6ivwhRr6Qz+tVpyytNN1PWxZPVuHrqDA9RA1yPlB6yjNa/rfxqaKvh1yAsA8h5B+BiZj00Zvg52Q/WmNd1Jtw3d2B59yI7DHy2RQir8p1z9dT0Y26FcysXfaAGmugrcZYEm2ya6bvvVtnklWD/8Hnpqo+gBybiR7MCbENOQNZYGY0u3fBuZ9r7YVKp3+1QjApyxSQkduy1raMH3T97uCtjWxqUFHAX1QXa4T7+8YNbitCKTaCkCLSi6ZZbQv+rt/8i9dkJaXlKj9zKJ4JeeSdLf9FFK6YMbxLtyvL12OLIcyGbL3BgLaZjcFZemmcrEGqXLEHIF6z9yDj3nnCWvgxB8OKJ2JFM3Rsuh2mN8aJubtdaQmWYROvZrNM/VZfmv4g12AzD6iAn+4b6bUmRyrtllkSyhBmFa9ca7ZEDJl59mpfdTM+34nBwiCH5yoanF45H+VLcPcgjDC+dNXmhqFdK2SdB8FXGwLf4J/5LvlMZT7EzfyrHfo63P5umWWBHyAZ3Zr1WlmwWzyM3Lz5DtT4mwP2DLOsf1bo34pQeR+3d7p2Qa6oswEbfGVHMR2+k0Ytl6dsuyIjpe3ZOYd+GUr3/vhGGWYrlQQur351bb27ei5U6VvFuQCrkVZZSynlZxi2kyzb1ktzHvgLaZET8xmVJBGDZCv5iqqKIxzmrhx2a5RMcjRMiaMtXa1WfVoy+jh1uGD4EHuksZaFtqxPJFLCR+hceA4HFPBpk2JORNv30cF+yBMRKLs/H/cP93p6t0gi2uXfq2+BUzvd0m278fsvoPiuDxwdo4x6VugHUwsmLmVgItzKM78Yw4gitrslgzBK3Q1M0lD1toh3rvSp2+Kv4glw3CIDH67ZLIA4uiCbkZDsRGyPt4gWQtcQe83KjAX+dv/z/uMGMxYGpPc4zogWf4o7ufIbKey+/dseYgkf4x6pzgWI4XcmFaItN9B82AFfKH6Hh5K391jbb7qPnzWVLgmdecHlo6YhftayzqFp/nPSuVgWT7eviPFi4cQgug6WYfeWjJ84iGFvmMDJCcwLgZWUNexW13mfuEjmnFunPRFpqKpo3dlYnFrvzOfL6wZn2jNS57q81I/tyqQrTMLXbOUE/6nwEeAodO39bqcNN+O9Wsf3t4jTDIQXl7un6IJ2wyMNZDNUtD2SOBWY8N+KUbPh3SHN70HUpjib7lKvXkv3ZsOQRadeDIYDB/1B30B5rig3kL7jgS5QTybSbvle437sihxIroGeo+MaTFv0KY6YhAxCcoAESr/pn+TWPN1b8yOLAvIb8CrkHn8i2tg4QxmdWUEzwsVy2rB+yCQX9wEbxtmR6OKF3zQiW7iG+1JAY3/JZpMzf/MLkUkLLq2xLpgIiu1Cm4LxML/8UYjpuyXXHXa6//u7gA776PcW50cg7n3EBNhi8HZPYsXQ9zlPzuv8IuBVOGFs7h5c8MhlMS+gJzTTzpHOJJIZ/MgQE3/mjJinmf58i8NUr6J1nLcHoCLprCLu8edXVmB+lkxk3qaX/aWdk+uT/62i6/p/RXHkrOzyKp1a/2wynAjPTjgf+e1vdHcUbe16I0bEV97izTXyhrvBltckvoPf4UUf0/RI//VVuQo65bIOnrkdRXSM3nQpHYstDmJMkFojnp9VmNAI2xtiKTu10+1HtP9TXikh5ggbn6N/cvekvoZF93unKq++MTjeO/D3Z7UJa/cQ+anQkrfNDOxhflB7E5KdcbZIAfgX14PT9w2feRY/LJQAezAEBXtW8m4v5ksjVJ4tAczzVFk7MuSczjEpDyqbVEpkGE8Ld3r054V7Ec9AeJF/sdVdjLagmPMsyfBrFRa9d/ufeZbZ+TFKlqo5WRkb//wC1GtwrMRaJbwp+Dvf+y6/D9cW9+2f+ZfmL1xv6+iPWSTkpDvzgUTa/4tr7Pqm+PALBIZV64y5ZiZsRvYhNr3C9A++OtzkfP+FMqcFz4fJKm3X4AmYRR+diNbmuXx7ZJ7z89ixrwhh713l2kAUQod/aqNZd1Ug1bR50834sWjvcNv3u91ZXh96C1deNrqVZx39wd3e3tBO1vOcr0M4AoOTOHg7hw6R6u+1n+muM7Nb58BWF9CrzSoUQ9rPF0DjtnRKYsYG4kI/9tzNHS5ofIOkFvlcTOvT2nvtRQ32ulqrisxZABeIcNNM6LkostHl9NHz+tZo7tjliYQvxu6t9YuQplRsD/FCoCJitjUntpl+lzYjoFQjRWpZYrgM4bgzNZiMIuCsV38Mk9aBg0LcJP3lwrD+9/749XMv0XMYksOPndAcKar+nOF7oBvM4BhGdJQsqJSuTOZsFmr/o38Z62mZj0JdJtyuP+rFZwu/ocVrpm50XgLTJavSfAjlNxeSpKAQgHFNJxIKzK2zawV6qkzPEmKPy48wlVZLL6VwQZJ8JVBD+11E+wi1Y/MVjuTBz6npuJp+hDfnyMW0Zgrz8JSqVGCCW9dTd0ZHdGcMjAsEWxc2AAZUXoymsnuQEQfkwG5VGIckkNq5GSvnHEwbvMk/szVB1KhupP2XAg8RQLy6J6fvCiACnl8yZ+6kG62rcljc6+JqxQCL3GbH3GugS49sndYtpKURAjGjSycg8P30r5jXl7f9xuD+OGp/Sc7lNsk6dJg0izI+jI7k45N6w1Sw5kpmn8vFizI5hWvEN8p0fTBNU1GaUlFW4j+xvvu1xjydb+ho4Zgm7eMT+8dBhv4RZqSLM6SkDfZIdNKbdbqYpr6N2u3JKzXzJUaE6+L4Ulhw/d8sfIQv6RnG43+7c39/zGoQXtNLM+StH87V7teF22r/Rb+649vAhC14jqsnSqWk9i/YtpUv5Rmxzl7jkFB4zcP+H1eRAs/bN5HO7DrkbPATXKGAlONLI7kif6pHm/TDKf/5TRPTY58tRk8oJwn4a0e4OMXa42WYt0igjgriVx/qaaOQZ6RM7g+G3jEHVoLvqYp1f/VLphSHe18HUkf/IZYXcPeJvmAd3CJ2dPZ+EaJqnQv95ZvlfyVdTp+mdV4PDM9bhdx6chnIdNhfjn3ANaYNScXakSfrze9cfqkzMmpfJxQP4dFY1H0CcWI0/IcEj7GKgm4YRih8tf/XiaX4Q2F0vTy0nb6oczeZPaIAgpx8ogBX5NvZMv89h2Alsqvrv/Wku/btNfqX8M0N6fzXYflLNYf8QNZdNF+K/9D0s93/WeK3lBvbeQ/bED/c4bf4XnmffU5asvFBvp7NpRSxMFCplFh1JwFXBuQ0u+LMx8luSa8gvDMfAbNn6d9X87LF8k7NtbBTEgOINy8dCELnxsj2Q1xPYPRR0ovtjM2zae8lv/szYwZTYQ2BZwYGu/a4hNNn0U71aJPZnbyv+Ov2jHPs3IQlNvoUFTsVn/AohxgZHWY7T3h8tgP1tTaPPKM0NHOY1+TcqZ8ngGE93Hm/jFcJ4j21Zj7roG7VBWG43WstoPl+jwmlCm42/evmlb6DH1ZF+Es0tIvOB0J2vf3+GY3AahPHv1dpi28joGOz0GhzgD3dfBbLRTiF1mh8J4jhNcEF6Immg90mIWEZtc8jMyDPuAaN7FccmR3boVlnBFD3wxh/82rEAKraNunngxpyFgLjQErFIAA'

    /** Set from /android/info: diagnostics stay inert unless debug is on. */
    let diagnosticsEnabled = false

    /** Fire-and-forget diagnostics; the host appends them to stream.log. */
    function reportDiag(payload) {
      if (!diagnosticsEnabled) return
      try {
        fetch('/android/diag', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        }).catch(() => {})
      } catch {
        // Diagnostics must never affect playback.
      }
    }

    /** HTTP fallback routes for operations carried by the panel WebSocket. */
    const OP_HTTP = {
      key: { url: '/android/key', method: 'POST' },
      tap: { url: TAP_URL, method: 'POST' },
      swipe: { url: SWIPE_URL, method: 'POST' },
      scroll: { url: SCROLL_URL, method: 'POST' },
      hold: { url: HOLD_URL, method: 'POST' },
      move: { url: MOVE_URL, method: 'POST' },
      release: { url: RELEASE_URL, method: 'POST' },
      drag: { url: DRAG_URL, method: 'POST' },
      wake: { url: WAKE_URL, method: 'POST' },
      text: { url: '/android/text', method: 'POST' },
      input: { url: '/android/input', method: 'POST' },
      'field.prepare': { url: '/android/field', method: 'POST' },
      'field.read': { url: '/android/field', method: 'GET' },
      'ime.get': { url: '/android/ime', method: 'GET' },
      'ime.set': { url: '/android/ime', method: 'POST' },
      'secure.get': { url: '/android/secure', method: 'GET' },
      'clipboard.read': { url: '/android/clipboard/read', method: 'POST' },
      'clipboard.write': { url: '/android/clipboard/write', method: 'POST' },
    }

    /**
     * Shared panel WebSocket: one connection for the mirror and virtual
     * keyboard overlays, with correlated requests and automatic reconnect.
     * Callers fall back to the original HTTP routes whenever it is not open.
     */
    const panelChannel = (() => {
      let socket = null
      let state = 'closed'
      let refs = 0
      let nextId = 1
      let reconnectAttempt = 0
      let reconnectTimer = null
      const pending = new Map()
      const stateListeners = new Set()
      const errorListeners = new Set()

      function setState(next) {
        if (state === next) return
        state = next
        for (const listener of stateListeners) {
          try { listener(state) } catch { /* listener errors never break the channel */ }
        }
      }

      function rejectPending(message) {
        const entries = [...pending.values()]
        pending.clear()
        for (const entry of entries) {
          if (entry.timer !== null) clearTimeout(entry.timer)
          const error = new Error(message)
          error.status = 503
          error.transport = true
          entry.reject(error)
        }
      }

      function handleMessage(raw) {
        let message
        try { message = JSON.parse(String(raw)) } catch { return }
        if (message === null || typeof message !== 'object') return
        if (typeof message.id === 'number' || typeof message.id === 'string') {
          const entry = pending.get(message.id)
          if (entry === undefined) return
          pending.delete(message.id)
          if (entry.timer !== null) clearTimeout(entry.timer)
          if (message.ok === false) {
            const text = typeof message.message === 'string' && message.message !== ''
              ? message.message
              : `WebSocket 错误 ${message.status ?? ''}`.trim()
            const error = new Error(text)
            error.status = typeof message.status === 'number' ? message.status : 500
            error.body = message
            entry.reject(error)
          } else {
            const { id: _id, ...payload } = message
            entry.resolve(payload)
          }
          return
        }
        if (typeof message.error === 'string' && message.error !== '') {
          for (const listener of errorListeners) {
            try { listener(message.error) } catch { /* ignore listener errors */ }
          }
        }
      }

      function scheduleReconnect() {
        if (reconnectTimer !== null || refs <= 0) return
        const delay = Math.min(WS_RECONNECT_MAX_MS, WS_RECONNECT_BASE_MS * (2 ** reconnectAttempt))
        reconnectAttempt += 1
        setState('connecting')
        reconnectTimer = setTimeout(() => {
          reconnectTimer = null
          if (refs > 0) openSocket()
        }, delay)
      }

      function openSocket() {
        if (socket !== null) return
        if (typeof WebSocket !== 'function') {
          setState('closed')
          return
        }
        let ws
        try {
          ws = new WebSocket(websocketUrl(PANEL_WS_PATH))
        } catch {
          scheduleReconnect()
          return
        }
        socket = ws
        setState('connecting')
        ws.onopen = () => {
          if (socket !== ws) return
          reconnectAttempt = 0
          setState('open')
        }
        ws.onmessage = (event) => {
          if (socket !== ws) return
          handleMessage(event.data)
        }
        ws.onerror = () => {
          // `onclose` rejects pending requests and schedules a reconnect.
        }
        ws.onclose = () => {
          if (socket !== ws) return
          socket = null
          rejectPending('面板 WebSocket 已断开')
          if (refs > 0) scheduleReconnect()
          else setState('closed')
        }
      }

      function retain() {
        refs += 1
        if (refs !== 1) return
        if (reconnectTimer !== null) {
          clearTimeout(reconnectTimer)
          reconnectTimer = null
        }
        if (socket === null) openSocket()
      }

      function release() {
        if (refs === 0) return
        refs -= 1
        if (refs !== 0) return
        if (reconnectTimer !== null) {
          clearTimeout(reconnectTimer)
          reconnectTimer = null
        }
        reconnectAttempt = 0
        const ws = socket
        socket = null
        rejectPending('面板 WebSocket 已关闭')
        if (ws !== null) {
          try { ws.close() } catch { /* ignore */ }
        }
        setState('closed')
      }

      function isOpen() {
        return socket !== null && typeof WebSocket === 'function' && socket.readyState === WebSocket.OPEN
      }

      function request(op, params = {}) {
        if (!isOpen()) {
          const error = new Error('面板 WebSocket 不可用')
          error.unsent = true
          error.transport = true
          return Promise.reject(error)
        }
        const id = nextId
        nextId += 1
        let message
        try {
          message = JSON.stringify({ id, op, params })
        } catch (error) {
          const failure = new Error(String(error?.message ?? error))
          failure.unsent = true
          return Promise.reject(failure)
        }
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            if (!pending.has(id)) return
            pending.delete(id)
            const error = new Error(`WebSocket 请求超时（${op}）`)
            error.status = 504
            error.transport = true
            reject(error)
          }, WS_REQUEST_TIMEOUT_MS)
          pending.set(id, { resolve, reject, timer })
          try {
            socket.send(message)
          } catch {
            pending.delete(id)
            clearTimeout(timer)
            const error = new Error('面板 WebSocket 发送失败')
            error.unsent = true
            error.transport = true
            reject(error)
          }
        })
      }

      function trySend(op, params = {}) {
        if (!isOpen()) return false
        try {
          socket.send(JSON.stringify({ op, params }))
          return true
        } catch {
          return false
        }
      }

      function subscribe(listener) {
        stateListeners.add(listener)
        return () => { stateListeners.delete(listener) }
      }

      function subscribeError(listener) {
        errorListeners.add(listener)
        return () => { errorListeners.delete(listener) }
      }

      return { retain, release, isOpen, request, trySend, subscribe, subscribeError }
    })()

    /** Original HTTP route used whenever the shared WebSocket is not open. */
    async function requestHttpOp(op, params = {}) {
      const spec = OP_HTTP[op]
      if (spec === undefined) throw new Error(`unsupported android operation "${String(op)}"`)
      const init = spec.method === 'GET'
        ? { cache: 'no-store' }
        : {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(params ?? {}),
          }
      const response = await fetch(spec.url, init)
      const data = await response.json().catch(() => ({}))
      if (!response.ok) {
        const text = typeof data.message === 'string' && data.message !== ''
          ? data.message
          : `HTTP ${response.status}`
        const error = new Error(text)
        error.status = response.status
        error.body = data
        throw error
      }
      return data
    }

    /**
     * Run one panel operation over the shared WebSocket, falling back to the
     * matching HTTP route when the socket is unavailable before sending.
     * Errors received after a frame was sent are never retried over HTTP
     * (duplicating a tap or key press would be worse than surfacing failure).
     */
    async function requestPanelOp(op, params = {}) {
      if (panelChannel.isOpen()) {
        try {
          return await panelChannel.request(op, params)
        } catch (error) {
          if (error?.unsent === true) return requestHttpOp(op, params)
          throw error
        }
      }
      return requestHttpOp(op, params)
    }

    // Single source of truth: the floating button anchor. The panel is placed
    // relative to it and, on collapse, the anchor is derived from the panel.
    const ANCHOR_POS_KEY = 'dsh-android-control-button-pos'

    /** Read a persisted {x, y} window position. */
    function readPosition(key) {
      try {
        const raw = window.localStorage.getItem(key)
        if (raw === null) return null
        const parsed = JSON.parse(raw)
        return Number.isFinite(parsed?.x) && Number.isFinite(parsed?.y) ? { x: parsed.x, y: parsed.y } : null
      } catch {
        return null
      }
    }

    /** Persist a dragged position. */
    function storePosition(key, position) {
      try {
        window.localStorage.setItem(key, JSON.stringify(position))
      } catch {
        // Private mode: the position simply does not survive a reload.
      }
    }

    /**
     * Height DSH Desktop reserves at the top of its Windows window for the
     * native caption row. The preload marks the root with data-windows-titlebar
     * and publishes the height in --dsh-windows-titlebar-height; native
     * fullscreen hides the row. Browsers and other platforms return zero, so
     * their floating geometry is unchanged.
     */
    function windowsCaptionInset() {
      const root = document.documentElement
      if (root === null || !root.hasAttribute('data-windows-titlebar') || root.hasAttribute('data-fullscreen')) return 0
      const height = Number.parseFloat(root.style.getPropertyValue('--dsh-windows-titlebar-height'))
      return Number.isFinite(height) && height > 0 ? height : 40
    }

    /** Keep a floating element fully inside the usable viewport. */
    function clampPosition(x, y, width, height) {
      const margin = 8
      const minTop = windowsCaptionInset() + margin
      const maxX = Math.max(margin, window.innerWidth - width - margin)
      const maxY = Math.max(minTop, window.innerHeight - height - margin)
      return {
        x: Math.min(Math.max(margin, x), maxX),
        y: Math.min(Math.max(minTop, y), maxY),
      }
    }

    /**
     * Keep the borderless mirror panel inside the usable viewport. The mirror
     * root only covers the phone view, so its right-edge rail is reserved
     * separately and can never slide off-screen when expanded or hovered.
     */
    function clampPanelPosition(x, y, width, height, reserveRight = 0) {
      const margin = 8
      const minTop = windowsCaptionInset() + margin
      const reserve = Number.isFinite(reserveRight) && reserveRight > 0 ? reserveRight : 0
      const maxX = Math.max(margin, window.innerWidth - width - reserve - margin)
      const maxY = Math.max(minTop, window.innerHeight - height - margin)
      return {
        x: Math.min(Math.max(margin, x), maxX),
        y: Math.min(Math.max(minTop, y), maxY),
      }
    }

    /**
     * Fixed placement for a pin popover anchored to a rail button: prefer the
     * left of the button (over the mirror), flip right when cramped, and clamp
     * both axes into the viewport below the Windows caption inset.
     * @param {{ left: number, right: number, top: number }} buttonRect
     * @returns {{ left: number, top: number }}
     */
    function railPopoverPosition(buttonRect, width, height) {
      const margin = 8
      const minTop = windowsCaptionInset() + margin
      const safeWidth = Math.max(1, Number(width) || 0)
      const safeHeight = Math.max(1, Number(height) || 0)
      const leftCandidate = buttonRect.left - safeWidth - RAIL_POPOVER_GAP
      const rawLeft = leftCandidate >= margin ? leftCandidate : buttonRect.right + RAIL_POPOVER_GAP
      const maxLeft = Math.max(margin, window.innerWidth - safeWidth - margin)
      const maxTop = Math.max(minTop, window.innerHeight - safeHeight - margin)
      return {
        left: Math.min(Math.max(margin, rawLeft), maxLeft),
        top: Math.min(Math.max(minTop, buttonRect.top), maxTop),
      }
    }

    /**
     * Place the panel next to the floating button: horizontal edge follows the
     * button's screen half, vertical side prefers the roomier side.
     * @returns {{ left: number, top: number }}
     */
    function panelRectForAnchor(anchor, width, height) {
      const margin = 8
      const gap = 10
      const size = 52
      const viewportWidth = window.innerWidth
      const viewportHeight = window.innerHeight
      const minTop = windowsCaptionInset() + margin
      const horizontal = anchor.x + size / 2 <= viewportWidth / 2 ? 'left' : 'right'
      const rawLeft = horizontal === 'left' ? anchor.x : anchor.x + size - width
      const left = Math.min(Math.max(margin, rawLeft), Math.max(margin, viewportWidth - width - margin))
      const spaceBelow = viewportHeight - (anchor.y + size) - gap - margin
      const spaceAbove = anchor.y - gap - minTop
      const below = spaceBelow >= height || spaceBelow >= spaceAbove
      const rawTop = below ? anchor.y + size + gap : anchor.y - gap - height
      const top = Math.min(Math.max(minTop, rawTop), Math.max(minTop, viewportHeight - height - margin))
      return { left, top }
    }

    /** Where the floating button lands when the panel collapses. */
    function anchorFromPanel(rect, previousAnchor, reserveRight = 0) {
      const margin = 8
      const gap = 10
      const size = 52
      const reserve = Number.isFinite(reserveRight) && reserveRight > 0 ? reserveRight : 0
      const footprintWidth = rect.width + reserve
      const horizontal = rect.left + footprintWidth / 2 <= window.innerWidth / 2 ? 'left' : 'right'
      const x = horizontal === 'left' ? rect.left : rect.left + footprintWidth - size
      const above = rect.top + rect.height / 2 < previousAnchor.y + size / 2
      const y = above ? rect.bottom + gap : rect.top - gap - size
      return clampPosition(x, y, size, size)
    }

    /** Fixed-position overrides for a dragged element ({} keeps the CSS default). */
    function floatingPosition(position, width, height) {
      if (position === null) return {}
      const next = clampPosition(position.x, position.y, width, height)
      return { left: next.x, top: next.y, right: 'auto', bottom: 'auto' }
    }

    /** Default spot for the details window: beside the mirror panel when it fits. */
    function detailsDefaultPosition(width, height, panelBounds) {
      const margin = 8
      const gap = 10
      if (panelBounds !== null && typeof panelBounds === 'object') {
        const minTop = windowsCaptionInset() + margin
        const y = Math.min(
          Math.max(minTop, panelBounds.top),
          Math.max(minTop, window.innerHeight - height - margin),
        )
        const left = panelBounds.left - width - gap
        if (left >= margin) return { x: left, y }
        const right = panelBounds.right + gap
        if (right + width <= window.innerWidth - margin) return { x: right, y }
      }
      return clampPosition(
        Math.round((window.innerWidth - width) / 2),
        Math.round((window.innerHeight - height) / 2),
        width,
        height,
      )
    }

    /** Decode a base64 string into bytes (used for the avcC description). */
    function base64ToBytes(text) {
      const binary = atob(text)
      const bytes = new Uint8Array(binary.length)
      for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
      return bytes
    }

    /** Convert an Annex-B access unit into the length-prefixed (AVCC) form. */
    function annexbToAvcc(payload) {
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
    function surfaceSize(element) {
      if (element.tagName === 'CANVAS') {
        return { width: element.width || 1, height: element.height || 1 }
      }
      return { width: element.naturalWidth || 1, height: element.naturalHeight || 1 }
    }

    /**
     * Map a pointer position to the source pixel under it. Both surfaces are
     * laid out at the frame's aspect ratio, so the element box is the content.
     */
    function elementPoint(event, element) {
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
    function makeTouchPrefix() {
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
    function wheelScrollDelta(event) {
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
    function concatBytes(left, right) {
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
    function takeJpeg(buffer) {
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

    const SCREENSHOT_URL_TTL_MS = 60_000

    function padNumber(value, length = 2) {
      return String(value).padStart(length, '0')
    }

    /** Local-time filename for a client-side mirror capture. */
    function screenshotFilename(now = new Date()) {
      const date = `${now.getFullYear()}${padNumber(now.getMonth() + 1)}${padNumber(now.getDate())}`
      const time = `${padNumber(now.getHours())}${padNumber(now.getMinutes())}${padNumber(now.getSeconds())}-${padNumber(now.getMilliseconds(), 3)}`
      return `android-screenshot-${date}-${time}.png`
    }

    /**
     * Copy a decoded image or canvas into a detached canvas at source
     * resolution, so later frames cannot change the captured picture.
     */
    function copyFrameToCanvas(source, width, height) {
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
    function snapshotImageBlob(blob) {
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

    function encodeCanvasPng(canvas) {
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

    function triggerBlobDownload(blob, filename) {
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
    const RECORDING_SUPPORTED = typeof window !== 'undefined'
      && typeof window.MediaRecorder === 'function'
      && typeof HTMLCanvasElement !== 'undefined'
      && typeof HTMLCanvasElement.prototype.captureStream === 'function'
    const RECORDING_FPS = 30
    const RECORDING_VIDEO_BPS = 8_000_000
    const RECORDING_AUDIO_BPS = 128_000
    const RECORDING_TIMESLICE_MS = 1000
    /**
     * Ordered MediaRecorder MIME candidates. Mainstream MP4 (H.264/AAC) is
     * preferred for playback compatibility; WebM (VP9/VP8 + Opus) is the
     * Chromium/Firefox fallback. Container-only entries are last resorts for
     * browsers that accept the container without codec parameters.
     */
    const RECORDING_FORMAT_CANDIDATES = [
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
    const RECORDING_STOP_REASON = {
      'source-changed': '画面源已变化',
      'panel-closed': '面板已收起',
      hidden: '页面已隐藏',
      secure: '检测到受保护画面',
      resized: '画面分辨率已变化',
      error: '录制器发生错误',
      unmount: '面板已关闭',
    }

    function recordingMimeSupported(mimeType) {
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
    function pickRecordingFormat(withAudio) {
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
    function recordingFormatInfo(mimeType, fallback = null) {
      const base = String(mimeType ?? '').split(';')[0].trim().toLowerCase()
      if (base === 'video/mp4') return { extension: 'mp4', container: 'MP4' }
      if (base === 'video/webm') return { extension: 'webm', container: 'WebM' }
      if (fallback !== null) return { extension: fallback.extension, container: fallback.container }
      return { extension: 'webm', container: 'WebM' }
    }

    /** Local-time filename for a client-side recording download. */
    function recordingFilename(extension, now = new Date()) {
      const date = `${now.getFullYear()}${padNumber(now.getMonth() + 1)}${padNumber(now.getDate())}`
      const time = `${padNumber(now.getHours())}${padNumber(now.getMinutes())}${padNumber(now.getSeconds())}-${padNumber(now.getMilliseconds(), 3)}`
      return `android-recording-${date}-${time}.${extension}`
    }

    function formatRecordingDuration(ms) {
      const total = Math.max(0, Math.floor(Math.max(0, ms) / 1000))
      const hours = Math.floor(total / 3600)
      const minutes = Math.floor((total % 3600) / 60)
      const seconds = total % 60
      return hours > 0
        ? `${hours}:${padNumber(minutes)}:${padNumber(seconds)}`
        : `${padNumber(minutes)}:${padNumber(seconds)}`
    }

    function formatRecordingSize(bytes) {
      if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
      if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
      return `${Math.max(1, Math.round(bytes / 1024))} KB`
    }

    /**
     * Branch the current audio playback graph into the recording without
     * changing what the speakers hear. Returns null when sound is unavailable.
     */
    function attachRecordingAudio(stream, context, gain) {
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

    function releaseRecordingAudioTap(tap) {
      if (tap === null || tap === undefined) return
      try { tap.gain.disconnect(tap.destination) } catch { /* already disconnected */ }
      try { tap.track.stop() } catch { /* already stopped */ }
    }

    /** Identify the stream session that produced a frame (not just its view). */
    function streamFrameKey(view, reload, codec, open, mode) {
      return view === VIEW.video
        ? `video|${open ? 1 : 0}|${mode}|${reload}|${codec}`
        : `image|${open ? 1 : 0}|${mode}|${reload}`
    }

    /**
     * Single stylesheet for every Web overlay. Semantic tokens fall back to
     * the host palette values (DSH light/dark aliases) so the panel follows
     * the active DSH theme instead of hard-coding a dark-only palette.
     */
    const PANEL_CSS = `
.dsh-android-ui {
  --ac-font: var(--dsw-font-family, system-ui, -apple-system, "Segoe UI", sans-serif);
  --ac-surface: var(--dsw-alias-bg-layer-2, #1c1f26);
  --ac-surface-raised: var(--dsw-alias-bg-layer-3, #23262f);
  --ac-control-bg: var(--dsw-alias-bg-module-platform, rgba(255, 255, 255, 0.06));
  --ac-hover: var(--dsw-alias-interactive-bg-hover, rgba(255, 255, 255, 0.08));
  --ac-border: var(--dsw-alias-border-l2, rgba(255, 255, 255, 0.12));
  --ac-border-strong: var(--dsw-alias-border-l3, rgba(255, 255, 255, 0.16));
  --ac-text: var(--dsw-alias-label-primary, #e8e8e8);
  --ac-text-secondary: var(--dsw-alias-label-secondary, #c8c8c8);
  --ac-text-tertiary: var(--dsw-alias-label-tertiary, #9aa0aa);
  --ac-accent: var(--dsw-alias-state-business-primary, #4176E6);
  --ac-accent-soft: color-mix(in srgb, var(--ac-accent) 18%, transparent);
  --ac-danger: var(--dsw-alias-state-error-primary, #fca5a5);
  --ac-warn: var(--dsw-alias-state-warn-label, #fcd34d);
  --ac-success: var(--dsw-alias-state-success-primary, #86efac);
  --ac-focus: var(--dsw-focus-ring-color, var(--ac-accent));
  --ac-shadow: var(--dsw-elevation-prominent, 0 12px 40px rgba(0, 0, 0, 0.45));
  --ac-shadow-tooltip: var(--dsw-elevation-panel, 0 8px 24px rgba(0, 0, 0, 0.45));
  --ac-radius-xs: var(--dsw-radius-xs, 4px);
  --ac-radius-sm: var(--dsw-radius-sm, 8px);
  --ac-radius-md: var(--dsw-radius-md, 12px);
  --ac-radius-lg: var(--dsw-radius-lg, 16px);
  --ac-font-caption: 11px;
  --ac-font-small: 12px;
  --ac-font-body: 13px;
  --ac-font-key: 10px;
  --ac-duration: var(--ds-transition-duration-fast, 0.1s);
  --ac-rail-duration: 0.16s;
  --ac-ease: var(--ds-ease-in-out, cubic-bezier(0.4, 0, 0.2, 1));
  color: var(--ac-text);
  font-family: var(--ac-font);
}
.dsh-android-card {
  position: fixed;
  right: 20px;
  bottom: 112px;
  box-sizing: border-box;
  max-height: calc(100vh - 16px);
  overflow-y: auto;
  padding: 10px;
  border: 1px solid var(--ac-border);
  border-radius: var(--ac-radius-lg);
  background: var(--ac-surface);
  color: var(--ac-text);
  box-shadow: var(--ac-shadow);
  pointer-events: auto;
  font-family: var(--ac-font);
  font-size: var(--ac-font-small);
  line-height: 1.5;
}
.dsh-android-card:focus { outline: none; }
.dsh-android-card.is-capturing { border-color: var(--ac-warn); }
.dsh-android-fab {
  position: fixed;
  right: 20px;
  bottom: 112px;
  width: 52px;
  height: 52px;
  box-sizing: border-box;
  padding: 0;
  border: 1px solid var(--ac-border-strong);
  border-radius: 50%;
  background: var(--ac-surface);
  color: var(--ac-text);
  box-shadow: var(--ac-shadow);
  display: flex;
  align-items: center;
  justify-content: center;
  overflow: hidden;
  pointer-events: auto;
  cursor: pointer;
  transition: border-color var(--ac-duration) var(--ac-ease), transform var(--ac-duration) var(--ac-ease);
}
.dsh-android-fab:hover { border-color: var(--ac-accent); }
.dsh-android-fab:active { transform: scale(0.97); }
.dsh-android-fab:focus-visible { outline: 2px solid var(--ac-focus); outline-offset: 2px; }
.dsh-android-iconbtn {
  width: 24px;
  height: 24px;
  flex: 0 0 auto;
  box-sizing: border-box;
  padding: 0;
  border: 0;
  border-radius: var(--ac-radius-sm);
  background: transparent;
  color: var(--ac-text-secondary);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  transition: background-color var(--ac-duration) var(--ac-ease), color var(--ac-duration) var(--ac-ease);
}
.dsh-android-iconbtn:hover:not(:disabled) { background: var(--ac-hover); color: var(--ac-text); }
.dsh-android-iconbtn:active:not(:disabled),
.dsh-android-iconbtn.is-active { background: var(--ac-accent-soft); color: var(--ac-accent); }
.dsh-android-iconbtn.is-recording,
.dsh-android-iconbtn.is-recording:hover:not(:disabled),
.dsh-android-iconbtn.is-recording:active:not(:disabled) {
  background: color-mix(in srgb, var(--ac-danger) 18%, transparent);
  color: var(--ac-danger);
}
.dsh-android-iconbtn:focus-visible { outline: 2px solid var(--ac-focus); outline-offset: 1px; }
.dsh-android-iconbtn:disabled { cursor: default; opacity: 0.45; }
/* Borderless ready-state mirror: no card, no title bar, no bottom toolbar.
   The phone view fills the root and the control rail sits behind it, centered
   on the right edge. The rail box spans 16px inside the screen (hidden behind
   the viewport) through 40px outside; geometry matches SIDEBAR_BUTTON_SIZE /
   SIDEBAR_HOVER_SLIDE / SIDEBAR_SLIDE / SIDEBAR_REACH in the script above. */
.dsh-android-panel {
  position: fixed;
  box-sizing: border-box;
  margin: 0;
  padding: 0;
  border: 0;
  /* Transparent surface: only the theme-aware shadow shows, rounded to match
     the viewport. The shadow paints below the rail buttons (children). */
  border-radius: var(--ac-radius-lg);
  background: transparent;
  box-shadow: var(--ac-shadow);
  color: var(--ac-text);
  font-family: var(--ac-font);
  font-size: var(--ac-font-small);
  line-height: 1.5;
  pointer-events: auto;
  overflow: visible;
}
.dsh-android-panel .dsh-android-viewport {
  z-index: 1;
  width: 100%;
  height: 100%;
  margin-top: 0;
  min-height: 0;
  border-radius: var(--ac-radius-lg);
}
.dsh-android-panel-rail {
  position: absolute;
  top: 0;
  bottom: 0;
  right: -40px;
  width: 56px;
  box-sizing: border-box;
  pointer-events: none;
}
.dsh-android-rail-top,
.dsh-android-rail-bottom,
.dsh-android-rail-collapse {
  position: absolute;
  left: 0;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 6px;
  pointer-events: none;
}
.dsh-android-rail-top { top: 10px; }
.dsh-android-rail-bottom { bottom: 28px; }
.dsh-android-rail-collapse {
  bottom: 28px;
  opacity: 0;
  visibility: hidden;
  transition: opacity var(--ac-rail-duration) var(--ac-ease), visibility 0s linear var(--ac-rail-duration);
}
.dsh-android-rail-list {
  position: absolute;
  top: 48px;
  bottom: 66px;
  left: 0;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 6px;
  width: 56px;
  box-sizing: border-box;
  overflow-x: hidden;
  overflow-y: auto;
  overscroll-behavior: contain;
  scrollbar-width: none;
  -ms-overflow-style: none;
  pointer-events: none;
  opacity: 0;
  visibility: hidden;
  transition: opacity var(--ac-rail-duration) var(--ac-ease), visibility 0s linear var(--ac-rail-duration);
}
.dsh-android-rail-list::-webkit-scrollbar { display: none; width: 0; height: 0; }
.dsh-android-rail-bottom {
  opacity: 1;
  visibility: visible;
  transition: opacity var(--ac-rail-duration) var(--ac-ease), visibility 0s linear 0s;
}
.dsh-android-panel-rail.is-expanded .dsh-android-rail-bottom {
  opacity: 0;
  visibility: hidden;
  transition: opacity var(--ac-rail-duration) var(--ac-ease), visibility 0s linear var(--ac-rail-duration);
}
.dsh-android-panel-rail.is-expanded .dsh-android-rail-collapse {
  opacity: 1;
  visibility: visible;
  transition: opacity var(--ac-rail-duration) var(--ac-ease), visibility 0s linear 0s;
}
.dsh-android-panel-rail.is-expanded .dsh-android-rail-list {
  opacity: 1;
  visibility: visible;
  transition: opacity var(--ac-rail-duration) var(--ac-ease), visibility 0s linear 0s;
}
.dsh-android-panel-rail .dsh-android-railbtn {
  flex: 0 0 auto;
  width: 32px;
  height: 32px;
  box-sizing: border-box;
  padding: 0;
  border: 1px solid var(--ac-border-strong);
  border-radius: 50%;
  background: var(--ac-surface);
  color: var(--ac-text-secondary);
  box-shadow: var(--ac-shadow-tooltip);
  pointer-events: auto;
  /* Only 40% covered by the viewport: rail left is -16px, so 3.2px puts the
     button left edge 12.8px inside the screen. Hover=16px and expanded=22px
     keep the full-reveal and 6px-padding positions unchanged. */
  transform: translateX(3.2px);
  transition: transform var(--ac-rail-duration) var(--ac-ease), background-color var(--ac-duration) var(--ac-ease), border-color var(--ac-duration) var(--ac-ease), color var(--ac-duration) var(--ac-ease);
}
.dsh-android-rail-list > .dsh-android-railbtn:first-child {
  /* Auto margin absorbs free space above the first item, so the expanded
     column hugs the collapse button when short; it becomes 0 and scrolls
     normally from the top when the list overflows. */
  margin-top: auto;
}
.dsh-android-panel-rail .dsh-android-railbtn:hover:not(:disabled),
.dsh-android-panel-rail .dsh-android-railbtn:focus-visible {
  transform: translateX(16px);
}
.dsh-android-panel-rail.is-expanded .dsh-android-railbtn,
.dsh-android-panel-rail.is-expanded .dsh-android-railbtn:hover:not(:disabled),
.dsh-android-panel-rail.is-expanded .dsh-android-railbtn:focus-visible {
  transform: translateX(22px);
}
.dsh-android-panel-rail .dsh-android-railbtn:focus-visible {
  outline-offset: -2px;
}
.dsh-android-panel-rail .dsh-android-railbtn:hover:not(:disabled) {
  background: var(--ac-surface-raised);
  color: var(--ac-text);
}
/* Highlighted (active/pressed) rail buttons keep an opaque tinted surface so
   the video underneath never shows through; active+hover stays highlighted. */
.dsh-android-panel-rail .dsh-android-railbtn.is-close:hover:not(:disabled) {
  border-color: var(--ac-danger);
  color: var(--ac-danger);
}
.dsh-android-panel-rail .dsh-android-railbtn:active:not(:disabled),
.dsh-android-panel-rail .dsh-android-railbtn.is-active,
.dsh-android-panel-rail .dsh-android-railbtn.is-active:hover:not(:disabled),
.dsh-android-panel-rail .dsh-android-railbtn.is-active:focus-visible {
  border-color: var(--ac-accent);
  background: color-mix(in srgb, var(--ac-accent) 18%, var(--ac-surface));
  color: var(--ac-accent);
}
.dsh-android-panel-rail .dsh-android-railbtn.is-recording,
.dsh-android-panel-rail .dsh-android-railbtn.is-recording:hover:not(:disabled),
.dsh-android-panel-rail .dsh-android-railbtn.is-recording:active:not(:disabled) {
  border-color: color-mix(in srgb, var(--ac-danger) 55%, var(--ac-border));
  background: color-mix(in srgb, var(--ac-danger) 18%, var(--ac-surface));
  color: var(--ac-danger);
}
.dsh-android-panel-inputbar {
  position: absolute;
  left: 8px;
  right: 28px;
  bottom: 8px;
  z-index: 4;
  box-sizing: border-box;
  padding: 6px;
  border: 1px solid var(--ac-border-strong);
  border-radius: var(--ac-radius-sm);
  background: color-mix(in srgb, var(--ac-surface) 88%, transparent);
  box-shadow: var(--ac-shadow-tooltip);
  -webkit-backdrop-filter: blur(10px);
  backdrop-filter: blur(10px);
  pointer-events: auto;
}
.dsh-android-messages {
  position: absolute;
  top: 8px;
  right: 8px;
  z-index: 72;
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 6px;
  box-sizing: border-box;
  max-width: calc(100% - 16px);
  max-height: calc(100% - 16px);
  overflow: hidden;
  pointer-events: none;
}
.dsh-android-message {
  display: flex;
  align-items: center;
  gap: 8px;
  box-sizing: border-box;
  max-width: 100%;
  padding: 8px 12px;
  border: 1px solid var(--ac-border-strong);
  border-radius: var(--ac-radius-sm);
  background: var(--ac-surface-raised);
  color: var(--ac-text);
  box-shadow: var(--ac-shadow-tooltip);
  font-size: var(--ac-font-small);
  line-height: 1.45;
  pointer-events: none;
  animation: dsh-android-message-in 0.18s ease-out;
}
.dsh-android-message.is-info {
  border-color: color-mix(in srgb, var(--ac-accent) 45%, var(--ac-border));
  background: color-mix(in srgb, var(--ac-accent) 8%, var(--ac-surface-raised));
}
.dsh-android-message.is-warning {
  border-color: color-mix(in srgb, var(--ac-warn) 55%, var(--ac-border));
  background: color-mix(in srgb, var(--ac-warn) 10%, var(--ac-surface-raised));
}
.dsh-android-message.is-error {
  border-color: color-mix(in srgb, var(--ac-danger) 60%, var(--ac-border));
  background: color-mix(in srgb, var(--ac-danger) 12%, var(--ac-surface-raised));
}
.dsh-android-message-icon { display: flex; flex: 0 0 auto; color: var(--ac-accent); }
.dsh-android-message.is-warning .dsh-android-message-icon { color: var(--ac-warn); }
.dsh-android-message.is-error .dsh-android-message-icon { color: var(--ac-danger); }
.dsh-android-message-text { min-width: 0; overflow-wrap: anywhere; }
@keyframes dsh-android-message-in {
  from { opacity: 0; transform: translateX(12px); }
  to { opacity: 1; transform: translateX(0); }
}
.dsh-android-island {
  position: absolute;
  top: 8px;
  left: 50%;
  z-index: 72;
  transform: translateX(-50%);
  display: inline-flex;
  align-items: center;
  gap: 7px;
  box-sizing: border-box;
  max-width: calc(100% - 16px);
  height: 30px;
  padding: 0 12px;
  border: 1px solid rgba(255, 255, 255, 0.14);
  border-radius: 999px;
  background: rgba(16, 16, 18, 0.88);
  color: #fff;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.35);
  font-family: var(--ac-font);
  font-size: var(--ac-font-small);
  font-variant-numeric: tabular-nums;
  line-height: 1;
  pointer-events: none;
  -webkit-backdrop-filter: blur(12px);
  backdrop-filter: blur(12px);
  animation: dsh-android-island-in 0.2s ease-out;
}
.dsh-android-island-icon { display: flex; color: #ff453a; }
.dsh-android-island-icon svg { fill: currentColor; }
.dsh-android-island-time { letter-spacing: 0.2px; }
@keyframes dsh-android-island-in {
  from { opacity: 0; transform: translate(-50%, -6px) scale(0.96); }
  to { opacity: 1; transform: translate(-50%, 0) scale(1); }
}
.dsh-android-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  min-height: 26px;
  box-sizing: border-box;
  padding: 4px 8px;
  border: 1px solid var(--ac-border);
  border-radius: var(--ac-radius-sm);
  background: var(--ac-control-bg);
  color: var(--ac-text-secondary);
  font-family: var(--ac-font);
  font-size: var(--ac-font-caption);
  line-height: 16px;
  cursor: pointer;
  user-select: none;
  white-space: nowrap;
  transition: background-color var(--ac-duration) var(--ac-ease), border-color var(--ac-duration) var(--ac-ease), color var(--ac-duration) var(--ac-ease);
}
.dsh-android-btn:hover:not(:disabled) { background: var(--ac-hover); border-color: var(--ac-border-strong); color: var(--ac-text); }
.dsh-android-btn:active:not(:disabled),
.dsh-android-btn.is-active { background: var(--ac-accent-soft); border-color: var(--ac-accent); color: var(--ac-accent); }
.dsh-android-btn:focus-visible { outline: 2px solid var(--ac-focus); outline-offset: 1px; }
.dsh-android-btn:disabled { cursor: default; opacity: 0.45; }
.dsh-android-btn.is-square {
  flex: 0 0 auto;
  width: 20px;
  height: 20px;
  min-height: 0;
  padding: 0;
  border-radius: var(--ac-radius-xs);
}
.dsh-android-btn.is-link {
  flex: 1 1 auto;
  justify-content: flex-start;
  min-height: 0;
  padding: 0;
  border-color: transparent;
  border-radius: var(--ac-radius-xs);
  background: transparent;
  color: var(--ac-text-tertiary);
  font-size: var(--ac-font-small);
  line-height: 1.5;
  text-align: left;
  white-space: normal;
}
.dsh-android-btn.is-link:hover:not(:disabled) { background: transparent; border-color: transparent; color: var(--ac-text); }
.dsh-android-btn.is-link:active:not(:disabled),
.dsh-android-btn.is-link.is-active,
.dsh-android-btn.is-link.is-accent { background: transparent; border-color: transparent; color: var(--ac-accent); }
.dsh-android-btn.is-row {
  display: flex;
  width: 100%;
  justify-content: flex-start;
  gap: 6px;
  background: transparent;
  text-align: left;
}
.dsh-android-btn.is-row:hover:not(:disabled):not(.is-active) { background: var(--ac-hover); }
.dsh-android-btn.is-row.is-active { background: var(--ac-accent-soft); }
.dsh-android-input {
  flex: 1;
  min-width: 0;
  box-sizing: border-box;
  padding: 4px 8px;
  border: 1px solid var(--ac-border-strong);
  border-radius: var(--ac-radius-sm);
  background: var(--ac-control-bg);
  color: var(--ac-text);
  font-family: var(--ac-font);
  font-size: var(--ac-font-small);
  line-height: 1.5;
  outline: none;
}
.dsh-android-input::placeholder { color: var(--ac-text-tertiary); }
.dsh-android-input:focus { border-color: var(--ac-accent); box-shadow: 0 0 0 2px var(--ac-accent-soft); }
.dsh-android-input:disabled { opacity: 0.65; cursor: default; }
.dsh-android-codec-select {
  flex: 1;
  min-width: 0;
  padding: 2px 6px;
  font-size: var(--ac-font-small);
  line-height: 1.5;
}
.dsh-android-key {
  margin: 1.5px;
  min-width: 0;
  height: 30px;
  padding: 0;
  box-sizing: border-box;
  border: 1px solid var(--ac-border);
  border-radius: var(--ac-radius-xs);
  outline: none;
  appearance: none;
  -webkit-appearance: none;
  -webkit-tap-highlight-color: transparent;
  background: var(--ac-control-bg);
  color: var(--ac-text-secondary);
  font-family: var(--ac-font);
  font-size: var(--ac-font-key);
  line-height: 1;
  cursor: pointer;
  user-select: none;
  overflow: hidden;
  white-space: nowrap;
  display: flex;
  align-items: center;
  justify-content: center;
  transition: background-color var(--ac-duration) var(--ac-ease), border-color var(--ac-duration) var(--ac-ease), color var(--ac-duration) var(--ac-ease);
}
.dsh-android-key.is-fn { background: var(--dsw-alias-bg-layer-1, #20252e); }
.dsh-android-key:hover { background: var(--ac-hover); color: var(--ac-text); }
.dsh-android-key:active,
.dsh-android-key.is-active { background: var(--ac-accent-soft); border-color: var(--ac-accent); color: var(--ac-accent); }
.dsh-android-key:focus,
.dsh-android-key:focus-visible { outline: none; box-shadow: none; }
.dsh-android-viewport {
  position: relative;
  margin-top: 8px;
  min-height: 120px;
  border-radius: var(--ac-radius-md);
  overflow: hidden;
  background: #000;
  display: flex;
  align-items: center;
  justify-content: center;
}
/* The resize grip anchors to the borderless panel root and sits above the
   viewport, flush with the bottom-right corner. The enlarged diagonal icon
   stays fixed dark with no chip/background and no hover recolor. The button
   itself is pointer-transparent: only its clipped lower-right half-triangle
   receives pointer input, so the rest of the rounded corner still passes taps
   to the phone. Keyboard focus keeps the normal focus-visible ring. */
.dsh-android-resize-handle {
  position: absolute;
  right: -2px;
  bottom: -2px;
  z-index: 3;
  display: inline-flex;
  align-items: flex-end;
  justify-content: flex-end;
  box-sizing: border-box;
  width: 18px;
  height: 18px;
  padding: 0 3px 3px 0;
  border: 0;
  background: transparent;
  color: #3b3b3b80;
  cursor: nwse-resize;
  touch-action: none;
  user-select: none;
  pointer-events: none;
}
.dsh-android-resize-handle .dsh-android-resize-icon {
  display: block;
  flex: 0 0 auto;
  width: 24px;
  height: 24px;
  pointer-events: none;
}
.dsh-android-resize-handle svg {
  display: block;
  width: 24px;
  height: 24px;
  pointer-events: none;
}
.dsh-android-resize-handle .dsh-android-resize-hit {
  position: absolute;
  inset: 0;
  display: block;
  clip-path: polygon(100% 0, 100% 100%, 0 100%);
  cursor: nwse-resize;
  touch-action: none;
  pointer-events: auto;
}
.dsh-android-resize-handle:focus-visible {
  outline: 2px solid var(--ac-focus);
  outline-offset: -2px;
}
/* Top-center floating drag bar. The transparent 96x20 strip is the hover /
   focus hit zone at the very top of the mirror (it intentionally intercepts
   pointer input there); the long, slim translucent pill sits above the edge,
   clipped by the strip, and slides down on hover, keyboard focus-visible, or
   while dragging. */
.dsh-android-panel-dragzone {
  position: absolute;
  top: 0;
  left: 50%;
  z-index: 4;
  display: flex;
  align-items: flex-start;
  justify-content: center;
  width: 96px;
  height: 20px;
  padding-top: 4px;
  box-sizing: border-box;
  overflow: hidden;
  transform: translateX(-50%);
  pointer-events: auto;
}
.dsh-android-panel-draghandle {
  display: block;
  flex: 0 0 auto;
  width: 80px;
  height: 8px;
  box-sizing: border-box;
  padding: 0;
  border: 1px solid rgba(255, 255, 255, 0.22);
  border-radius: 999px;
  background: rgba(18, 18, 20, 0.42);
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.28);
  -webkit-backdrop-filter: blur(8px);
  backdrop-filter: blur(8px);
  opacity: 0;
  transform: translateY(-20px);
  cursor: grab;
  touch-action: none;
  user-select: none;
  transition: transform var(--ac-rail-duration) var(--ac-ease), opacity var(--ac-rail-duration) var(--ac-ease);
}
.dsh-android-panel-dragzone:hover .dsh-android-panel-draghandle,
.dsh-android-panel-dragzone.is-dragging .dsh-android-panel-draghandle,
.dsh-android-panel-draghandle:focus-visible {
  opacity: 1;
  transform: translateY(0);
}
.dsh-android-panel-dragzone.is-dragging .dsh-android-panel-draghandle {
  cursor: grabbing;
}
.dsh-android-panel-draghandle:focus-visible {
  outline: 2px solid var(--ac-focus);
  outline-offset: -2px;
}
.dsh-android-tooltip,
.dsh-android-popup {
  position: absolute;
  top: calc(100% + 6px);
  right: 0;
  z-index: 5;
  box-sizing: border-box;
  border: 1px solid var(--ac-border-strong);
  border-radius: var(--ac-radius-sm);
  background: var(--ac-surface-raised);
  color: var(--ac-text);
  box-shadow: var(--ac-shadow-tooltip);
  font-family: var(--ac-font);
  font-size: var(--ac-font-caption);
  line-height: 1.5;
}
.dsh-android-tooltip {
  min-width: 150px;
  padding: 6px 8px;
  pointer-events: none;
  white-space: nowrap;
}
.dsh-android-popup {
  z-index: 6;
  max-height: 150px;
  overflow-y: auto;
  padding: 8px 10px;
  pointer-events: auto;
  white-space: normal;
}
.dsh-android-rail-popover {
  position: fixed;
  top: auto;
  right: auto;
  z-index: 8;
}
.dsh-android-popup.is-inputmode {
  position: fixed;
  top: auto;
  right: auto;
  bottom: auto;
  left: auto;
  z-index: 7;
  max-height: none;
  padding: 6px;
  display: flex;
  flex-direction: column;
  gap: 2px;
  overflow-x: hidden;
  overflow-y: auto;
}
.dsh-android-mode-item {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 1px;
  width: 100%;
  box-sizing: border-box;
  padding: 5px 6px;
  border: 0;
  border-radius: var(--ac-radius-xs);
  background: transparent;
  color: var(--ac-text);
  font-family: var(--ac-font);
  text-align: left;
  cursor: pointer;
  white-space: normal;
  transition: background-color var(--ac-duration) var(--ac-ease), color var(--ac-duration) var(--ac-ease);
}
.dsh-android-mode-item:hover { background: var(--ac-hover); }
.dsh-android-mode-item.is-active {
  background: var(--ac-accent-soft);
  color: var(--ac-accent);
}
.dsh-android-mode-item:focus-visible {
  outline: 2px solid var(--ac-focus);
  outline-offset: -2px;
}
.dsh-android-mode-name {
  font-size: var(--ac-font-caption);
  font-weight: 600;
  line-height: 1.4;
}
.dsh-android-mode-desc {
  color: var(--ac-text-tertiary);
  font-size: var(--ac-font-caption);
  line-height: 1.35;
}
.dsh-android-mode-item.is-active .dsh-android-mode-desc {
  color: inherit;
  opacity: 0.82;
}
.dsh-android-detail-row {
  display: flex;
  gap: 8px;
  padding: 2px 0;
  font-size: var(--ac-font-small);
  line-height: 1.5;
}
.dsh-android-detail-label { width: 64px; flex: none; color: var(--ac-text-tertiary); }
.dsh-android-clipboard-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 2px 0;
  font-size: var(--ac-font-small);
  line-height: 1.5;
}
.dsh-android-clipboard-row > span:first-child { flex: 1; min-width: 0; }
.dsh-android-clipboard-status {
  margin-top: 6px;
  padding: 5px 8px;
  border: 1px solid var(--ac-border);
  border-radius: var(--ac-radius-sm);
  background: var(--ac-hover);
  color: var(--ac-text-secondary);
  font-size: var(--ac-font-caption);
  line-height: 1.45;
}
.dsh-android-clipboard-status.is-active { border-color: var(--ac-accent); color: var(--ac-accent); }
.dsh-android-clipboard-note { margin-top: 4px; font-size: var(--ac-font-caption); line-height: 1.45; color: var(--ac-text-tertiary); }
.dsh-android-clipboard-section { margin-top: 8px; padding-top: 8px; border-top: 1px solid var(--ac-border); }
.dsh-android-clipboard-actions { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 6px; }
.dsh-android-clipboard-actions .dsh-android-btn { flex: 1 1 auto; justify-content: center; }
.dsh-android-clipboard-textarea {
  flex: none;
  display: block;
  width: 100%;
  min-height: 64px;
  max-height: 140px;
  margin-top: 6px;
  resize: vertical;
  box-sizing: border-box;
  font-family: var(--ac-font);
}
.dsh-android-files-bar {
  display: flex;
  align-items: center;
  gap: 4px;
  margin-top: 4px;
  min-width: 0;
}
.dsh-android-files-crumbs {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 1px;
  overflow-x: auto;
  white-space: nowrap;
  scrollbar-width: thin;
}
.dsh-android-files-crumb {
  flex: 0 0 auto !important;
  width: auto !important;
  min-height: 20px !important;
  padding: 1px 3px !important;
  font-size: var(--ac-font-caption) !important;
}
.dsh-android-files-root {
  flex: 0 1 112px;
  min-width: 78px;
  padding: 2px 4px;
  font-size: var(--ac-font-caption);
}
.dsh-android-files-list {
  margin-top: 6px;
  max-height: 210px;
  overflow-y: auto;
  border: 1px solid var(--ac-border);
  border-radius: var(--ac-radius-sm);
  background: var(--ac-control-bg);
  padding: 2px;
}
.dsh-android-file-row {
  display: flex;
  align-items: center;
  gap: 5px;
  min-height: 24px;
  padding: 2px 4px;
  border-radius: var(--ac-radius-xs);
  font-size: var(--ac-font-small);
  line-height: 1.4;
}
.dsh-android-file-row:hover { background: var(--ac-hover); }
.dsh-android-file-row.is-disabled { opacity: 0.5; }
.dsh-android-file-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dsh-android-file-meta { flex: none; color: var(--ac-text-tertiary); font-size: var(--ac-font-caption); }
.dsh-android-drop {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-top: 6px;
  padding: 7px 8px;
  border: 1px dashed var(--ac-border-strong);
  border-radius: var(--ac-radius-sm);
  color: var(--ac-text-secondary);
  font-size: var(--ac-font-caption);
  transition: border-color var(--ac-duration) var(--ac-ease), background-color var(--ac-duration) var(--ac-ease);
}
.dsh-android-drop.is-active { border-color: var(--ac-accent); background: var(--ac-accent-soft); color: var(--ac-text); }
.dsh-android-files-jobs { margin-top: 6px; max-height: 170px; overflow-y: auto; }
.dsh-android-job {
  margin-top: 4px;
  padding: 4px 6px;
  border: 1px solid var(--ac-border);
  border-radius: var(--ac-radius-xs);
  background: var(--ac-control-bg);
  font-size: var(--ac-font-caption);
}
.dsh-android-job-head { display: flex; align-items: center; gap: 4px; min-width: 0; }
.dsh-android-job-actions { display: flex; justify-content: flex-end; gap: 2px; margin-top: 2px; }
.dsh-android-job-actions .dsh-android-btn { flex: 0 0 auto; min-height: 18px; padding: 0 4px; font-size: var(--ac-font-caption); }
.dsh-android-job-status { flex: 0 1 auto; color: var(--ac-text-tertiary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 55%; }
.dsh-android-job-status.is-error { color: var(--ac-danger); white-space: normal; overflow: visible; }
.dsh-android-job-status.is-conflict { color: var(--ac-warn); }
.dsh-android-progress {
  position: relative;
  height: 3px;
  margin-top: 4px;
  border-radius: 2px;
  background: var(--ac-border);
  overflow: hidden;
}
.dsh-android-progress > div { height: 100%; background: var(--ac-accent); transition: width 80ms linear; }
.dsh-android-progress.is-indeterminate > div { width: 35%; animation: dsh-android-indeterminate 1.1s linear infinite; }
@keyframes dsh-android-indeterminate { from { transform: translateX(-110%); } to { transform: translateX(310%); } }
.dsh-android-secure {
  position: absolute;
  left: 6px;
  right: 6px;
  top: 50%;
  transform: translateY(-50%);
  padding: 7px 10px;
  border: 1px solid rgba(255, 255, 255, 0.18);
  border-radius: var(--ac-radius-md);
  background: rgba(0, 0, 0, 0.62);
  color: #f4f4f5;
  font-family: var(--ac-font);
  font-size: var(--ac-font-caption);
  line-height: 1.45;
  text-align: center;
  pointer-events: none;
}
.dsh-android-spinner { color: var(--ac-accent); transform-origin: center; animation: dsh-android-spin 0.9s linear infinite; }
.dsh-android-spinner circle { stroke: currentColor; }
.dsh-android-gesture-line { stroke: var(--ac-accent); }
.dsh-android-gesture-dot { fill: var(--ac-accent); }
.dsh-android-marker { border: 2px solid var(--ac-accent); border-radius: 50%; pointer-events: none; }
.dsh-android-touch-marker { border-style: dashed; pointer-events: none; }
.dsh-android-caption { font-size: var(--ac-font-caption); line-height: 1.45; color: var(--ac-text-tertiary); }
.dsh-android-warn { color: var(--ac-warn); }
.dsh-android-danger { color: var(--ac-danger); }
.dsh-android-success { color: var(--ac-success); }
.dsh-android-accent { color: var(--ac-accent); }
@keyframes dsh-android-spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) {
  .dsh-android-btn,
  .dsh-android-iconbtn,
  .dsh-android-fab,
  .dsh-android-key,
  .dsh-android-panel-rail .dsh-android-railbtn,
  .dsh-android-rail-list,
  .dsh-android-rail-bottom,
  .dsh-android-rail-collapse,
  .dsh-android-rail-top,
  .dsh-android-panel-draghandle {
    transition: none;
  }
  .dsh-android-fab:active { transform: none; }
  .dsh-android-spinner,
  .dsh-android-progress.is-indeterminate > div,
  .dsh-android-message,
  .dsh-android-island { animation: none; }
}
`

    /** Inject/update the shared stylesheet once per document. */
    function ensurePanelStyles() {
      if (typeof document === 'undefined' || typeof document.getElementById !== 'function') return
      let style = document.getElementById('dsh-android-panel-styles')
      if (style === null) {
        style = document.createElement('style')
        style.id = 'dsh-android-panel-styles'
        document.head.appendChild(style)
      }
      if (style.textContent !== PANEL_CSS) style.textContent = PANEL_CSS
    }

    function BrandIcon(props) {
      return h('img', {
        src: ICON_DATA_URL,
        alt: '',
        draggable: false,
        style: {
          width: props.size,
          height: props.size,
          display: 'block',
          borderRadius: props.size,
          pointerEvents: 'none',
        },
      })
    }

    /**
     * Single stroke-icon set for every panel, keyboard and details control
     * (Lucide path data, ISC): 24 viewBox, 2px stroke, round joins.
     */
    const UI_ICON_SHAPES = {
      'arrow-left': [
        ['path', { d: 'm12 19-7-7 7-7' }],
        ['path', { d: 'M19 12H5' }],
      ],
      home: [
        ['path', { d: 'M15 21v-8a1 1 0 0 0-1-1h-4a1 1 0 0 0-1 1v8' }],
        ['path', { d: 'M3 10a2 2 0 0 1 .709-1.528l7-5.999a2 2 0 0 1 2.582 0l7 5.999A2 2 0 0 1 21 10v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z' }],
      ],
      recents: [
        ['rect', { width: 12, height: 18, x: 10, y: 3, rx: 2 }],
        ['path', { d: 'M6 5v14' }],
        ['path', { d: 'M2 7v10' }],
      ],
      sun: [
        ['circle', { cx: 12, cy: 12, r: 4 }],
        ['path', { d: 'M12 2v2' }],
        ['path', { d: 'M12 20v2' }],
        ['path', { d: 'm4.93 4.93 1.41 1.41' }],
        ['path', { d: 'm17.66 17.66 1.41 1.41' }],
        ['path', { d: 'M2 12h2' }],
        ['path', { d: 'M20 12h2' }],
        ['path', { d: 'm6.34 17.66-1.41 1.41' }],
        ['path', { d: 'm19.07 4.93-1.41 1.41' }],
      ],
      refresh: [
        ['path', { d: 'M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8' }],
        ['path', { d: 'M21 3v5h-5' }],
      ],
      smartphone: [
        ['rect', { x: 6, y: 2, width: 12, height: 20, rx: 2.5 }],
        ['line', { x1: 10, y1: 18, x2: 14, y2: 18 }],
      ],
      info: [
        ['circle', { cx: 12, cy: 12, r: 10 }],
        ['path', { d: 'M12 16v-4' }],
        ['path', { d: 'M12 8h.01' }],
      ],
      warning: [
        ['path', { d: 'm21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3' }],
        ['path', { d: 'M12 9v4' }],
        ['path', { d: 'M12 17h.01' }],
      ],
      error: [
        ['circle', { cx: 12, cy: 12, r: 10 }],
        ['path', { d: 'm15 9-6 6' }],
        ['path', { d: 'm9 9 6 6' }],
      ],
      pointer: [
        ['path', { d: 'M4.037 4.688a.495.495 0 0 1 .651-.651l16 6.5a.5.5 0 0 1-.063.947l-6.124 1.58a2 2 0 0 0-1.438 1.435l-1.579 6.126a.5.5 0 0 1-.947.063z' }],
      ],
      video: [
        ['path', { d: 'm16 13 5.223 3.482a.5.5 0 0 0 .777-.416V7.87a.5.5 0 0 0-.752-.432L16 10.5' }],
        ['rect', { x: 2, y: 6, width: 14, height: 12, rx: 2 }],
      ],
      sound: [
        ['path', { d: 'M11 4.702a.705.705 0 0 0-1.203-.498L6.413 7.587A1.4 1.4 0 0 1 5.416 8H3a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2.416a1.4 1.4 0 0 1 .997.413l3.383 3.384A.705.705 0 0 0 11 19.298z' }],
        ['path', { d: 'M16 9a5 5 0 0 1 0 6' }],
        ['path', { d: 'M19.364 18.364a9 9 0 0 0 0-12.728' }],
      ],
      mute: [
        ['path', { d: 'M11 4.702a.705.705 0 0 0-1.203-.498L6.413 7.587A1.4 1.4 0 0 1 5.416 8H3a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2.416a1.4 1.4 0 0 1 .997.413l3.383 3.384A.705.705 0 0 0 11 19.298z' }],
        ['path', { d: 'm22 9-6 6' }],
        ['path', { d: 'm16 9 6 6' }],
      ],
      image: [
        ['rect', { width: 18, height: 18, x: 3, y: 3, rx: 2, ry: 2 }],
        ['circle', { cx: 9, cy: 9, r: 2 }],
        ['path', { d: 'm21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21' }],
      ],
      camera: [
        ['path', { d: 'M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3z' }],
        ['circle', { cx: 12, cy: 13, r: 3 }],
      ],
      record: [
        ['circle', { cx: 12, cy: 12, r: 7 }],
      ],
      stop: [
        ['rect', { x: 6, y: 6, width: 12, height: 12, rx: 2, fill: 'currentColor', stroke: 'none' }],
      ],
      details: [
        ['path', { d: 'M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z' }],
        ['path', { d: 'M14 2v4a2 2 0 0 0 2 2h4' }],
        ['path', { d: 'M10 9H8' }],
        ['path', { d: 'M16 13H8' }],
        ['path', { d: 'M16 17H8' }],
      ],
      keyboard: [
        ['rect', { x: 2, y: 5, width: 20, height: 14, rx: 2 }],
        ['path', { d: 'M6 9h.01M10 9h.01M14 9h.01M18 9h.01M6 13h12' }],
      ],
      type: [
        ['path', { d: 'M12 4v16' }],
        ['path', { d: 'M4 7V4h16v3' }],
        ['path', { d: 'M9 20h6' }],
      ],
      folder: [
        ['path', { d: 'M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z' }],
      ],
      clipboard: [
        ['rect', { width: 8, height: 4, x: 8, y: 2, rx: 1 }],
        ['path', { d: 'M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2' }],
        ['path', { d: 'M9 12h6' }],
        ['path', { d: 'M9 16h6' }],
      ],
      more: [
        ['circle', { cx: 5, cy: 12, r: 1.5, fill: 'currentColor', stroke: 'none' }],
        ['circle', { cx: 12, cy: 12, r: 1.5, fill: 'currentColor', stroke: 'none' }],
        ['circle', { cx: 19, cy: 12, r: 1.5, fill: 'currentColor', stroke: 'none' }],
      ],
      file: [
        ['path', { d: 'M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z' }],
        ['path', { d: 'M14 2v4a2 2 0 0 0 2 2h4' }],
      ],
      download: [
        ['path', { d: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4' }],
        ['path', { d: 'm7 10 5 5 5-5' }],
        ['path', { d: 'M12 15V3' }],
      ],
      upload: [
        ['path', { d: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4' }],
        ['path', { d: 'm17 8-5-5-5 5' }],
        ['path', { d: 'M12 3v12' }],
      ],
      x: [
        ['path', { d: 'M18 6 6 18' }],
        ['path', { d: 'm6 6 12 12' }],
      ],
      minus: [['path', { d: 'M5 12h14' }]],
      plus: [
        ['path', { d: 'M5 12h14' }],
        ['path', { d: 'M12 5v14' }],
      ],
      'chevron-left': [
        ['path', { d: 'm15 18-6-6 6-6' }],
      ],
      'chevron-right': [
        ['path', { d: 'm9 18 6-6-6-6' }],
      ],
    }

    function UiIcon(props) {
      const shapes = UI_ICON_SHAPES[props.name]
      if (shapes === undefined) return null
      const size = props.size ?? 14
      const common = {
        width: size,
        height: size,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 2,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        style: {
          width: size,
          height: size,
          display: 'block',
          flex: '0 0 auto',
        },
        'aria-hidden': true,
      }
      return h('svg', common, shapes.map(([tag, attrs], index) => h(tag, { key: index, ...attrs })))
    }

    /** Shared button primitive: default, `link`, `row` and `square` variants. */
    function Button(props) {
      const { active, disabled = false, variant = 'default', icon, label, children, className, style, ...rest } = props
      const classes = ['dsh-android-btn']
      if (variant !== 'default') classes.push(`is-${variant}`)
      if (active === true) classes.push('is-active')
      if (typeof className === 'string' && className !== '') classes.push(className)
      const content = children !== undefined
        ? (Array.isArray(children) ? children : [children])
        : [icon ?? null, label ?? null]
      return h('button', {
        type: 'button',
        disabled,
        'aria-pressed': active === undefined ? undefined : active === true,
        ...rest,
        className: classes.join(' '),
        style: { ...(style ?? {}) },
      }, ...content)
    }

    /** Title-bar icon button shared by the mirror, keyboard and details windows. */
    function IconButton(props) {
      const { name, size = 13, active, title, ariaLabel, style, disabled = false, className, buttonRef, ...rest } = props
      return h('button', {
        type: 'button',
        ref: buttonRef,
        title,
        'aria-label': ariaLabel ?? title,
        'aria-pressed': active === undefined ? undefined : active === true,
        disabled,
        ...rest,
        className: `dsh-android-iconbtn${active === true ? ' is-active' : ''}${typeof className === 'string' && className !== '' ? ` ${className}` : ''}`,
        style: { ...(style ?? {}) },
      }, h(UiIcon, { name, size }))
    }

    /** Floating window surface shared by the mirror, keyboard and details overlays. */
    function Card(props) {
      const { className, style, children, ...rest } = props
      const kids = Array.isArray(children) ? children : (children === undefined ? [] : [children])
      return h('div', {
        ...rest,
        className: `dsh-android-ui dsh-android-card${typeof className === 'string' && className !== '' ? ` ${className}` : ''}`,
        // Keep a tall window inside the usable viewport too: its top is held
        // below the Windows caption row, so its height cap must subtract that
        // inset from the bottom margin as well.
        style: { maxHeight: `calc(100vh - ${windowsCaptionInset() + 16}px)`, ...(style ?? {}) },
      }, ...kids)
    }

    /** Unicode code points, so a diff never splits a surrogate pair. */
    function codePoints(value) {
      return Array.from(String(value ?? ''))
    }

    /**
     * Minimal suffix edit for the compatibility path (when the phone field
     * cannot be read and the Host has no baseline). The normal path lets the
     * Host compute this from its last applied text.
     */
    function computeTextDelta(previous, next) {
      const before = codePoints(previous)
      const after = codePoints(next)
      const limit = Math.min(before.length, after.length)
      let common = 0
      while (common < limit && before[common] === after[common]) common += 1
      return { backspaces: before.length - common, text: after.slice(common).join('') }
    }

    const KEYBOARD_POS_KEY = 'dsh-android-control-keyboard-pos'
    const KEYBOARD_LAYOUT_KEY = 'dsh-android-control-keyboard-layout'

    function readStoredKeyboardLayout() {
      try {
        return window.localStorage.getItem(KEYBOARD_LAYOUT_KEY) === '84' ? '84' : '104'
      } catch {
        return '104'
      }
    }

    function storeKeyboardLayout(value) {
      try {
        window.localStorage.setItem(KEYBOARD_LAYOUT_KEY, value)
      } catch {
        // Private mode: keep the in-memory choice only.
      }
    }

    const LETTER_KEYCODES = {
      a: 29, b: 30, c: 31, d: 32, e: 33, f: 34, g: 35, h: 36, i: 37, j: 38,
      k: 39, l: 40, m: 41, n: 42, o: 43, p: 44, q: 45, r: 46, s: 47, t: 48,
      u: 49, v: 50, w: 51, x: 52, y: 53, z: 54,
    }
    const DIGIT_KEYCODES = { 0: 7, 1: 8, 2: 9, 3: 10, 4: 11, 5: 12, 6: 13, 7: 14, 8: 15, 9: 16 }

    function kbGap(width) {
      return { kind: 'gap', width }
    }

    function kbKey(label, code, options = {}) {
      return { kind: 'key', type: 'key', label, code, width: options.width ?? 1, ...options }
    }

    function kbChar(normal, shift, code, options = {}) {
      return {
        kind: 'key',
        type: 'char',
        normal,
        shift: shift ?? normal,
        label: options.label ?? normal,
        code,
        width: options.width ?? 1,
        ...options,
      }
    }

    function kbLetter(lower) {
      return kbChar(lower, lower.toUpperCase(), LETTER_KEYCODES[lower], { label: lower.toUpperCase() })
    }

    function kbDigit(digit, shift, options = {}) {
      return kbChar(String(digit), shift, DIGIT_KEYCODES[digit], options)
    }

    function kbBackspace(options = {}) {
      return { kind: 'key', type: 'backspace', label: options.label ?? '⌫', code: 67, width: options.width ?? 1, ...options }
    }

    function kbEnter(options = {}) {
      return { kind: 'key', type: 'enter', label: options.label ?? 'Enter', code: 66, width: options.width ?? 1, ...options }
    }

    function kbCaps() {
      return { kind: 'key', type: 'capslock', label: 'Caps', code: 115, width: 1.75 }
    }

    function kbModifier(modifier, label, width) {
      return { kind: 'key', type: 'modifier', modifier, label, width }
    }

    function kbF(number) {
      return kbKey(`F${number}`, 130 + number)
    }

    function kbNumpad(digit, width = 1, label = String(digit)) {
      return kbChar(String(digit), String(digit), 144 + digit, { width, label })
    }

    function buildKeyboardLayouts() {
      const letters101 = ['q', 'w', 'e', 'r', 't', 'y', 'u', 'i', 'o', 'p'].map(kbLetter)
      const letters84 = ['a', 's', 'd', 'f', 'g', 'h', 'j', 'k', 'l'].map(kbLetter)
      const lettersZ = ['z', 'x', 'c', 'v', 'b', 'n', 'm'].map(kbLetter)
      const numberKeys = [
        kbChar('`', '~', 68),
        kbDigit(1, '!'), kbDigit(2, '@'), kbDigit(3, '#'), kbDigit(4, '$'), kbDigit(5, '%'),
        kbDigit(6, '^'), kbDigit(7, '&'), kbDigit(8, '*'), kbDigit(9, '('), kbDigit(0, ')'),
        kbChar('-', '_', 69),
        kbChar('=', '+', 70),
      ]
      const functionKeys = Array.from({ length: 12 }, (_, index) => kbF(index + 1))
      const mainBottom104 = [
        kbModifier('ctrl', 'Ctrl', 1.25), kbModifier('meta', 'Win', 1.25), kbModifier('alt', 'Alt', 1.25),
        kbChar(' ', ' ', 62, { width: 6.25, label: '空格' }),
        kbModifier('alt', 'Alt', 1.25), kbModifier('meta', 'Win', 1.25), kbKey('Menu', 82, { width: 1.25 }), kbModifier('ctrl', 'Ctrl', 1.25),
      ]
      const mainBottom84 = [
        kbModifier('ctrl', 'Ctrl', 1.25), kbModifier('meta', 'Win', 1.25), kbModifier('alt', 'Alt', 1.25),
        kbChar(' ', ' ', 62, { width: 6.5, label: '空格' }),
        kbModifier('alt', 'Alt', 1.25), kbModifier('meta', 'Win', 1.25), kbModifier('ctrl', 'Ctrl', 1.25),
      ]
      const numpadRow1 = [
        kbKey('Num', 143), kbChar('/', '/', 154), kbChar('*', '*', 155), kbChar('-', '-', 156),
      ]
      const numpadRow2 = [kbNumpad(7), kbNumpad(8), kbNumpad(9), kbChar('+', '+', 157)]
      const numpadRow3 = [kbNumpad(4), kbNumpad(5), kbNumpad(6), kbGap(1)]
      const numpadRow4 = [kbNumpad(1), kbNumpad(2), kbNumpad(3), kbEnter({ label: '↵', width: 1 })]
      const numpadRow5 = [kbNumpad(0, 2), kbChar('.', '.', 158), kbGap(1)]

      const rows104 = [
        [
          kbKey('Esc', 111), kbGap(1), ...functionKeys.slice(0, 4), kbGap(0.5),
          ...functionKeys.slice(4, 8), kbGap(0.5), ...functionKeys.slice(8, 12), kbGap(0.25),
          kbKey('PrtSc', 120), kbKey('ScrLk', 116), kbKey('Pause', 121), kbGap(0.25), kbGap(4),
        ],
        [
          ...numberKeys, kbBackspace({ width: 2 }), kbGap(0.25),
          kbKey('Ins', 124), kbKey('Home', 122), kbKey('PgUp', 92), kbGap(0.25), ...numpadRow1,
        ],
        [
          kbKey('Tab', 61, { width: 1.5 }), ...letters101,
          kbChar('[', '{', 71), kbChar(']', '}', 72), kbChar('\\', '|', 73, { width: 1.5 }),
          kbGap(0.25), kbKey('Del', 112), kbKey('End', 123), kbKey('PgDn', 93), kbGap(0.25), ...numpadRow2,
        ],
        [
          kbCaps(), ...letters84, kbChar(';', ':', 74), kbChar("'", '"', 75), kbEnter({ width: 2.25 }),
          kbGap(0.25), kbGap(3), kbGap(0.25), ...numpadRow3,
        ],
        [
          kbModifier('shift', 'Shift', 2.25), ...lettersZ,
          kbChar(',', '<', 55), kbChar('.', '>', 56), kbChar('/', '?', 76),
          kbModifier('shift', 'Shift', 2.75), kbGap(0.25), kbGap(1), kbKey('↑', 19), kbGap(1),
          kbGap(0.25), ...numpadRow4,
        ],
        [
          ...mainBottom104, kbGap(0.25),
          kbKey('←', 21), kbKey('↓', 20), kbKey('→', 22), kbGap(0.25), ...numpadRow5,
        ],
      ]

      const rows84 = [
        [
          kbKey('Esc', 111), kbGap(0.5), ...functionKeys.slice(0, 4), kbGap(0.25),
          ...functionKeys.slice(4, 8), kbGap(0.25), ...functionKeys.slice(8, 12),
          kbGap(0.25), kbKey('PrtSc', 120), kbKey('Pause', 121), kbKey('Del', 112),
        ],
        [
          ...numberKeys, kbBackspace({ width: 2 }), kbGap(0.25),
          kbKey('Home', 122), kbKey('PgUp', 92),
        ],
        [
          kbKey('Tab', 61, { width: 1.5 }), ...letters101,
          kbChar('[', '{', 71), kbChar(']', '}', 72), kbChar('\\', '|', 73, { width: 1.5 }),
          kbGap(0.25), kbKey('End', 123), kbKey('PgDn', 93),
        ],
        [
          kbCaps(), ...letters84, kbChar(';', ':', 74), kbChar("'", '"', 75), kbEnter({ width: 2.25 }),
          kbGap(0.25), kbGap(2),
        ],
        [
          kbModifier('shift', 'Shift', 2.25), ...lettersZ,
          kbChar(',', '<', 55), kbChar('.', '>', 56), kbChar('/', '?', 76),
          kbModifier('shift', 'Shift', 2.75), kbGap(0.25), kbKey('↑', 19), kbGap(1),
        ],
        [
          ...mainBottom84, kbGap(0.25), kbKey('←', 21), kbKey('↓', 20), kbKey('→', 22),
        ],
      ]

      return {
        '104': {
          id: '104',
          label: '104键',
          units: 22.5,
          columns: 90,
          windowWidth: 760,
          rows: rows104,
        },
        '84': {
          id: '84',
          label: '84键',
          units: 17.25,
          columns: 69,
          windowWidth: 560,
          rows: rows84,
        },
      }
    }

    const KEYBOARD_LAYOUTS = buildKeyboardLayouts()

    /** Cross-window state bridge: input state stays in AndroidMirror. */
    const keyboardUi = {
      state: {
        keyboardOpen: false,
        inputOpen: false,
        inputValue: '',
        inputLoading: false,
        inputReady: false,
        inputError: '',
        imeState: null,
        mode: MODE.loading,
        status: '',
      },
      actions: {},
      listeners: new Set(),
      setState(patch) {
        let changed = false
        for (const key of Object.keys(patch)) {
          if (keyboardUi.state[key] !== patch[key]) {
            keyboardUi.state[key] = patch[key]
            changed = true
          }
        }
        if (changed) {
          for (const listener of keyboardUi.listeners) listener()
        }
      },
      subscribe(listener) {
        keyboardUi.listeners.add(listener)
        return () => { keyboardUi.listeners.delete(listener) }
      },
    }

    function useKeyboardUi() {
      const [, forceRender] = React.useState(0)
      React.useEffect(() => keyboardUi.subscribe(() => forceRender(value => value + 1)), [])
      return keyboardUi
    }

    const DETAILS_POS_KEY = 'dsh-android-control-details-pos'
    const DETAILS_WIDTH = 288

    /** Cross-window state bridge: panel data and actions for the details window. */
    const detailsUi = {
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

    function useDetailsUi() {
      const [, forceRender] = React.useState(0)
      React.useEffect(() => detailsUi.subscribe(() => forceRender(value => value + 1)), [])
      return detailsUi
    }

    const FILES_POS_KEY = 'dsh-android-control-files-pos'
    const FILES_WIDTH = 328
    const BLOB_DOWNLOAD_LIMIT = 256 * 1024 * 1024
    const FILES_LIST_URL = '/android/files/list'
    const FILES_UPLOAD_URL = '/android/files/upload'
    const FILES_DOWNLOAD_URL = '/android/files/download'

    /** Cross-window state bridge: file transfer window data and actions. */
    const filesUi = {
      state: {
        filesOpen: false,
        mode: MODE.loading,
        deviceLabel: '未连接',
        serial: null,
        panelBounds: null,
      },
      actions: {},
      listeners: new Set(),
      setState(patch) {
        let changed = false
        for (const key of Object.keys(patch)) {
          if (filesUi.state[key] !== patch[key]) {
            filesUi.state[key] = patch[key]
            changed = true
          }
        }
        if (changed) {
          for (const listener of filesUi.listeners) listener()
        }
      },
      subscribe(listener) {
        filesUi.listeners.add(listener)
        return () => { filesUi.listeners.delete(listener) }
      },
    }

    function useFilesUi() {
      const [, forceRender] = React.useState(0)
      React.useEffect(() => filesUi.subscribe(() => forceRender(value => value + 1)), [])
      return filesUi
    }

    /** Cross-window state bridge for the clipboard window and its background controller. */
    const clipboardUi = {
      state: {
        clipboardOpen: false,
        mode: MODE.loading,
        deviceLabel: '未连接',
        serial: null,
        panelBounds: null,
        silentOn: false,
        supported: false,
        supportReason: '',
        busy: false,
        phase: 'off',
        detail: '',
        lastSyncAt: 0,
        lastDirection: '',
      },
      actions: {},
      listeners: new Set(),
      setState(patch) {
        let changed = false
        for (const key of Object.keys(patch)) {
          if (clipboardUi.state[key] !== patch[key]) {
            clipboardUi.state[key] = patch[key]
            changed = true
          }
        }
        if (changed) {
          for (const listener of clipboardUi.listeners) listener()
        }
      },
      subscribe(listener) {
        clipboardUi.listeners.add(listener)
        return () => { clipboardUi.listeners.delete(listener) }
      },
    }

    function useClipboardUi() {
      const [, forceRender] = React.useState(0)
      React.useEffect(() => clipboardUi.subscribe(() => forceRender(value => value + 1)), [])
      return clipboardUi
    }

    function formatBytes(value) {
      const bytes = Number(value)
      if (!Number.isFinite(bytes) || bytes < 0) return '—'
      if (bytes < 1024) return `${bytes} B`
      const units = ['KB', 'MB', 'GB', 'TB']
      let size = bytes / 1024
      let index = 0
      while (size >= 1024 && index < units.length - 1) {
        size /= 1024
        index += 1
      }
      return `${size >= 100 ? Math.round(size) : size.toFixed(1)} ${units[index]}`
    }

    function formatFileTime(ms) {
      if (!Number.isFinite(ms) || ms <= 0) return ''
      const date = new Date(ms)
      const pad = value => String(value).padStart(2, '0')
      return `${date.getMonth() + 1}/${date.getDate()} ${pad(date.getHours())}:${pad(date.getMinutes())}`
    }

    function isAbortError(error) {
      return error?.name === 'AbortError' || error?.code === 'ABORTED' || error?.code === 'ERR_CANCELED'
    }

    async function readErrorResponse(response) {
      let body = {}
      try { body = await response.json() } catch { /* non-JSON error */ }
      const error = new Error(typeof body.message === 'string' && body.message !== '' ? body.message : `请求失败（HTTP ${response.status}）`)
      error.code = body.code
      error.status = response.status
      return error
    }

    function InputBarView(props) {
      const inputRef = React.useRef(null)
      const composingRef = React.useRef(false)
      React.useEffect(() => {
        const input = inputRef.current
        if (input === null || composingRef.current) return
        if (input.value !== props.value) input.value = props.value
      }, [props.value])
      return h('div', { style: { display: 'flex', gap: 6, marginTop: props.overlay === true ? 0 : 8, alignItems: 'center' } },
        h('input', {
          type: 'text',
          ref: inputRef,
          defaultValue: props.value,
          autoFocus: props.autoFocus === true,
          spellCheck: false,
          disabled: props.loading || !props.ready,
          placeholder: props.loading
            ? '正在读取手机输入框…'
            : props.error
              ? props.error
              : !props.ready
                ? '未检测到可编辑输入框'
                : props.imeState !== null && props.imeState.editable === true
                  ? '输入框已就绪，键入即同步…'
                  : '输入框已同步，键入即更新手机…',
          onChange: (event) => {
            // Let the browser own the IME composition text until it commits;
            // overwriting a controlled value mid-composition can commit the
            // pinyin letters as literal text ("nihao你好").
            if (composingRef.current) return
            props.onChange(event.target.value)
          },
          onCompositionStart: (event) => {
            composingRef.current = true
            if (typeof props.onCompositionStart === 'function') props.onCompositionStart(event)
          },
          onCompositionEnd: (event) => {
            composingRef.current = false
            const next = event.currentTarget.value
            if (typeof props.onCompositionEnd === 'function') props.onCompositionEnd(next)
            else props.onChange(next)
          },
          onKeyDown: props.onKeyDown,
          className: 'dsh-android-input',
        }),
        h(Button, {
          label: '确认',
          title: '发送到手机并回车',
          onClick: props.onSubmit,
        }),
        h(Button, {
          icon: h(UiIcon, { name: 'x', size: 12 }),
          title: '关闭输入',
          'aria-label': '关闭输入',
          onClick: props.onClose,
        }),
      )
    }

    /**
     * Physical keyboard mapping for capture mode. `event.code` is layout
     * independent and maps to Android keycodes (US ANSI positions).
     */
    const CAPTURE_KEY_MAP = (() => {
      const map = {
        Backquote: 68, Minus: 69, Equal: 70, BracketLeft: 71, BracketRight: 72,
        Backslash: 73, Semicolon: 74, Quote: 75, Comma: 55, Period: 56, Slash: 76,
        Space: 62, Escape: 111, Tab: 61, Backspace: 67, Enter: 66, Insert: 124,
        Delete: 112, Home: 122, End: 123, PageUp: 92, PageDown: 93,
        ArrowUp: 19, ArrowDown: 20, ArrowLeft: 21, ArrowRight: 22,
        PrintScreen: 120, ScrollLock: 116, Pause: 121, ContextMenu: 82,
        NumpadEnter: 66,
      }
      'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('').forEach((letter, index) => {
        map[`Key${letter}`] = 29 + index
      })
      '123456789'.split('').forEach((digit, index) => {
        map[`Digit${digit}`] = 8 + index
      })
      map.Digit0 = 7
      for (let number = 1; number <= 12; number += 1) map[`F${number}`] = 130 + number
      return map
    })()
    /** Numpad digits map to [NumLock-on keycode, NumLock-off keycode]. */
    const CAPTURE_NUMPAD_DIGITS = {
      Numpad0: [7, 124],
      Numpad1: [8, 123],
      Numpad2: [9, 20],
      Numpad3: [10, 93],
      Numpad4: [11, 21],
      Numpad5: [12, null],
      Numpad6: [13, 22],
      Numpad7: [14, 122],
      Numpad8: [15, 19],
      Numpad9: [16, 92],
      NumpadDecimal: [56, 112],
    }
    const CAPTURE_NUMPAD_OPS = {
      NumpadDivide: { keycode: 76 },
      NumpadMultiply: { keycode: 15, shift: true },
      NumpadSubtract: { keycode: 69 },
      NumpadAdd: { keycode: 70, shift: true },
      NumpadComma: { keycode: 55 },
      NumpadEnter: { keycode: 66 },
    }
    /** Layout keycode -> physical event codes, used to highlight virtual keys. */
    const CAPTURE_HIGHLIGHT_CODES = {
      ...CAPTURE_KEY_MAP,
      Numpad0: 144, Numpad1: 145, Numpad2: 146, Numpad3: 147, Numpad4: 148,
      Numpad5: 149, Numpad6: 150, Numpad7: 151, Numpad8: 152, Numpad9: 153,
      NumpadDivide: 154, NumpadMultiply: 155, NumpadSubtract: 156,
      NumpadAdd: 157, NumpadDecimal: 158, NumpadComma: 159,
      NumpadEnter: 66,
    }
    const CAPTURE_CODES_BY_KEYCODE = (() => {
      const map = new Map()
      for (const [code, keycode] of Object.entries(CAPTURE_HIGHLIGHT_CODES)) {
        const list = map.get(keycode) ?? []
        list.push(code)
        map.set(keycode, list)
      }
      return map
    })()
    const CAPTURE_MODIFIER_CODES = new Set([
      'ShiftLeft', 'ShiftRight', 'ControlLeft', 'ControlRight',
      'AltLeft', 'AltRight', 'MetaLeft', 'MetaRight', 'CapsLock', 'NumLock',
    ])
    const CAPTURE_MODIFIER_CODES_BY_KIND = {
      shift: ['ShiftLeft', 'ShiftRight'],
      ctrl: ['ControlLeft', 'ControlRight'],
      alt: ['AltLeft', 'AltRight'],
      meta: ['MetaLeft', 'MetaRight'],
    }

    function captureKeyFor(code, numLock) {
      const digit = CAPTURE_NUMPAD_DIGITS[code]
      if (digit !== undefined) {
        const keycode = digit[numLock ? 0 : 1]
        return keycode === null ? null : { keycode }
      }
      if (CAPTURE_NUMPAD_OPS[code] !== undefined) return CAPTURE_NUMPAD_OPS[code]
      const keycode = CAPTURE_KEY_MAP[code]
      return keycode === undefined ? null : { keycode }
    }

    function unlockKeyboardQuietly() {
      const keyboard = typeof navigator !== 'undefined' ? navigator.keyboard : undefined
      if (keyboard === undefined || typeof keyboard.unlock !== 'function') return
      try {
        const result = keyboard.unlock()
        if (result && typeof result.catch === 'function') result.catch(() => {})
      } catch {
        // Keyboard lock is best-effort; the capture surface keeps working.
      }
    }

    function AndroidKeyboard() {
      const ui = useKeyboardUi()
      const state = ui.state
      const actions = ui.actions
      const [layoutId, setLayoutId] = React.useState(readStoredKeyboardLayout)
      const layout = KEYBOARD_LAYOUTS[layoutId] ?? KEYBOARD_LAYOUTS['104']
      const [position, setPosition] = React.useState(() => readPosition(KEYBOARD_POS_KEY))
      const [mods, setMods] = React.useState({ shift: false, caps: false, ctrl: false, alt: false, meta: false })
      const [captureActive, setCaptureActive] = React.useState(false)
      const [capturePressed, setCapturePressed] = React.useState(() => new Set())
      const [captureTransport, setCaptureTransport] = React.useState('http')
      const [captureError, setCaptureError] = React.useState('')
      const [captureLock, setCaptureLock] = React.useState({ mode: 'off', message: '' })
      const [, setViewportTick] = React.useState(0)
      const windowRef = React.useRef(null)
      const dragRef = React.useRef(null)
      const captureActiveRef = React.useRef(false)
      const captureWasInputOpenRef = React.useRef(false)
      const captureQueueRef = React.useRef(Promise.resolve())
      const keyboardLockGenerationRef = React.useRef(0)
      const exitCaptureRef = React.useRef(null)
      const enqueueCaptureRef = React.useRef(null)
      const actionsRef = React.useRef(actions)
      actionsRef.current = actions

      React.useEffect(() => {
        const onResize = () => setViewportTick(value => value + 1)
        window.addEventListener('resize', onResize)
        return () => window.removeEventListener('resize', onResize)
      }, [])

      React.useEffect(() => {
        if (!state.keyboardOpen) {
          setMods({ shift: false, caps: false, ctrl: false, alt: false, meta: false })
          dragRef.current = null
          if (captureActiveRef.current) {
            captureActiveRef.current = false
            setCaptureActive(false)
            setCapturePressed(new Set())
            setCaptureTransport('http')
            setCaptureError('')
            keyboardLockGenerationRef.current += 1
            setCaptureLock({ mode: 'off', message: '' })
            captureWasInputOpenRef.current = false
          }
        }
      }, [state.keyboardOpen])

      React.useEffect(() => {
        if (!state.keyboardOpen) return undefined
        panelChannel.retain()
        return () => panelChannel.release()
      }, [state.keyboardOpen])

      React.useEffect(() => {
        if (!captureActive || !state.keyboardOpen) return undefined
        const root = windowRef.current
        if (!root || typeof root.focus !== 'function') return undefined
        const schedule = typeof requestAnimationFrame === 'function'
          ? requestAnimationFrame
          : callback => setTimeout(callback, 0)
        const cancel = typeof cancelAnimationFrame === 'function'
          ? cancelAnimationFrame
          : clearTimeout
        const handle = schedule(() => {
          if (captureActiveRef.current) {
            try { root.focus({ preventScroll: true }) } catch { root.focus() }
          }
        })
        return () => cancel(handle)
      }, [captureActive, state.keyboardOpen])

      React.useEffect(() => {
        if (!captureActive || !state.keyboardOpen) return undefined
        setCaptureTransport(panelChannel.isOpen() ? 'websocket' : 'http')
        const unsubscribeState = panelChannel.subscribe(() => {
          const open = panelChannel.isOpen()
          setCaptureTransport(open ? 'websocket' : 'http')
          if (open) setCaptureError('')
        })
        const unsubscribeError = panelChannel.subscribeError((message) => {
          setCaptureError(message)
        })
        return () => {
          unsubscribeState()
          unsubscribeError()
        }
      }, [captureActive, state.keyboardOpen])

      React.useEffect(() => {
        if (!captureActive || !state.keyboardOpen) return undefined
        return () => {
          keyboardLockGenerationRef.current += 1
          unlockKeyboardQuietly()
        }
      }, [captureActive, state.keyboardOpen])

      React.useEffect(() => {
        if (!captureActive || !state.keyboardOpen) return undefined
        const root = windowRef.current
        const addPressed = (code) => {
          setCapturePressed((previous) => {
            if (previous.has(code)) return previous
            const next = new Set(previous)
            next.add(code)
            return next
          })
        }
        const removePressed = (code) => {
          setCapturePressed((previous) => {
            if (!previous.has(code)) return previous
            const next = new Set(previous)
            next.delete(code)
            return next
          })
        }
        const stopEvent = (event) => {
          event.preventDefault()
          if (typeof event.stopImmediatePropagation === 'function') event.stopImmediatePropagation()
          event.stopPropagation()
        }
        const onKeyDown = (event) => {
          stopEvent(event)
          const code = event.code
          if (typeof code !== 'string' || code === '') return
          addPressed(code)
          if (CAPTURE_MODIFIER_CODES.has(code)) return
          const getModifier = typeof event.getModifierState === 'function'
            ? name => event.getModifierState(name) === true
            : () => false
          const numLock = getModifier('NumLock')
          const resolved = captureKeyFor(code, numLock)
          if (resolved === null) return
          const caps = getModifier('CapsLock')
          const commandModifier = event.ctrlKey === true || event.altKey === true || event.metaKey === true
          let shift = event.shiftKey === true
          // CapsLock affects ordinary letter input, but must not turn Ctrl+C
          // into Ctrl+Shift+C when the user only means the terminal interrupt.
          if (!commandModifier && /^Key[A-Z]$/.test(code)) {
            shift = (event.shiftKey === true) !== caps
          }
          if (resolved.shift === true) shift = true
          const modifiers = []
          if (shift) modifiers.push('shift')
          if (event.ctrlKey === true) modifiers.push('ctrl')
          if (event.altKey === true) modifiers.push('alt')
          if (event.metaKey === true) modifiers.push('meta')
          if (typeof enqueueCaptureRef.current === 'function') {
            enqueueCaptureRef.current(resolved.keycode, modifiers)
          }
        }
        const onKeyUp = (event) => {
          stopEvent(event)
          const code = event.code
          if (typeof code !== 'string' || code === '') return
          removePressed(code)
        }
        const onPointerDown = (event) => {
          const target = event.target
          if (root && target && typeof root.contains === 'function' && root.contains(target)) return
          if (typeof exitCaptureRef.current === 'function') exitCaptureRef.current(true)
        }
        const onWindowBlur = () => {
          if (typeof exitCaptureRef.current === 'function') exitCaptureRef.current(true)
        }
        const onVisibilityChange = () => {
          if (document.visibilityState === 'hidden' && typeof exitCaptureRef.current === 'function') {
            exitCaptureRef.current(true)
          }
        }
        window.addEventListener('keydown', onKeyDown, true)
        window.addEventListener('keyup', onKeyUp, true)
        window.addEventListener('pointerdown', onPointerDown, true)
        window.addEventListener('blur', onWindowBlur)
        document.addEventListener('visibilitychange', onVisibilityChange)
        return () => {
          window.removeEventListener('keydown', onKeyDown, true)
          window.removeEventListener('keyup', onKeyUp, true)
          window.removeEventListener('pointerdown', onPointerDown, true)
          window.removeEventListener('blur', onWindowBlur)
          document.removeEventListener('visibilitychange', onVisibilityChange)
        }
      }, [captureActive, state.keyboardOpen])

      if (!state.keyboardOpen) return null

      const width = Math.min(layout.windowWidth, Math.max(280, window.innerWidth - 16))
      const defaultPosition = {
        x: Math.max(8, Math.round((window.innerWidth - width) / 2)),
        y: Math.max(8, window.innerHeight - 470),
      }
      const effectivePosition = position ?? defaultPosition
      const setLayout = (nextId) => {
        setLayoutId(nextId)
        storeKeyboardLayout(nextId)
      }

      const activeModifiers = () => {
        const list = []
        if (mods.shift) list.push('shift')
        if (mods.ctrl) list.push('ctrl')
        if (mods.alt) list.push('alt')
        if (mods.meta) list.push('meta')
        return list
      }
      const clearOneShotModifiers = () => {
        setMods(previous => ({ ...previous, shift: false, ctrl: false, alt: false, meta: false }))
      }
      const enqueueCaptureHttp = (keycode, modifiers = [], repeat = 1) => {
        const currentActions = actionsRef.current
        if (!currentActions || typeof currentActions.sendKey !== 'function') return
        captureQueueRef.current = captureQueueRef.current
          .catch(() => {})
          .then(() => currentActions.sendKey(keycode, modifiers, repeat, { silent: true }))
          .catch(() => {})
      }
      const sendCaptureKey = (keycode, modifiers = [], repeat = 1) => {
        if (captureActiveRef.current && panelChannel.trySend('key', { keycode, modifiers, repeat })) return
        enqueueCaptureHttp(keycode, modifiers, repeat)
      }
      enqueueCaptureRef.current = sendCaptureKey
      const disableCapture = (restoreInput = true) => {
        if (!captureActiveRef.current) return
        captureActiveRef.current = false
        setCaptureActive(false)
        setCapturePressed(new Set())
        setCaptureTransport('http')
        setCaptureError('')
        keyboardLockGenerationRef.current += 1
        setCaptureLock({ mode: 'off', message: '' })
        unlockKeyboardQuietly()
        const shouldRestore = restoreInput && captureWasInputOpenRef.current && state.keyboardOpen
        captureWasInputOpenRef.current = false
        if (shouldRestore && typeof actions.openInputBar === 'function') actions.openInputBar(true)
      }
      exitCaptureRef.current = disableCapture
      const enableCapture = () => {
        if (captureActiveRef.current) return
        captureWasInputOpenRef.current = state.inputOpen === true
        if (state.inputOpen && typeof actions.closeInputBar === 'function') actions.closeInputBar()
        captureActiveRef.current = true
        setCaptureActive(true)
        setCapturePressed(new Set())
        setCaptureTransport(panelChannel.isOpen() ? 'websocket' : 'http')
        setCaptureError('')
        setMods({ shift: false, caps: false, ctrl: false, alt: false, meta: false })
        keyboardLockGenerationRef.current += 1
        const lockGeneration = keyboardLockGenerationRef.current
        const keyboard = typeof navigator !== 'undefined' ? navigator.keyboard : undefined
        if (keyboard === undefined || typeof keyboard.lock !== 'function') {
          setCaptureLock({
            mode: 'unsupported',
            message: '当前浏览器不支持键盘锁定（navigator.keyboard.lock 不可用），仅基础捕获生效',
          })
        } else {
          setCaptureLock({ mode: 'pending', message: '正在请求键盘锁定（完整捕获）…' })
          let lockPromise = null
          try {
            lockPromise = keyboard.lock()
          } catch (error) {
            setCaptureLock({
              mode: 'failed',
              message: `键盘锁定失败：${error?.message ?? error}（仅基础捕获生效）`,
            })
          }
          if (lockPromise && typeof lockPromise.then === 'function') {
            lockPromise.then(() => {
              if (lockGeneration !== keyboardLockGenerationRef.current || !captureActiveRef.current) {
                unlockKeyboardQuietly()
                return
              }
              setCaptureLock({ mode: 'locked', message: '完整捕获已启用（Keyboard Lock）' })
            }).catch((error) => {
              if (lockGeneration !== keyboardLockGenerationRef.current) return
              setCaptureLock({
                mode: 'failed',
                message: `键盘锁定不可用：${error?.message ?? error}（仅基础捕获生效）`,
              })
            })
          }
        }
      }
      const handleKeyDef = (event, keyDef) => {
        event.preventDefault()
        if (event.currentTarget && typeof event.currentTarget.blur === 'function') {
          event.currentTarget.blur()
        }
        if (actions === null || typeof actions.sendKey !== 'function') return
        if (keyDef.type === 'modifier') {
          setMods(previous => ({ ...previous, [keyDef.modifier]: !previous[keyDef.modifier] }))
          return
        }
        if (keyDef.type === 'capslock') {
          setMods(previous => ({ ...previous, caps: !previous.caps }))
          return
        }
        const modifiers = activeModifiers()
        if (keyDef.type === 'char') {
          if (modifiers.some(name => name !== 'shift')) {
            actions.sendKey(keyDef.code, modifiers)
            clearOneShotModifiers()
            return
          }
          let character = mods.shift ? keyDef.shift : keyDef.normal
          if (mods.caps && /^[a-z]$/i.test(keyDef.normal)) {
            character = mods.shift ? keyDef.normal.toLowerCase() : keyDef.normal.toUpperCase()
          }
          actions.typeChar(character, keyDef.code)
          if (mods.shift) clearOneShotModifiers()
          return
        }
        if (keyDef.type === 'backspace') {
          actions.backspace(modifiers)
          clearOneShotModifiers()
          return
        }
        if (keyDef.type === 'enter') {
          actions.enter(modifiers)
          clearOneShotModifiers()
          return
        }
        actions.sendKey(keyDef.code, modifiers)
        clearOneShotModifiers()
      }
      const displayLabelFor = (keyDef) => {
        const shiftActive = captureActive
          ? (capturePressed.has('ShiftLeft') || capturePressed.has('ShiftRight'))
          : mods.shift
        if (keyDef.type === 'char' && shiftActive && keyDef.shift !== keyDef.normal && !/^[a-z]$/i.test(keyDef.normal)) {
          return keyDef.shift
        }
        return keyDef.label ?? keyDef.normal
      }
      const pressToolbarKey = (keycode) => {
        if (!actions || typeof actions.sendKey !== 'function') return
        actions.sendKey(keycode, activeModifiers())
        clearOneShotModifiers()
      }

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
        const height = windowRef.current?.offsetHeight ?? 380
        const next = clampPosition(event.clientX - drag.offsetX, event.clientY - drag.offsetY, width, height)
        drag.moved = true
        setPosition(next)
      }
      const onHeaderPointerUp = (event) => {
        const drag = dragRef.current
        if (drag === null || drag.pointerId !== event.pointerId) return
        dragRef.current = null
        if (drag.moved) {
          const height = windowRef.current?.offsetHeight ?? 380
          const rect = windowRef.current?.getBoundingClientRect()
          if (rect) storePosition(KEYBOARD_POS_KEY, clampPosition(rect.left, rect.top, width, height))
        }
      }

      const inputBar = state.inputOpen && state.mode === MODE.ready && !captureActive
        ? h(InputBarView, {
          value: state.inputValue,
          loading: state.inputLoading,
          ready: state.inputReady,
          error: state.inputError,
          imeState: state.imeState,
          onChange: actions.setInputText,
          onCompositionStart: actions.compositionStart,
          onCompositionEnd: actions.compositionEnd,
          onKeyDown: actions.inputKeyDown,
          onSubmit: actions.submitInput,
          onClose: actions.closeInputBar,
          autoFocus: true,
        })
        : null

      return h(Card, {
        ref: windowRef,
        tabIndex: -1,
        className: captureActive ? 'is-capturing' : undefined,
        style: {
          zIndex: Z_INDEX.keyboard,
          width,
          ...floatingPosition(effectivePosition, width, 380),
        },
      },
        h('div', {
          style: {
            display: 'flex',
            alignItems: 'center',
            gap: 6,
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
          h('span', { style: { fontWeight: 600, flex: 1 } }, '虚拟键盘'),
          h(Button, {
            label: '104键',
            active: layout.id === '104',
            onClick: () => setLayout('104'),
            title: '104键标准布局（含数字小键盘）',
          }),
          h(Button, {
            label: '84键',
            active: layout.id === '84',
            onClick: () => setLayout('84'),
            title: '84键标准布局（无数字小键盘）',
          }),
          h(IconButton, {
            name: 'x',
            title: '关闭虚拟键盘',
            ariaLabel: '关闭虚拟键盘',
            onClick: () => actions.closeKeyboardWindow && actions.closeKeyboardWindow(),
          }),
        ),
        inputBar,
        h('div', { style: { display: 'flex', gap: 6, alignItems: 'center', marginTop: 8 } },
          h(Button, {
            label: '返回',
            icon: h(UiIcon, { name: 'arrow-left' }),
            title: '手机返回键',
            onClick: () => pressToolbarKey(4),
          }),
          h(Button, {
            label: '主页',
            icon: h(UiIcon, { name: 'home' }),
            title: '手机 Home 键',
            onClick: () => pressToolbarKey(3),
          }),
          h(Button, {
            label: '最近',
            icon: h(UiIcon, { name: 'recents' }),
            title: '手机最近任务键',
            onClick: () => pressToolbarKey(187),
          }),
          h('span', { style: { flex: 1 } }),
          h(Button, {
            label: '输入框',
            active: state.inputOpen,
            disabled: captureActive,
            title: captureActive
              ? '捕获模式下已禁用输入框'
              : state.inputOpen ? '隐藏输入框' : '显示输入框',
            onClick: () => {
              if (captureActive) return
              if (!actions.openInputBar) return
              if (state.inputOpen) actions.closeInputBar && actions.closeInputBar()
              else actions.openInputBar(true)
            },
          }),
          h(Button, {
            label: captureActive ? '捕获中' : '捕获',
            active: captureActive,
            title: captureActive
              ? '关闭键盘捕获'
              : '捕获电脑键盘输入，直接发送到手机（Termux 等）',
            onClick: () => {
              if (captureActiveRef.current) disableCapture(true)
              else enableCapture()
            },
          }),
        ),
        captureActive
          ? h('div', { className: 'dsh-android-caption dsh-android-warn', style: { marginTop: 6, minHeight: 14 } },
            `键盘捕获中 · ${captureTransport === 'websocket' ? 'WebSocket' : 'HTTP'}${captureLock.mode === 'locked' ? ' · 完整捕获' : ''}：按键直接发送到手机（点击「捕获中」退出）`)
          : state.status
            ? h('div', { className: 'dsh-android-caption', style: { marginTop: 6, minHeight: 14 } }, state.status)
            : null,
        captureActive && /失败/.test(state.status)
          ? h('div', { className: 'dsh-android-caption dsh-android-danger', style: { marginTop: 2 } }, state.status)
          : null,
        captureActive && captureError !== ''
          ? h('div', { className: 'dsh-android-caption dsh-android-danger', style: { marginTop: 2 } }, `按键失败：${captureError}`)
          : null,
        captureActive && captureLock.message !== ''
          ? h('div', {
            className: `dsh-android-caption ${captureLock.mode === 'locked'
              ? 'dsh-android-success'
              : captureLock.mode === 'pending' ? 'dsh-android-accent' : 'dsh-android-danger'}`,
            style: { marginTop: 2 },
          }, captureLock.message)
          : null,
        h('div', { style: { marginTop: (captureActive || state.status) ? 2 : 8 } },
          layout.rows.map((row, rowIndex) => h('div', {
            key: `row-${layout.id}-${rowIndex}`,
            style: {
              display: 'grid',
              gridTemplateColumns: `repeat(${layout.columns}, minmax(0, 1fr))`,
              marginBottom: 2,
            },
          }, row.map((item, itemIndex) => {
            if (item.kind === 'gap') {
              return h('div', {
                key: `gap-${rowIndex}-${itemIndex}`,
                style: { gridColumn: `span ${Math.round(item.width * 4)}` },
              })
            }
            const active = captureActive
              ? (item.type === 'modifier'
                ? (CAPTURE_MODIFIER_CODES_BY_KIND[item.modifier] ?? []).some(code => capturePressed.has(code))
                : item.type === 'capslock'
                  ? capturePressed.has('CapsLock')
                  : item.type === 'key' && item.code === 143
                    ? capturePressed.has('NumLock')
                    : (CAPTURE_CODES_BY_KEYCODE.get(item.code) ?? []).some(code => capturePressed.has(code)))
              : ((item.type === 'modifier' && mods[item.modifier] === true)
                || (item.type === 'capslock' && mods.caps === true))
            const isFunctionKey = item.type === 'key' && !item.label.startsWith('F')
            const isFn = isFunctionKey || item.type === 'capslock' || item.type === 'modifier'
            const style = {
              gridColumn: `span ${Math.round(item.width * 4)}`,
              fontSize: item.width >= 2 ? 9 : 10,
            }
            return h('button', {
              key: `key-${rowIndex}-${itemIndex}`,
              className: `dsh-android-key${isFn ? ' is-fn' : ''}${active ? ' is-active' : ''}`,
              type: 'button',
              tabIndex: -1,
              title: item.label ?? item.normal,
              'aria-label': item.label ?? item.normal,
              'aria-pressed': item.type === 'modifier' || item.type === 'capslock' ? active : undefined,
              onMouseDown: event => event.preventDefault(),
              onFocus: event => event.currentTarget.blur(),
              onClick: event => handleKeyDef(event, item),
              style,
            }, displayLabelFor(item))
          }))),
        ),
      )
    }

    /** Capability check for automatic clipboard access (manual actions still have textarea fallbacks). */
    function clipboardAutoSupport() {
      if (window.isSecureContext !== true) {
        return { supported: false, reason: '自动同步需要 HTTPS 或 localhost 安全上下文' }
      }
      if (typeof navigator.clipboard?.readText !== 'function' || typeof navigator.clipboard?.writeText !== 'function') {
        return { supported: false, reason: '当前浏览器未提供异步剪贴板 API' }
      }
      if (typeof globalThis.crypto?.subtle?.digest !== 'function') {
        return { supported: false, reason: '当前页面无法安全摘要剪贴板内容' }
      }
      return { supported: true, reason: '' }
    }

    function clipboardApiUsable() {
      return window.isSecureContext === true
        && typeof navigator.clipboard?.readText === 'function'
        && typeof navigator.clipboard?.writeText === 'function'
    }

    async function digestClipboardText(text) {
      const bytes = new TextEncoder().encode(text)
      const hash = await globalThis.crypto.subtle.digest('SHA-256', bytes)
      return Array.from(new Uint8Array(hash), value => value.toString(16).padStart(2, '0')).join('')
    }

    function clipboardErrorCode(error) {
      if (typeof error?.body?.code === 'string') return error.body.code
      if (typeof error?.code === 'string') return error.code
      return ''
    }

    function clipboardErrorName(error) {
      return typeof error?.name === 'string' ? error.name : ''
    }

    function clipboardActionError(error, fallback) {
      const name = clipboardErrorName(error)
      if (name === 'NotAllowedError' || name === 'SecurityError') {
        return '浏览器未允许访问剪贴板，请检查站点权限'
      }
      if (typeof error?.message === 'string' && error.message !== '') return error.message
      return fallback
    }

    /**
     * Explicitly invoked from the "enable silent sync" click. It may trigger a
     * browser permission prompt once, and the read value is discarded: it is
     * only a permission check and never a transfer.
     */
    async function prepareAutoClipboardAccess() {
      const support = clipboardAutoSupport()
      if (!support.supported) throw new Error(support.reason)
      const permissionState = async (name) => {
        try {
          if (typeof navigator.permissions?.query !== 'function') return 'unknown'
          return (await navigator.permissions.query({ name })).state
        } catch {
          return 'unknown'
        }
      }
      const readState = await permissionState('clipboard-read')
      if (readState === 'denied') throw new Error('浏览器已拒绝读取剪贴板，请检查站点权限')
      const writeState = await permissionState('clipboard-write')
      if (writeState === 'denied') throw new Error('浏览器已拒绝写入剪贴板，请检查站点权限')
      if (readState !== 'granted') {
        // Running inside the enabling click lets Chromium prompt once.
        await navigator.clipboard.readText()
      }
    }

    /**
     * Browser-only synchronization state machine.
     *
     * Automatic access is limited to a "gesture window" (epoch): a new epoch
     * is only started by a trusted page gesture while the switch is on. The
     * phone is polled only inside that window. Ending an epoch clears the
     * baseline; the first phone observation of the next epoch is never
     * written to the browser, and only fresh copy events are sent to the
     * phone, so content changed while paused is never drained on resume.
     */
    class ClipboardSyncController {
      constructor(deps) {
        this.deps = deps
        this.enabled = false
        this.available = false
        this.serial = null
        this.epoch = null
        this.epochSeq = 0
        this.pollTimer = null
        this.expiryTimer = null
        this.chain = Promise.resolve()
        this.primed = false
        this.phoneDigest = null
        /** Fresh page copies waiting to be read; phone polls must not overwrite them meanwhile. */
        this.copyPending = 0
        this.lastGestureAt = Number.NEGATIVE_INFINITY
        this.view = { phase: 'off', detail: '', lastSyncAt: 0, lastDirection: '' }
      }

      _now() {
        return this.deps.now()
      }

      _emit(patch) {
        this.view = { ...this.view, ...patch }
        this.deps.onState({ ...this.view })
      }

      _phase(phase, detail = '') {
        if (this.view.phase === phase && this.view.detail === detail) return
        this._emit({ phase, detail })
      }

      _foreground() {
        try { return this.deps.isForeground() === true } catch { return false }
      }

      _activation() {
        try { return this.deps.isActivationActive() !== false } catch { return false }
      }

      _withinWindow() {
        return this._now() - this.lastGestureAt < GESTURE_WINDOW_MS
      }

      _clearTimers() {
        if (this.pollTimer !== null) {
          this.deps.clearTimeout(this.pollTimer)
          this.pollTimer = null
        }
        if (this.expiryTimer !== null) {
          this.deps.clearTimeout(this.expiryTimer)
          this.expiryTimer = null
        }
      }

      _stopEpoch(phase, detail) {
        this.epoch = null
        this._clearTimers()
        this.primed = false
        this.phoneDigest = null
        this.copyPending = 0
        if (this.enabled) this._phase(phase, detail)
      }

      _inactiveDetail() {
        if (!this._foreground()) return '页面不在前台，等待新的页面手势'
        if (!this._withinWindow() || !this._activation()) return '手势已过期，等待新的页面手势'
        if (!this.available || this.serial === null) return '镜像未连接'
        return ''
      }

      _canAuto(epoch) {
        return this.enabled && this.epoch === epoch && this.available && this.serial !== null
          && this._foreground() && this._withinWindow() && this._activation()
      }

      _syncErrorDetail(error) {
        const code = clipboardErrorCode(error)
        if (code === 'no_session' || code === 'clipboard_unavailable') return '镜像控制通道不可用，等待新的页面手势'
        if (code === 'device_changed') return '手机已切换，等待新的页面手势'
        if (code === 'clipboard_timeout') return '手机未确认剪贴板写入，等待新的页面手势'
        return '剪贴板同步失败，等待新的页面手势'
      }

      _recordSync(direction) {
        this._emit({ phase: 'active', detail: '', lastSyncAt: this._now(), lastDirection: direction })
      }

      setEnabled(on) {
        const next = on === true
        if (this.enabled === next) return
        this.enabled = next
        if (!next) {
          this.epoch = null
          this._clearTimers()
          this.primed = false
          this.phoneDigest = null
          this.copyPending = 0
          this._phase('off', '')
          return
        }
        this._phase('waiting', this.available ? '等待页面手势' : '镜像未连接')
      }

      setTarget({ serial, available }) {
        const nextSerial = typeof serial === 'string' && serial !== '' ? serial : null
        const nextAvailable = available === true && nextSerial !== null
        const serialChanged = this.serial !== nextSerial
        const changed = serialChanged || this.available !== nextAvailable
        this.serial = nextSerial
        this.available = nextAvailable
        if (!changed) return
        if (this.epoch !== null) {
          this._stopEpoch('waiting', nextAvailable ? '等待新的页面手势' : '镜像未连接')
        } else if (this.enabled) {
          this._phase('waiting', nextAvailable ? '等待页面手势' : '镜像未连接')
        }
        if (serialChanged) this._emit({ lastSyncAt: 0, lastDirection: '' })
      }

      /**
       * @param {boolean} [trusted] true only when called synchronously from a
       * trusted browser input event. A programmatic call may start a window
       * from an already-recorded gesture but must never extend its deadline.
       */
      noteGesture(trusted = false) {
        const now = this._now()
        if (trusted) {
          if (!this.enabled) {
            this.lastGestureAt = now
            return
          }
          if (this.epoch !== null && now - this.lastGestureAt >= GESTURE_WINDOW_MS) {
            this._stopEpoch('waiting', '等待新的页面手势')
          }
          this.lastGestureAt = now
        } else if (!this.enabled) {
          return
        }
        if (this.epoch === null) {
          if (!this.available || this.serial === null || !this._foreground()
            || !this._withinWindow() || !this._activation()) {
            this._phase('waiting', !this.available || this.serial === null ? '镜像未连接' : '等待页面手势')
            return
          }
          this._startEpoch()
          return
        }
        if (trusted) this._armExpiry()
      }

      _startEpoch() {
        const epoch = ++this.epochSeq
        this.epoch = epoch
        this.primed = false
        this.phoneDigest = null
        this.copyPending = 0
        this._phase('active', '')
        this._armExpiry()
        this._schedulePoll(0, epoch)
      }

      _armExpiry() {
        if (this.expiryTimer !== null) {
          this.deps.clearTimeout(this.expiryTimer)
          this.expiryTimer = null
        }
        if (this.epoch === null) return
        const remaining = GESTURE_WINDOW_MS - (this._now() - this.lastGestureAt)
        if (remaining <= 0) {
          this._stopEpoch('waiting', '等待新的页面手势')
          return
        }
        const epoch = this.epoch
        this.expiryTimer = this.deps.setTimeout(() => {
          this.expiryTimer = null
          if (this.epoch === epoch) this._stopEpoch('waiting', '手势已过期，等待新的页面手势')
        }, remaining)
      }

      handleEnvironmentChange() {
        if (!this.enabled || this.epoch === null) return
        if (!this._foreground() || !this._withinWindow() || !this._activation()) {
          this._stopEpoch('waiting', this._inactiveDetail() || '等待新的页面手势')
        }
      }

      _enqueue(task) {
        const run = this.chain.then(task, task)
        this.chain = run.then(() => undefined, () => undefined)
        return run
      }

      _schedulePoll(delay, epoch) {
        if (this.pollTimer !== null) {
          this.deps.clearTimeout(this.pollTimer)
          this.pollTimer = null
        }
        this.pollTimer = this.deps.setTimeout(() => {
          this.pollTimer = null
          if (this.epoch !== epoch) return
          void this._enqueue(() => this._poll(epoch))
        }, delay)
      }

      _scheduleNextPoll(epoch) {
        if (!this._canAuto(epoch)) {
          this._stopEpoch('waiting', this._inactiveDetail() || '等待新的页面手势')
          return
        }
        this._schedulePoll(CLIPBOARD_POLL_MS, epoch)
      }

      _deferForCopy(epoch) {
        if (this.copyPending <= 0) return false
        this._schedulePoll(CLIPBOARD_COPY_DEFER_MS, epoch)
        return true
      }

      async _poll(epoch) {
        if (!this._canAuto(epoch)) {
          if (this.epoch === epoch) this._stopEpoch('waiting', this._inactiveDetail() || '等待新的页面手势')
          return
        }
        if (this._deferForCopy(epoch)) return
        let result
        try {
          result = await this.deps.readPhone(this.serial)
        } catch (error) {
          if (this.epoch !== epoch) return
          if (!this._canAuto(epoch)) {
            this._stopEpoch('waiting', this._inactiveDetail() || '等待新的页面手势')
            return
          }
          const code = clipboardErrorCode(error)
          if (code === 'clipboard_empty' || code === 'clipboard_too_large') {
            this.primed = true
            this.phoneDigest = null
            this._phase('active', code === 'clipboard_too_large' ? '手机剪贴板内容过大或不是纯文本，已跳过' : '')
            this._scheduleNextPoll(epoch)
            return
          }
          this._stopEpoch('waiting', this._syncErrorDetail(error))
          return
        }
        if (this.epoch !== epoch) return
        if (!this._canAuto(epoch)) {
          this._stopEpoch('waiting', this._inactiveDetail() || '等待新的页面手势')
          return
        }
        if (this._deferForCopy(epoch)) return
        const text = typeof result?.text === 'string' ? result.text : ''
        if (text === '') {
          this.primed = true
          this.phoneDigest = null
          this._phase('active', '')
          this._scheduleNextPoll(epoch)
          return
        }
        let digest
        try {
          digest = await this.deps.digest(text)
        } catch {
          if (this.epoch === epoch) this._stopEpoch('waiting', '无法摘要手机剪贴板内容，等待新的页面手势')
          return
        }
        if (this.epoch !== epoch) return
        if (!this._canAuto(epoch)) {
          this._stopEpoch('waiting', this._inactiveDetail() || '等待新的页面手势')
          return
        }
        if (this._deferForCopy(epoch)) return
        if (!this.primed) {
          this.primed = true
          this.phoneDigest = digest
          this._phase('active', '')
          this._scheduleNextPoll(epoch)
          return
        }
        if (digest === this.phoneDigest) {
          this._phase('active', '')
          this._scheduleNextPoll(epoch)
          return
        }
        try {
          await this.deps.writeBrowserText(text)
        } catch (error) {
          if (this.epoch !== epoch) return
          const name = clipboardErrorName(error)
          this._stopEpoch('waiting', name === 'NotAllowedError' || name === 'SecurityError'
            ? '浏览器未允许写入剪贴板，等待新的页面手势'
            : '写入浏览器剪贴板失败，等待新的页面手势')
          return
        }
        if (this.epoch !== epoch) return
        if (!this._canAuto(epoch)) {
          this._stopEpoch('waiting', this._inactiveDetail() || '等待新的页面手势')
          return
        }
        this.phoneDigest = digest
        this._recordSync('phone-to-browser')
        this._scheduleNextPoll(epoch)
      }

      scheduleCopiedTextSync() {
        if (!this.enabled || this.epoch === null) return
        this.copyPending += 1
        const epoch = this.epoch
        this.deps.setTimeout(() => {
          if (this.epoch !== epoch) return
          void this._enqueue(async () => {
            try {
              await this._copyTask(epoch)
            } finally {
              if (this.epoch === epoch) {
                this.copyPending = Math.max(0, this.copyPending - 1)
                if (this.copyPending === 0 && this.pollTimer === null && this._canAuto(epoch)) {
                  this._schedulePoll(CLIPBOARD_POLL_MS, epoch)
                }
              }
            }
          })
        }, 0)
      }

      async _copyTask(epoch) {
        if (!this._canAuto(epoch)) {
          if (this.epoch === epoch) this._stopEpoch('waiting', this._inactiveDetail() || '等待新的页面手势')
          return
        }
        let text
        try {
          text = await this.deps.readBrowserText()
        } catch (error) {
          if (this.epoch !== epoch) return
          const name = clipboardErrorName(error)
          this._stopEpoch('waiting', name === 'NotAllowedError' || name === 'SecurityError'
            ? '浏览器未允许读取剪贴板，等待新的页面手势'
            : '读取浏览器剪贴板失败，等待新的页面手势')
          return
        }
        if (this.epoch !== epoch) return
        if (!this._canAuto(epoch)) {
          this._stopEpoch('waiting', this._inactiveDetail() || '等待新的页面手势')
          return
        }
        if (typeof text !== 'string' || text === '') return
        let digest
        try {
          digest = await this.deps.digest(text)
        } catch {
          if (this.epoch === epoch) this._stopEpoch('waiting', '无法摘要浏览器剪贴板内容，等待新的页面手势')
          return
        }
        if (this.epoch !== epoch) return
        if (!this._canAuto(epoch)) {
          this._stopEpoch('waiting', this._inactiveDetail() || '等待新的页面手势')
          return
        }
        if (digest === this.phoneDigest) return
        try {
          await this.deps.writePhone(this.serial, text)
        } catch (error) {
          if (this.epoch !== epoch) return
          this._stopEpoch('waiting', this._syncErrorDetail(error))
          return
        }
        if (this.epoch !== epoch) return
        if (!this._canAuto(epoch)) {
          this._stopEpoch('waiting', this._inactiveDetail() || '等待新的页面手势')
          return
        }
        this.primed = true
        this.phoneDigest = digest
        this._recordSync('browser-to-phone')
      }

      async prepareEnable() {
        await this.deps.prepareAccess()
      }

      manualReadPhone() {
        return this._enqueue(async () => {
          if (this.serial === null) throw new Error('镜像未连接')
          const result = await this.deps.readPhone(this.serial)
          const text = typeof result?.text === 'string' ? result.text : ''
          if (text === '') throw new Error('手机剪贴板为空或不是纯文本')
          try {
            this.phoneDigest = await this.deps.digest(text)
            this.primed = true
          } catch {
            // Manual sync must still work in insecure contexts without Web Crypto.
          }
          return text
        })
      }

      manualWritePhone(text) {
        return this._enqueue(async () => {
          if (this.serial === null) throw new Error('镜像未连接')
          await this.deps.writePhone(this.serial, text)
          try {
            this.phoneDigest = await this.deps.digest(text)
            this.primed = true
          } catch {
            // The write already succeeded; the next automatic epoch re-baselines.
          }
        })
      }
    }

    function AndroidDetails() {
      const ui = useDetailsUi()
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

      const info = state.info
      const stayAwakeOn = info !== null && typeof info.stayAwake === 'boolean' ? info.stayAwake : null
      const codecKnown = state.codec === 'h264' || state.codec === 'h265'
      const codecLabel = state.codec === 'h265' ? 'H.265' : state.codec === 'h264' ? 'H.264' : '检测中…'
      const hevcSupported = state.hevcSupported === true
      const hevcChecking = state.hevcSupported === null
      const codecTitle = hevcSupported
        ? '视频编码（H.264 / H.265）'
        : hevcChecking
          ? '正在检测 H.265 支持…'
          : `H.265 当前不可用：${state.hevcReason || '不支持'}`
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
            ? h(Button, {
              variant: 'link',
              active: stayAwakeOn === true,
              label: state.stayAwakeBusy ? '切换中…' : value,
              title: '开发者选项：充电时屏幕不休眠（点击手动切换；连接时从手机同步状态）',
              disabled: state.stayAwakeBusy || stayAwakeOn === null,
              onClick: () => {
                if (state.stayAwakeBusy || stayAwakeOn === null) return
                if (typeof actions.toggleStayAwake === 'function') actions.toggleStayAwake()
              },
            })
            : label === '编码' && state.view === VIEW.video
            ? h('select', {
              className: 'dsh-android-input dsh-android-codec-select',
              value: codecKnown ? state.codec : '',
              'aria-label': '视频编码',
              title: codecTitle,
              disabled: !codecKnown,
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
                hevcSupported ? 'H.265' : hevcChecking ? 'H.265（检测中…）' : 'H.265（不支持）'),
            )
            : h('span', { style: { flex: 1, wordBreak: 'break-all' } }, value),
        )),
      )
    }


    function AndroidClipboard() {
      const ui = useClipboardUi()
      const state = ui.state
      const actions = ui.actions ?? {}
      const [position, setPosition] = React.useState(() => readPosition(CLIPBOARD_POS_KEY))
      const [, setViewportTick] = React.useState(0)
      const windowRef = React.useRef(null)
      const dragRef = React.useRef(null)
      const seqRef = React.useRef(0)
      const [manualBusy, setManualBusy] = React.useState(false)
      const [notice, setNotice] = React.useState('')
      const [pendingCopy, setPendingCopy] = React.useState(null)
      const [manualCopyOpen, setManualCopyOpen] = React.useState(false)
      const [pasteOpen, setPasteOpen] = React.useState(false)
      const [pasteText, setPasteText] = React.useState('')

      React.useEffect(() => {
        const onResize = () => setViewportTick(value => value + 1)
        window.addEventListener('resize', onResize)
        return () => window.removeEventListener('resize', onResize)
      }, [])

      React.useEffect(() => {
        if (state.clipboardOpen && state.mode === MODE.ready) return
        // Sensitive fallback content must never survive closing or a device change.
        seqRef.current += 1
        setManualBusy(false)
        setNotice('')
        setPendingCopy(null)
        setManualCopyOpen(false)
        setPasteOpen(false)
        setPasteText('')
      }, [state.clipboardOpen, state.mode, state.serial])

      if (!state.clipboardOpen || state.mode !== MODE.ready) return null

      const width = Math.min(CLIPBOARD_WIDTH, Math.max(240, window.innerWidth - 16))
      const effectivePosition = position ?? detailsDefaultPosition(width, 380, state.panelBounds)
      const sessionReady = typeof state.serial === 'string' && state.serial !== ''
      const apiUsable = clipboardApiUsable()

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
        const height = windowRef.current?.offsetHeight ?? 380
        const next = clampPosition(event.clientX - drag.offsetX, event.clientY - drag.offsetY, width, height)
        drag.moved = true
        setPosition(next)
      }
      const onHeaderPointerUp = (event) => {
        const drag = dragRef.current
        if (drag === null || drag.pointerId !== event.pointerId) return
        dragRef.current = null
        if (drag.moved) {
          const height = windowRef.current?.offsetHeight ?? 380
          const rect = windowRef.current?.getBoundingClientRect()
          if (rect) storePosition(CLIPBOARD_POS_KEY, clampPosition(rect.left, rect.top, width, height))
        }
      }

      const finishManual = (seq, busy, patch) => {
        if (seq !== seqRef.current) return false
        setManualBusy(busy)
        setNotice(patch.notice ?? '')
        if (patch.pendingCopy !== undefined) setPendingCopy(patch.pendingCopy)
        if (patch.manualCopyOpen !== undefined) setManualCopyOpen(patch.manualCopyOpen)
        if (patch.pasteOpen !== undefined) setPasteOpen(patch.pasteOpen)
        if (patch.pasteText !== undefined) setPasteText(patch.pasteText)
        return true
      }

      const toggleSilent = async () => {
        if (state.busy || !state.supported) return
        const next = !state.silentOn
        setNotice('')
        try {
          if (typeof actions.setSilent === 'function') await actions.setSilent(next)
        } catch (error) {
          setNotice(clipboardActionError(error, next ? '无法启用静默同步' : '无法关闭静默同步'))
        }
      }

      const pullFromPhone = async () => {
        if (manualBusy || typeof actions.manualPull !== 'function') return
        const seq = ++seqRef.current
        setManualBusy(true)
        setNotice('')
        let text
        try {
          text = await actions.manualPull()
        } catch (error) {
          finishManual(seq, false, { notice: `读取失败：${clipboardActionError(error, '无法读取手机剪贴板')}` })
          return
        }
        if (seq !== seqRef.current) return
        if (typeof text !== 'string' || text === '') {
          finishManual(seq, false, { notice: '手机剪贴板为空或不是纯文本' })
          return
        }
        if (apiUsable) {
          try {
            await navigator.clipboard.writeText(text)
            finishManual(seq, false, {
              notice: '已同步：手机 → 浏览器',
              pendingCopy: null,
              manualCopyOpen: false,
            })
            return
          } catch {
            if (seq !== seqRef.current) return
            finishManual(seq, false, {
              notice: '已读取手机剪贴板，请点击“再次复制到浏览器”',
              pendingCopy: text,
              manualCopyOpen: false,
            })
            return
          }
        }
        finishManual(seq, false, {
          notice: '已读取手机剪贴板，请手动复制下方文本',
          pendingCopy: text,
          manualCopyOpen: true,
        })
      }

      const retryBrowserCopy = async () => {
        if (pendingCopy === null) return
        if (!apiUsable) {
          setManualCopyOpen(true)
          return
        }
        const seq = seqRef.current
        try {
          await navigator.clipboard.writeText(pendingCopy)
          if (seq !== seqRef.current) return
          setPendingCopy(null)
          setManualCopyOpen(false)
          setNotice('已同步：手机 → 浏览器')
        } catch {
          if (seq !== seqRef.current) return
          setManualCopyOpen(true)
          setNotice('浏览器仍未允许写入，请手动复制下方文本')
        }
      }

      const pushToPhone = async () => {
        if (manualBusy || typeof actions.manualPush !== 'function') return
        setNotice('')
        if (!apiUsable) {
          setPasteOpen(true)
          setNotice('当前页面不能直接读取剪贴板，请在下方粘贴文本后发送')
          return
        }
        const seq = ++seqRef.current
        setManualBusy(true)
        let text
        try {
          text = await navigator.clipboard.readText()
        } catch {
          finishManual(seq, false, {
            notice: '浏览器未允许读取剪贴板，请在下方粘贴文本后发送',
            pasteOpen: true,
          })
          return
        }
        if (seq !== seqRef.current) return
        if (text === '') {
          finishManual(seq, false, { notice: '浏览器剪贴板为空' })
          return
        }
        try {
          await actions.manualPush(text)
        } catch (error) {
          finishManual(seq, false, { notice: `发送失败：${clipboardActionError(error, '无法写入手机剪贴板')}` })
          return
        }
        finishManual(seq, false, { notice: '已发送到手机剪贴板', pasteOpen: false, pasteText: '' })
      }

      const sendPastedText = async () => {
        if (manualBusy || typeof actions.manualPush !== 'function') return
        if (pasteText === '') {
          setNotice('请先粘贴文本')
          return
        }
        const seq = ++seqRef.current
        setManualBusy(true)
        setNotice('')
        try {
          await actions.manualPush(pasteText)
        } catch (error) {
          finishManual(seq, false, { notice: `发送失败：${clipboardActionError(error, '无法写入手机剪贴板')}` })
          return
        }
        finishManual(seq, false, { notice: '已发送到手机剪贴板', pasteOpen: false, pasteText: '' })
      }

      const phaseTitle = state.phase === 'active'
        ? '静默同步中'
        : state.phase === 'waiting'
          ? '等待手势'
          : '自动同步已关闭'
      const lastDirection = state.lastDirection === 'phone-to-browser'
        ? '手机 → 浏览器'
        : state.lastDirection === 'browser-to-phone'
          ? '浏览器 → 手机'
          : ''
      let lastSync = ''
      if (state.lastSyncAt > 0) {
        try {
          lastSync = new Date(state.lastSyncAt).toLocaleTimeString([], { hour12: false })
        } catch {
          lastSync = ''
        }
      }

      return h(Card, {
        ref: windowRef,
        role: 'dialog',
        'aria-label': '剪贴板同步',
        style: {
          zIndex: Z_INDEX.clipboard,
          width,
          ...floatingPosition(effectivePosition, width, 380),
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
          h('span', { style: { fontWeight: 600, flex: 1 } }, '剪贴板同步'),
          h(IconButton, {
            name: 'x',
            title: '关闭剪贴板同步浮窗',
            ariaLabel: '关闭剪贴板同步浮窗',
            onClick: () => { if (typeof actions.closeClipboardWindow === 'function') actions.closeClipboardWindow() },
          }),
        ),
        h('div', { className: 'dsh-android-clipboard-row' },
          h('span', null,
            '静默同步（纯文本）',
            state.supported ? null : h('span', {
              className: 'dsh-android-clipboard-note',
              style: { display: 'block' },
            }, state.supportReason || '当前浏览器不支持自动同步'),
          ),
          h(Button, {
            variant: 'link',
            active: state.silentOn,
            label: state.busy ? '…' : state.silentOn ? '开' : '关',
            title: state.silentOn ? '关闭静默同步（不影响手动同步）' : '开启静默同步（只在页面处于前台且手势有效时运行）',
            disabled: state.busy || !state.supported,
            onClick: () => { void toggleSilent() },
          }),
        ),
        h('div', { className: `dsh-android-clipboard-status${state.phase === 'active' ? ' is-active' : ''}` },
          h('div', null, phaseTitle),
          state.detail !== '' ? h('div', null, state.detail) : null,
          lastSync !== '' ? h('div', null, `最近同步：${lastDirection}${lastSync === '' ? '' : ` · ${lastSync}`}`) : null,
        ),
        h('div', { className: 'dsh-android-clipboard-note' },
          '仅在页面处于前台且手势有效时自动同步；手势失效立即暂停，暂停期间的变化不会补同步。开关打开本身不会传输已有内容。'),
        h('div', { className: 'dsh-android-clipboard-note' },
          '只支持纯文本；图片、HTML、文件等格式不会同步。内容不保存、不写入日志。'),
        state.supported ? null : h('div', { className: 'dsh-android-clipboard-note dsh-android-warn' },
          '仍可使用下方的手动复制、粘贴操作。'),
        h('div', { className: 'dsh-android-clipboard-section' },
          h('div', { className: 'dsh-android-clipboard-note', style: { marginTop: 0 } },
            sessionReady ? `手动同步 · ${state.deviceLabel}` : '手动同步 · 镜像未连接'),
          h('div', { className: 'dsh-android-clipboard-actions' },
            h(Button, {
              label: '手机 → 浏览器',
              title: '读取手机剪贴板并写入浏览器剪贴板',
              disabled: manualBusy || !sessionReady,
              onClick: () => { void pullFromPhone() },
            }),
            h(Button, {
              label: '浏览器 → 手机',
              title: '读取浏览器剪贴板并写入手机剪贴板（不自动粘贴）',
              disabled: manualBusy || !sessionReady,
              onClick: () => { void pushToPhone() },
            }),
          ),
          pendingCopy !== null && !manualCopyOpen
            ? h('div', { className: 'dsh-android-clipboard-actions' },
              h(Button, {
                label: '再次复制到浏览器',
                className: 'is-accent',
                disabled: manualBusy,
                onClick: () => { void retryBrowserCopy() },
              }),
            )
            : null,
          pendingCopy !== null && manualCopyOpen
            ? h('div', null,
              h('textarea', {
                className: 'dsh-android-input dsh-android-clipboard-textarea',
                readOnly: true,
                value: pendingCopy,
                'aria-label': '待手动复制的剪贴板文本',
                onFocus: event => event.currentTarget.select(),
                onKeyDown: event => event.stopPropagation(),
              }),
              h('div', { className: 'dsh-android-clipboard-actions' },
                h(Button, {
                  label: '重试写入浏览器',
                  disabled: manualBusy || !apiUsable,
                  onClick: () => { void retryBrowserCopy() },
                }),
              ),
            )
            : null,
          pasteOpen
            ? h('div', null,
              h('textarea', {
                className: 'dsh-android-input dsh-android-clipboard-textarea',
                value: pasteText,
                placeholder: '按 Ctrl+V 粘贴文本，再点击发送',
                'aria-label': '要发送到手机的剪贴板文本',
                onChange: event => setPasteText(event.target.value),
                onKeyDown: event => event.stopPropagation(),
              }),
              h('div', { className: 'dsh-android-clipboard-actions' },
                h(Button, {
                  label: manualBusy ? '发送中…' : '发送到手机',
                  className: 'is-accent',
                  disabled: manualBusy || pasteText === '',
                  onClick: () => { void sendPastedText() },
                }),
              ),
            )
            : null,
          notice !== '' ? h('div', { className: 'dsh-android-clipboard-note', role: 'status' }, notice) : null,
        ),
      )
    }

    function AndroidFiles() {
      const ui = useFilesUi()
      const state = ui.state
      const actions = ui.actions ?? {}
      const [position, setPosition] = React.useState(() => readPosition(FILES_POS_KEY))
      const [, setViewportTick] = React.useState(0)
      const windowRef = React.useRef(null)
      const dragRef = React.useRef(null)
      const fileInputRef = React.useRef(null)
      const [listingPath, setListingPath] = React.useState('')
      const [parent, setParent] = React.useState(null)
      const [roots, setRoots] = React.useState([])
      const [entries, setEntries] = React.useState([])
      const [truncated, setTruncated] = React.useState(false)
      const [loading, setLoading] = React.useState(false)
      const [listError, setListError] = React.useState('')
      const [includeHidden, setIncludeHidden] = React.useState(false)
      const [jobs, setJobs] = React.useState([])
      const [notice, setNotice] = React.useState('')
      const [dragActive, setDragActive] = React.useState(false)
      const listSeqRef = React.useRef(0)
      const listAbortRef = React.useRef(null)
      const includeHiddenRef = React.useRef(false)
      const viewRef = React.useRef({ path: '', includeHidden: false })
      const controllersRef = React.useRef(new Map())
      const jobSeqRef = React.useRef(0)
      const enqueueUploadsRef = React.useRef(null)
      viewRef.current = { path: listingPath, includeHidden }

      React.useEffect(() => {
        const onResize = () => setViewportTick(value => value + 1)
        window.addEventListener('resize', onResize)
        return () => window.removeEventListener('resize', onResize)
      }, [])

      React.useEffect(() => () => {
        listSeqRef.current += 1
        listAbortRef.current?.abort()
        for (const controller of controllersRef.current.values()) controller.abort()
        controllersRef.current.clear()
      }, [])

      const updateJob = React.useCallback((id, patch) => {
        setJobs(previous => previous.map(job => (job.id === id ? { ...job, ...patch } : job)))
      }, [])

      const loadDirectory = React.useCallback(async (path, hidden) => {
        const seq = ++listSeqRef.current
        listAbortRef.current?.abort()
        const controller = new AbortController()
        listAbortRef.current = controller
        setLoading(true)
        setListError('')
        try {
          const response = await fetch(FILES_LIST_URL, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ path, includeHidden: hidden }),
            cache: 'no-store',
            signal: controller.signal,
          })
          if (!response.ok) throw await readErrorResponse(response)
          const body = await response.json()
          if (seq !== listSeqRef.current) return
          setListingPath(typeof body.path === 'string' ? body.path : path)
          setParent(typeof body.parent === 'string' ? body.parent : null)
          setRoots(Array.isArray(body.roots) ? body.roots : [])
          setEntries(Array.isArray(body.entries) ? body.entries : [])
          setTruncated(body.truncated === true)
        } catch (error) {
          if (seq !== listSeqRef.current || isAbortError(error)) return
          setListError(error?.message || String(error))
        } finally {
          if (seq === listSeqRef.current) setLoading(false)
        }
      }, [])

      React.useEffect(() => {
        if (!state.filesOpen || state.mode !== MODE.ready) {
          listSeqRef.current += 1
          listAbortRef.current?.abort()
          for (const controller of controllersRef.current.values()) controller.abort()
          controllersRef.current.clear()
          setJobs([])
          setListingPath('')
          setParent(null)
          setRoots([])
          setEntries([])
          setTruncated(false)
          setLoading(false)
          setListError('')
          setNotice('')
          setDragActive(false)
          return
        }
        setListingPath('')
        setParent(null)
        setRoots([])
        setEntries([])
        setTruncated(false)
        setListError('')
        setNotice('')
        setIncludeHidden(false)
        includeHiddenRef.current = false
        setDragActive(false)
        void loadDirectory('/sdcard', false)
      }, [state.filesOpen, state.mode, state.serial, loadDirectory])

      const runUploadJob = React.useCallback((job, controller) => new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest()
        let settled = false
        const finish = (fn, value) => {
          if (settled) return
          settled = true
          controller.signal.removeEventListener('abort', onAbort)
          fn(value)
        }
        const onAbort = () => {
          try { xhr.abort() } catch { /* already finished */ }
        }
        controller.signal.addEventListener('abort', onAbort, { once: true })
        if (controller.signal.aborted) {
          reject(Object.assign(new Error('已取消'), { code: 'ABORTED' }))
          return
        }
        try {
          const url = `${FILES_UPLOAD_URL}?dir=${encodeURIComponent(job.dir)}&name=${encodeURIComponent(job.name)}&overwrite=${job.overwrite ? 1 : 0}`
          xhr.open('POST', url)
          xhr.responseType = 'text'
          let lastProgress = 0
          xhr.upload.onprogress = (event) => {
            if (!event.lengthComputable) return
            const writing = event.loaded >= event.total
            const now = Date.now()
            if (!writing && now - lastProgress < 80) return
            lastProgress = now
            updateJob(job.id, { phase: writing ? 'writing' : 'sending', loaded: event.loaded, total: event.total })
          }
          xhr.onload = () => {
            let body = {}
            try { body = JSON.parse(xhr.responseText) } catch { /* non-JSON error */ }
            if (xhr.status >= 200 && xhr.status < 300) {
              finish(resolve, body)
              return
            }
            const error = new Error(typeof body.message === 'string' && body.message !== '' ? body.message : `上传失败（HTTP ${xhr.status}）`)
            error.code = body.code
            error.status = xhr.status
            finish(reject, error)
          }
          xhr.onerror = () => finish(reject, Object.assign(new Error('上传连接中断'), { code: 'NETWORK' }))
          xhr.onabort = () => finish(reject, Object.assign(new Error('已取消'), { code: 'ABORTED' }))
          xhr.ontimeout = () => finish(reject, Object.assign(new Error('上传超时'), { code: 'TIMEOUT' }))
          xhr.send(job.file)
        } catch (error) {
          finish(reject, error)
        }
      }), [updateJob])

      const runDownloadJob = React.useCallback(async (job, controller) => {
        const response = await fetch(FILES_DOWNLOAD_URL, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ path: job.remotePath }),
          cache: 'no-store',
          signal: controller.signal,
        })
        if (!response.ok) throw await readErrorResponse(response)
        const headerLength = Number(response.headers.get('content-length'))
        const expected = Number.isFinite(headerLength) && headerLength >= 0 ? headerLength : (job.size || 0)
        const handle = job.handle ?? null
        if (!handle && expected > BLOB_DOWNLOAD_LIMIT) {
          await response.body?.cancel?.().catch(() => {})
          const error = new Error(`文件超过 ${formatBytes(BLOB_DOWNLOAD_LIMIT)}，当前浏览器不支持流式写盘；请使用支持“另存为”的 Chromium/Edge（HTTPS）下载`)
          error.code = 'TOO_LARGE'
          throw error
        }
        if (!response.body || typeof response.body.getReader !== 'function') {
          throw new Error('浏览器不支持流式下载')
        }
        const reader = response.body.getReader()
        updateJob(job.id, { phase: 'downloading', loaded: 0, total: expected })
        let loaded = 0
        let lastProgress = 0
        const progress = (force) => {
          const now = Date.now()
          if (!force && now - lastProgress < 80) return
          lastProgress = now
          updateJob(job.id, { loaded, total: expected || loaded })
        }
        if (handle) {
          const writable = await handle.createWritable()
          try {
            for (;;) {
              const { done, value } = await reader.read()
              if (done) break
              await writable.write(value)
              loaded += value.length
              progress(false)
              if (controller.signal.aborted) throw Object.assign(new Error('已取消'), { code: 'ABORTED' })
            }
            await writable.close()
          } catch (error) {
            try { await writable.abort() } catch { /* ignore */ }
            throw error
          }
        } else {
          const chunks = []
          for (;;) {
            const { done, value } = await reader.read()
            if (done) break
            chunks.push(value)
            loaded += value.length
            progress(false)
            if (loaded > BLOB_DOWNLOAD_LIMIT) {
              await reader.cancel().catch(() => {})
              const error = new Error(`文件超过 ${formatBytes(BLOB_DOWNLOAD_LIMIT)}，浏览器内存下载受限`)
              error.code = 'TOO_LARGE'
              throw error
            }
          }
          const blob = new Blob(chunks, { type: 'application/octet-stream' })
          const url = URL.createObjectURL(blob)
          const anchor = document.createElement('a')
          anchor.href = url
          anchor.download = job.name
          anchor.style.display = 'none'
          document.body.appendChild(anchor)
          anchor.click()
          anchor.remove()
          setTimeout(() => URL.revokeObjectURL(url), 60_000)
        }
        progress(true)
        return { bytes: loaded }
      }, [updateJob])

      React.useEffect(() => {
        if (!state.filesOpen || state.mode !== MODE.ready) return
        if (jobs.some(job => job.status === 'running')) return
        const next = jobs.find(job => job.status === 'queued')
        if (!next) return
        const controller = new AbortController()
        controllersRef.current.set(next.id, controller)
        updateJob(next.id, {
          status: 'running',
          phase: next.kind === 'upload' ? 'sending' : 'reading',
          loaded: 0,
          error: '',
        })
        const promise = next.kind === 'upload'
          ? runUploadJob(next, controller)
          : runDownloadJob(next, controller)
        promise.then((result) => {
          if (controller.signal.aborted) {
            updateJob(next.id, { status: 'cancelled', phase: '', error: '' })
            return
          }
          updateJob(next.id, {
            status: 'done',
            phase: 'done',
            loaded: result?.bytes ?? next.size ?? 0,
            total: result?.bytes ?? next.size ?? 0,
            error: '',
          })
          if (next.kind === 'upload' && viewRef.current.path === next.dir) {
            void loadDirectory(next.dir, viewRef.current.includeHidden)
          }
        }).catch((error) => {
          if (error?.code === 'ALREADY_EXISTS' || error?.status === 409) {
            updateJob(next.id, { status: 'conflict', phase: '', error: error.message })
          } else if (controller.signal.aborted || isAbortError(error)) {
            updateJob(next.id, { status: 'cancelled', phase: '', error: '' })
          } else {
            updateJob(next.id, { status: 'error', phase: '', error: error?.message || String(error) })
          }
        }).finally(() => {
          controllersRef.current.delete(next.id)
        })
      }, [jobs, state.filesOpen, state.mode, runUploadJob, runDownloadJob, updateJob, loadDirectory])

      const enqueueUploads = (files, dir) => {
        const list = Array.from(files).filter(file => file && typeof file.name === 'string' && file.name !== '')
        if (list.length === 0) return
        if (!dir) {
          setNotice('目录尚未就绪，请稍后再上传')
          return
        }
        setNotice('')
        const added = list.map(file => ({
          id: `job-${Date.now()}-${++jobSeqRef.current}`,
          kind: 'upload',
          name: file.name,
          size: file.size,
          file,
          dir,
          overwrite: false,
          status: 'queued',
          phase: 'waiting',
          loaded: 0,
          total: file.size,
          error: '',
        }))
        setJobs(previous => [...previous, ...added])
      }
      enqueueUploadsRef.current = enqueueUploads

      // The host's session composer listens for file drops on `document` in the
      // bubble phase and shows a full-page invitation mask. While this window is
      // open, claim external file drags during capture so the mask never appears
      // and a drop cannot attach a second copy to the session composer. Events
      // outside the window are neutralized; closing the window restores normal
      // host drop behavior.
      React.useEffect(() => {
        if (!state.filesOpen || state.mode !== MODE.ready) return undefined
        const onFileDrag = (event) => {
          const dataTransfer = event.dataTransfer
          if (dataTransfer === null) return
          if (!Array.from(dataTransfer.types ?? []).includes('Files')) return
          const dialog = windowRef.current
          if (dialog === null) return
          const target = event.target
          const inside = target instanceof Node && dialog.contains(target)
          event.stopImmediatePropagation()
          if (event.type === 'dragenter' || event.type === 'dragover') {
            event.preventDefault()
            if (inside) {
              if (event.type === 'dragover') dataTransfer.dropEffect = 'copy'
              setDragActive(true)
            } else {
              dataTransfer.dropEffect = 'none'
              setDragActive(false)
            }
            return
          }
          if (event.type === 'dragleave') {
            const related = event.relatedTarget
            const leftWindow = !(related instanceof Node && dialog.contains(related))
              || event.clientX <= 0 || event.clientY <= 0
              || event.clientX >= window.innerWidth || event.clientY >= window.innerHeight
            if (inside && leftWindow) setDragActive(false)
            return
          }
          if (event.type === 'drop') {
            event.preventDefault()
            setDragActive(false)
            if (!inside) return
            const files = []
            let skippedDir = false
            const items = dataTransfer.items
            if (items && items.length > 0 && typeof items[0].webkitGetAsEntry === 'function') {
              for (const item of Array.from(items)) {
                if (item.kind !== 'file') continue
                const entry = item.webkitGetAsEntry?.()
                if (entry?.isDirectory === true) {
                  skippedDir = true
                  continue
                }
                const file = item.getAsFile()
                if (file) files.push(file)
              }
            } else if (dataTransfer.files) {
              files.push(...Array.from(dataTransfer.files))
            }
            if (skippedDir) setNotice('暂不支持上传文件夹，请先打包为 zip')
            if (files.length > 0) enqueueUploadsRef.current?.(files, viewRef.current.path)
          }
        }
        document.addEventListener('dragenter', onFileDrag, true)
        document.addEventListener('dragover', onFileDrag, true)
        document.addEventListener('dragleave', onFileDrag, true)
        document.addEventListener('drop', onFileDrag, true)
        return () => {
          document.removeEventListener('dragenter', onFileDrag, true)
          document.removeEventListener('dragover', onFileDrag, true)
          document.removeEventListener('dragleave', onFileDrag, true)
          document.removeEventListener('drop', onFileDrag, true)
          setDragActive(false)
        }
      }, [state.filesOpen, state.mode])

      const beginDownload = async (entry) => {
        let handle = null
        if (typeof window.showSaveFilePicker === 'function') {
          try {
            handle = await window.showSaveFilePicker({ suggestedName: entry.name })
          } catch (error) {
            if (error?.name === 'AbortError') return
            handle = null
          }
        }
        const job = {
          id: `job-${Date.now()}-${++jobSeqRef.current}`,
          kind: 'download',
          name: entry.name,
          size: entry.size,
          remotePath: entry.path,
          handle,
          status: 'queued',
          phase: 'waiting',
          loaded: 0,
          total: entry.size,
          error: '',
        }
        setJobs(previous => [...previous, job])
      }

      const cancelJob = (id) => {
        const controller = controllersRef.current.get(id)
        if (controller) controller.abort()
        else updateJob(id, { status: 'cancelled', phase: '', error: '' })
      }

      const retryJob = (id) => {
        updateJob(id, { status: 'queued', phase: 'waiting', loaded: 0, error: '' })
      }

      const overwriteJob = (id) => {
        updateJob(id, { overwrite: true, status: 'queued', phase: 'waiting', loaded: 0, error: '' })
      }

      const dismissJob = (id) => {
        const controller = controllersRef.current.get(id)
        if (controller) controller.abort()
        setJobs(previous => previous.filter(job => job.id !== id))
      }

      if (!state.filesOpen || state.mode !== MODE.ready) return null

      const width = Math.min(FILES_WIDTH, Math.max(220, window.innerWidth - 16))
      const effectivePosition = position ?? detailsDefaultPosition(width, 480, state.panelBounds)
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
        const height = windowRef.current?.offsetHeight ?? 480
        const next = clampPosition(event.clientX - drag.offsetX, event.clientY - drag.offsetY, width, height)
        drag.moved = true
        setPosition(next)
      }
      const onHeaderPointerUp = (event) => {
        const drag = dragRef.current
        if (drag === null || drag.pointerId !== event.pointerId) return
        dragRef.current = null
        if (drag.moved) {
          const height = windowRef.current?.offsetHeight ?? 480
          const rect = windowRef.current?.getBoundingClientRect()
          if (rect) storePosition(FILES_POS_KEY, clampPosition(rect.left, rect.top, width, height))
        }
      }

      const rootPrefix = roots
        .filter(root => listingPath === root || listingPath.startsWith(`${root}/`))
        .sort((a, b) => b.length - a.length)[0] ?? ''
      const crumbs = []
      if (rootPrefix !== '') {
        crumbs.push({ label: rootPrefix, path: rootPrefix })
        let accumulated = rootPrefix
        const rest = listingPath.slice(rootPrefix.length).replace(/^\/+/, '')
        for (const part of rest.split('/').filter(Boolean)) {
          accumulated = `${accumulated}/${part}`
          crumbs.push({ label: part, path: accumulated })
        }
      }
      const navigate = (path) => {
        if (loading) return
        void loadDirectory(path, includeHidden)
      }
      const changeHidden = (next) => {
        setIncludeHidden(next)
        includeHiddenRef.current = next
        if (listingPath) void loadDirectory(listingPath, next)
      }

      const jobStatusText = (job) => {
        if (job.status === 'queued') return '等待中'
        if (job.status === 'conflict') return '手机已存在同名文件'
        if (job.status === 'done') return `已完成 · ${formatBytes(job.loaded ?? job.size)}`
        if (job.status === 'cancelled') return '已取消'
        if (job.status === 'error') return job.error || '失败'
        const percent = job.total > 0 && job.loaded > 0 ? Math.min(100, Math.round((job.loaded / job.total) * 100)) : null
        if (job.kind === 'upload') {
          if (job.phase === 'writing') return '写入手机…'
          return percent === null ? '上传到宿主…' : `上传到宿主 ${percent}%`
        }
        if (job.phase === 'reading') return '从手机读取…'
        return percent === null ? '下载到电脑…' : `下载到电脑 ${percent}%`
      }

      const renderJob = (job) => {
        const active = job.status === 'queued' || job.status === 'running'
        const percent = job.total > 0 && job.loaded > 0 ? Math.min(100, Math.round((job.loaded / job.total) * 100)) : null
        const indeterminate = job.status === 'running'
          && (job.phase === 'reading' || job.phase === 'writing' || percent === null)
        const statusClass = job.status === 'error' ? ' is-error' : job.status === 'conflict' ? ' is-conflict' : ''
        return h('div', { key: job.id, className: 'dsh-android-job' },
          h('div', { className: 'dsh-android-job-head' },
            h(UiIcon, { name: job.kind === 'upload' ? 'upload' : 'download', size: 12 }),
            h('span', { className: 'dsh-android-file-name', title: job.name }, job.name),
            h('span', { className: `dsh-android-job-status${statusClass}`, title: jobStatusText(job) }, jobStatusText(job)),
          ),
          job.status === 'running'
            ? h('div', { className: `dsh-android-progress${indeterminate ? ' is-indeterminate' : ''}` },
              indeterminate
                ? h('div')
                : h('div', { style: { width: `${percent ?? 0}%` } }))
            : null,
          h('div', { className: 'dsh-android-job-actions' },
            active
              ? h(Button, { variant: 'link', label: '取消', onClick: () => cancelJob(job.id) })
              : job.status === 'conflict'
                ? h(React.Fragment, null,
                  h(Button, { variant: 'link', className: 'is-accent', label: '覆盖', onClick: () => overwriteJob(job.id) }),
                  h(Button, { variant: 'link', label: '跳过', onClick: () => dismissJob(job.id) }))
                : job.status === 'error' || job.status === 'cancelled'
                  ? h(React.Fragment, null,
                    h(Button, { variant: 'link', label: '重试', onClick: () => retryJob(job.id) }),
                    h(Button, { variant: 'link', label: '移除', onClick: () => dismissJob(job.id) }))
                  : h(Button, { variant: 'link', label: '移除', onClick: () => dismissJob(job.id) }),
          ),
        )
      }

      return h(Card, {
        ref: windowRef,
        role: 'dialog',
        'aria-label': '文件传输',
        style: { zIndex: Z_INDEX.files, width, ...floatingPosition(effectivePosition, width, 480) },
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
          h(UiIcon, { name: 'folder', size: 14 }),
          h('span', { style: { fontWeight: 600 } }, '文件传输'),
          h('span', {
            className: 'dsh-android-caption',
            style: { flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', textAlign: 'right' },
            title: state.serial ?? '',
          }, state.deviceLabel),
          h(IconButton, {
            name: 'x',
            title: '关闭文件传输浮窗',
            ariaLabel: '关闭文件传输浮窗',
            onClick: () => { if (typeof actions.closeFilesWindow === 'function') actions.closeFilesWindow() },
          }),
        ),
        h('div', { className: 'dsh-android-files-bar' },
          h(IconButton, {
            name: 'arrow-left',
            title: '上一级目录',
            ariaLabel: '上一级目录',
            disabled: parent === null || loading,
            onClick: () => { if (parent !== null) navigate(parent) },
          }),
          roots.length > 1
            ? h('select', {
              className: 'dsh-android-input dsh-android-files-root',
              value: rootPrefix,
              'aria-label': '根目录',
              disabled: loading,
              onChange: (event) => {
                if (event.target.value) navigate(event.target.value)
              },
            }, roots.map(root => h('option', { key: root, value: root }, root)))
            : null,
          h('div', { className: 'dsh-android-files-crumbs' },
            crumbs.length === 0
              ? h('span', { className: 'dsh-android-caption' }, loading ? '正在读取目录…' : '/sdcard')
              : crumbs.map((crumb, index) => h(React.Fragment, { key: crumb.path },
                index > 0 ? h('span', { className: 'dsh-android-caption' }, '/') : null,
                h(Button, {
                  variant: 'link',
                  className: `dsh-android-files-crumb${crumb.path === listingPath ? ' is-accent' : ''}`,
                  label: crumb.label,
                  title: crumb.path,
                  disabled: loading,
                  onClick: () => navigate(crumb.path),
                }))),
          ),
          h(IconButton, {
            name: 'refresh',
            title: '刷新目录',
            ariaLabel: '刷新目录',
            disabled: loading || listingPath === '',
            onClick: () => { void loadDirectory(listingPath || '/sdcard', includeHidden) },
          }),
        ),
        listError !== '' ? h('div', { className: 'dsh-android-caption dsh-android-danger', style: { marginTop: 4 } }, listError) : null,
        notice !== '' ? h('div', { className: 'dsh-android-caption dsh-android-warn', style: { marginTop: 4 } }, notice) : null,
        h('div', { className: 'dsh-android-files-list' },
          entries.length === 0
            ? h('div', { className: 'dsh-android-caption', style: { padding: 8, textAlign: 'center' } },
              loading ? '正在读取目录…' : '此目录为空')
            : entries.map(entry => {
              if (entry.kind === 'dir') {
                return h('button', {
                  key: entry.path,
                  type: 'button',
                  className: 'dsh-android-file-row',
                  style: { width: '100%', border: 0, background: 'transparent', color: 'inherit', fontFamily: 'inherit', cursor: 'pointer', textAlign: 'left' },
                  title: entry.path,
                  onClick: () => navigate(entry.path),
                },
                  h(UiIcon, { name: 'folder', size: 13 }),
                  h('span', { className: 'dsh-android-file-name' }, entry.name),
                  entry.mtimeMs > 0 ? h('span', { className: 'dsh-android-file-meta' }, formatFileTime(entry.mtimeMs)) : null,
                )
              }
              if (entry.kind === 'file') {
                return h('div', { key: entry.path, className: 'dsh-android-file-row' },
                  h(UiIcon, { name: 'file', size: 13 }),
                  h('span', { className: 'dsh-android-file-name', title: entry.path }, entry.name),
                  h('span', { className: 'dsh-android-file-meta' }, formatBytes(entry.size)),
                  h(IconButton, {
                    name: 'download',
                    size: 13,
                    title: '下载到电脑',
                    ariaLabel: `下载 ${entry.name}`,
                    onClick: () => { void beginDownload(entry) },
                  }),
                )
              }
              return h('div', { key: entry.path, className: 'dsh-android-file-row is-disabled', title: entry.path },
                h(UiIcon, { name: 'file', size: 13 }),
                h('span', { className: 'dsh-android-file-name' }, entry.name),
                h('span', { className: 'dsh-android-file-meta' }, entry.kind === 'symlink' ? '符号链接不可传输' : '不支持'),
              )
            }),
        ),
        truncated
          ? h('div', { className: 'dsh-android-caption dsh-android-warn', style: { marginTop: 4 } }, `目录条目超过 ${entries.length} 项，仅显示前 ${entries.length} 项`)
          : null,
        h('div', { className: 'dsh-android-files-bar', style: { justifyContent: 'space-between', marginTop: 4 } },
          h('label', { className: 'dsh-android-caption', style: { display: 'inline-flex', alignItems: 'center', gap: 4, cursor: 'pointer' } },
            h('input', {
              type: 'checkbox',
              checked: includeHidden,
              disabled: loading || listingPath === '',
              onChange: (event) => changeHidden(event.target.checked),
            }),
            '显示隐藏文件',
          ),
          h('span', { className: 'dsh-android-caption' }, `${entries.length} 项`),
        ),
        h('div', { className: `dsh-android-drop${dragActive ? ' is-active' : ''}` },
          h(UiIcon, { name: 'upload', size: 16 }),
          h('span', { style: { flex: 1, minWidth: 0 } }, dragActive ? '松开以上传到当前目录' : '拖入文件到当前目录，或'),
          h(Button, {
            label: '选择文件',
            disabled: listingPath === '' || loading,
            onClick: () => fileInputRef.current?.click(),
          }),
          h('input', {
            ref: fileInputRef,
            type: 'file',
            multiple: true,
            style: { display: 'none' },
            onChange: (event) => {
              const files = event.target.files
              if (files && files.length > 0) enqueueUploads(files, listingPath)
              event.target.value = ''
            },
          }),
        ),
        jobs.length > 0
          ? h('div', { className: 'dsh-android-files-jobs' },
            h('div', { className: 'dsh-android-caption' },
              `传输队列 · ${jobs.filter(job => job.status === 'queued' || job.status === 'running').length} 个进行中`),
            jobs.map(renderJob),
          )
          : null,
      )
    }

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
      const [status, setStatusText] = React.useState('')
      const [notices, setNotices] = React.useState([])
      const [noticeDetail, setNoticeDetail] = React.useState('')
      const noticeSeqRef = React.useRef(0)
      const noticeTimersRef = React.useRef(new Map())
      const lastToneNoticeRef = React.useRef({ message: '', tone: '', at: 0 })
      const statusRef = React.useRef({ detail: '', tone: 'info' })
      const dismissNotice = React.useCallback((id) => {
        const timer = noticeTimersRef.current.get(id)
        if (timer !== undefined) {
          clearTimeout(timer)
          noticeTimersRef.current.delete(id)
        }
        setNotices(list => list.filter(item => item.id !== id))
      }, [])
      React.useEffect(() => () => {
        for (const timer of noticeTimersRef.current.values()) clearTimeout(timer)
        noticeTimersRef.current.clear()
      }, [])
      const pushNotice = React.useCallback((options = {}) => {
        const message = typeof options.message === 'string' ? options.message.trim() : ''
        if (message === '') return
        const tone = options.tone === 'error'
          ? 'error'
          : options.tone === 'warning' || options.tone === 'warn' ? 'warning' : 'info'
        const detail = typeof options.detail === 'string' && options.detail !== '' ? options.detail : message
        setNoticeDetail(detail)
        if (tone !== 'info') {
          const now = Date.now()
          const last = lastToneNoticeRef.current
          if (last.message === message && last.tone === tone && now - last.at < NOTICE_REPEAT_WINDOW_MS) return
          lastToneNoticeRef.current = { message, tone, at: now }
        }
        const duration = Number.isFinite(options.duration) && options.duration > 0
          ? options.duration
          : NOTICE_DURATION_MS
        const id = (noticeSeqRef.current += 1)
        setNotices(list => {
          const next = [...list, { id, message, tone }]
          return next.length > MAX_ACTIVE_NOTICES ? next.slice(next.length - MAX_ACTIVE_NOTICES) : next
        })
        const timer = setTimeout(() => dismissNotice(id), duration)
        noticeTimersRef.current.set(id, timer)
      }, [dismissNotice])
      /**
       * Update the current status and emit a short top-right message. `tone`
       * is `error` (failed action), `warning` (recoverable fallback) or `info`.
       * `options.toast` accepts an explicit short text or false to skip the
       * toast. The full text always becomes the details-window description.
       */
      const setStatus = React.useCallback((detail, tone = 'info', options = {}) => {
        const text = typeof detail === 'string' ? detail : ''
        const normalizedTone = tone === 'error'
          ? 'error'
          : tone === 'warning' || tone === 'warn' ? 'warning' : 'info'
        if (text === '') {
          statusRef.current = { detail: '', tone: 'info' }
          setStatusText('')
          return
        }
        if (statusRef.current.detail === text && statusRef.current.tone === normalizedTone) return
        statusRef.current = { detail: text, tone: normalizedTone }
        setStatusText(text)
        const optionsObject = options !== null && typeof options === 'object' ? options : {}
        if (optionsObject.toast === false) {
          setNoticeDetail(text)
          return
        }
        let message = optionsObject.toast
        if (typeof message !== 'string' || message.trim() === '') {
          if (normalizedTone === 'info' && /…$/.test(text)) {
            setNoticeDetail(text)
            return
          }
          message = compactNotice(text)
        }
        if (message.trim() === '') {
          setNoticeDetail(text)
          return
        }
        pushNotice({
          message,
          tone: normalizedTone,
          detail: text,
          duration: optionsObject.duration,
        })
      }, [pushNotice])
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
        : `${activeDevice.model ? `${activeDevice.model} · ` : ''}${activeDevice.transport === 'usb' ? 'USB' : 'Wi-Fi'}`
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
          diagnosticsEnabled = data.debug === true
          setDebugOn(data.debug === true)
          setInfo(data)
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
        if (!silent) setStatus(`切换设备 → ${serial}…`)
        try {
          const response = await fetch('/android/select', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ serial }),
          })
          const body = await response.json().catch(() => ({}))
          if (!response.ok) throw new Error(body.message ?? `HTTP ${response.status}`)
          if (!silent) setStatus(`已切换到 ${serial}`, 'info', { toast: '已切换设备' })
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
      React.useEffect(() => {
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
      }, [open, mode, view, reload, effectiveCodec, soundOn, noteFrameSize])

      React.useEffect(() => {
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
      }, [open, mode, view, reload])

      React.useEffect(() => () => {
        if (retryRef.current !== null) clearTimeout(retryRef.current)
      }, [])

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

      const schedulePump = React.useCallback((delay = 30) => {
        if (syncTimerRef.current !== null) clearTimeout(syncTimerRef.current)
        syncTimerRef.current = setTimeout(() => {
          syncTimerRef.current = null
          void pumpRef.current?.()
        }, Math.max(0, delay))
      }, [])

      /**
       * Read the phone's focused field and initialize a stateful input session.
       * While this is pending the input box is disabled so the user cannot race
       * a read that would otherwise be silently discarded.
       */
      const activateFallback = React.useCallback((message) => {
        const alreadyFallback = fallbackModeRef.current
        sessionIdRef.current = null
        fallbackModeRef.current = true
        if (!alreadyFallback) {
          fallbackTextRef.current = ''
          desiredTextRef.current = inputValueRef.current
          desiredRevisionRef.current = 0
          ackedRevisionRef.current = 0
        }
        dirtyRef.current = false
        pendingSubmitRef.current = false
        retryAttemptRef.current = 0
        loadingRef.current = false
        setInputLoading(false)
        setInputReady(true)
        setInputError(message)
        setStatus(message, 'warning', { toast: '使用兼容输入' })
      }, [])

      const prepareInputSession = React.useCallback(async () => {
        const token = ++prepareTokenRef.current
        epochRef.current += 1
        const epoch = epochRef.current
        loadingRef.current = true
        setInputLoading(true)
        setInputReady(false)
        setInputError('')
        sessionIdRef.current = null
        preparedFieldIdRef.current = ''
        if (syncTimerRef.current !== null) {
          clearTimeout(syncTimerRef.current)
          syncTimerRef.current = null
        }
        if (prepareTimerRef.current !== null) {
          clearTimeout(prepareTimerRef.current)
          prepareTimerRef.current = null
        }
        dirtyRef.current = false
        pendingSubmitRef.current = false
        inFlightRef.current = false
        try {
          const data = await requestPanelOp('field.prepare', { cursorEnd: true })
          if (token !== prepareTokenRef.current || epoch !== epochRef.current || !inputOpenRef.current) return
          if (data.found === true && data.masked !== true && typeof data.sessionId === 'string') {
            const text = typeof data.text === 'string' ? data.text : ''
            sessionIdRef.current = data.sessionId
            fallbackModeRef.current = false
            fallbackTextRef.current = ''
            preparedFieldIdRef.current = (typeof data.fieldId === 'string' ? data.fieldId : '')
              || (typeof data.view === 'string' ? data.view : '')
            desiredTextRef.current = text
            desiredRevisionRef.current = 0
            ackedRevisionRef.current = 0
            retryAttemptRef.current = 0
            inputValueRef.current = text
            setInputValue(text)
            setInputReady(true)
            setInputLoading(false)
            loadingRef.current = false
            setInputError('')
            if (text !== '') setStatus(`已载入输入框内容（${[...text].length} 字）`, 'info', { toast: false })
            else setStatus('输入框已就绪', 'info', { toast: false })
          } else {
            const message = data.masked === true
              ? '密码输入框无法读取内容，使用兼容输入'
              : data.error
                ? '读取手机输入框失败，使用兼容输入'
                : '未检测到可编辑输入框，使用兼容输入'
            activateFallback(message)
          }
        } catch (error) {
          if (token !== prepareTokenRef.current || epoch !== epochRef.current || !inputOpenRef.current) return
          activateFallback(`读取输入框失败：${error.message}（使用兼容输入）`)
        }
      }, [activateFallback])

      /**
       * Single-flight sender: only the newest desired text is sent, always with
       * a higher revision. A failed request keeps the target state and retries;
       * it never rolls the baseline back to an older text.
       */
      const pump = React.useCallback(async () => {
        if (inFlightRef.current) {
          dirtyRef.current = true
          return
        }
        // A mirror tap just moved focus/cursor somewhere else; wait for the
        // IME check to either confirm the same field or prepare a new session
        // before sending edits against the old baseline.
        if (imeCheckPendingRef.current) {
          dirtyRef.current = true
          return
        }
        const sessionId = sessionIdRef.current
        const fallback = sessionId === null && fallbackModeRef.current === true
        if ((sessionId === null && !fallback) || loadingRef.current) return
        const revision = desiredRevisionRef.current
        const submit = pendingSubmitRef.current === true
        if (revision <= ackedRevisionRef.current && !submit) return
        const text = desiredTextRef.current
        const epoch = epochRef.current
        inFlightRef.current = true
        dirtyRef.current = false
        if (submit) pendingSubmitRef.current = false
        let retryDelay = 0
        try {
          let body
          if (fallback) {
            const delta = computeTextDelta(fallbackTextRef.current, text)
            body = await requestPanelOp('text', { backspaces: delta.backspaces, text: delta.text, submit })
          } else {
            body = await requestPanelOp('input', { sessionId, revision, text, submit })
          }
          if (epoch !== epochRef.current) return
          if (fallback) {
            if (!fallbackModeRef.current) return
            fallbackTextRef.current = text
            ackedRevisionRef.current = Math.max(ackedRevisionRef.current, revision)
            retryAttemptRef.current = 0
            setInputError('')
            const timing = body.latencyMs === undefined ? '' : ` · ${body.latencyMs} ms`
            const method = body.via === 'adb' ? '（ADBKeyboard）' : ''
            setStatus(`${submit ? '已提交输入' : '已同步输入'}${method}${timing}`, 'info', { toast: false })
            if (submit && desiredRevisionRef.current === revision) {
              fallbackTextRef.current = ''
              desiredTextRef.current = ''
              desiredRevisionRef.current = 0
              ackedRevisionRef.current = 0
              inputValueRef.current = ''
              setInputValue('')
            }
            return
          }
          if (sessionId !== sessionIdRef.current) return
          ackedRevisionRef.current = Math.max(ackedRevisionRef.current, Number(body.appliedRevision) || 0)
          retryAttemptRef.current = 0
          setInputError('')
          const timing = body.latencyMs === undefined ? '' : ` · ${body.latencyMs} ms`
          const method = body.via === 'adb' ? '（ADBKeyboard）' : ''
          if (body.stale !== true) {
            setStatus(`${submit ? '已提交输入' : '已同步输入'}${method}${timing}`, 'info', { toast: false })
          }
          if (submit && body.resync === true) {
            // A submit may clear or change the app's field; read it again
            // before accepting another edit.
            sessionIdRef.current = null
            setInputReady(false)
            setInputLoading(true)
            if (prepareTimerRef.current !== null) clearTimeout(prepareTimerRef.current)
            prepareTimerRef.current = setTimeout(() => {
              prepareTimerRef.current = null
              if (!inputOpenRef.current || epoch !== epochRef.current) return
              void prepareInputSession()
            }, 250)
          }
        } catch (error) {
          if (epoch !== epochRef.current) return
          if (!fallback && sessionId === sessionIdRef.current && error?.body?.needResync === true) {
            sessionIdRef.current = null
            setInputReady(false)
            setInputError('手机输入框已变化，正在重新读取…')
            setStatus('输入框已变化，正在重新同步…')
            void prepareInputSession()
            return
          }
          if (submit) pendingSubmitRef.current = true
          setInputError(String(error.message ?? error))
          setStatus(`输入失败：${error.message}`, 'error')
          retryDelay = Math.min(3000, 300 * (2 ** retryAttemptRef.current))
          retryAttemptRef.current += 1
        } finally {
          if (epoch === epochRef.current) {
            inFlightRef.current = false
            if (inputOpenRef.current && (sessionIdRef.current !== null || fallbackModeRef.current)) {
              const pending = pendingSubmitRef.current === true
              const unacked = desiredRevisionRef.current > ackedRevisionRef.current || pending
              if (unacked) schedulePump(retryDelay > 0 ? retryDelay : 0)
              else if (dirtyRef.current) schedulePump(0)
            }
          }
        }
      }, [prepareInputSession, schedulePump])
      pumpRef.current = pump

      const openInputBar = React.useCallback((auto) => {
        autoInputRef.current = auto === true
        inputOpenRef.current = true
        epochRef.current += 1
        if (syncTimerRef.current !== null) {
          clearTimeout(syncTimerRef.current)
          syncTimerRef.current = null
        }
        if (prepareTimerRef.current !== null) {
          clearTimeout(prepareTimerRef.current)
          prepareTimerRef.current = null
        }
        sessionIdRef.current = null
        fallbackModeRef.current = false
        fallbackTextRef.current = ''
        desiredTextRef.current = ''
        desiredRevisionRef.current = 0
        ackedRevisionRef.current = 0
        inputValueRef.current = ''
        compositionRef.current = false
        setInputValue('')
        setInputError('')
        setInputLoading(true)
        setInputReady(false)
        setInputOpen(true)
        void prepareInputSession()
      }, [prepareInputSession])

      const closeInputBar = React.useCallback(() => {
        autoInputRef.current = false
        inputOpenRef.current = false
        epochRef.current += 1
        prepareTokenRef.current += 1
        if (syncTimerRef.current !== null) {
          clearTimeout(syncTimerRef.current)
          syncTimerRef.current = null
        }
        if (prepareTimerRef.current !== null) {
          clearTimeout(prepareTimerRef.current)
          prepareTimerRef.current = null
        }
        sessionIdRef.current = null
        imeCheckPendingRef.current = false
        fallbackModeRef.current = false
        fallbackTextRef.current = ''
        loadingRef.current = false
        setInputLoading(false)
        setInputReady(false)
        setInputOpen(false)
      }, [])

      const refreshIme = React.useCallback(async (attempt = 0) => {
        const finishImeCheck = () => {
          imeCheckPendingRef.current = false
          if (inputOpenRef.current && (sessionIdRef.current !== null || fallbackModeRef.current) && !loadingRef.current
            && (desiredRevisionRef.current > ackedRevisionRef.current || pendingSubmitRef.current)) {
            schedulePump(0)
          }
        }
        let data
        try {
          data = await requestPanelOp('ime.get', {})
        } catch {
          // Detection is best effort; the input button stays available.
          finishImeCheck()
          return
        }
        setImeState(data)
        if (data.editable === true) {
          if (!inputOpenRef.current) {
            openInputBar(true)
            setStatus(data.confirmable ? '检测到输入框（可回车确认）' : '检测到输入框', 'info', { toast: false })
            finishImeCheck()
            return
          }
          const fieldId = (typeof data.fieldId === 'string' ? data.fieldId : '')
            || (typeof data.view === 'string' ? data.view : '')
          const fieldChanged = fieldId !== '' && preparedFieldIdRef.current !== '' && fieldId !== preparedFieldIdRef.current
          if (!loadingRef.current && (fieldChanged || (!fallbackModeRef.current && sessionIdRef.current === null))) {
            setInputLoading(true)
            setInputReady(false)
            loadingRef.current = true
            void prepareInputSession()
          }
          setStatus(data.confirmable ? '检测到输入框（可回车确认）' : '检测到输入框', 'info', { toast: false })
          finishImeCheck()
          return
        }
        if (attempt === 0) {
          if (imePollRef.current !== null) clearTimeout(imePollRef.current)
          imePollRef.current = setTimeout(() => {
            imePollRef.current = null
            void refreshIme(1)
          }, 500)
          return
        }
        finishImeCheck()
        if (autoInputRef.current) closeInputBar()
      }, [closeInputBar, openInputBar, prepareInputSession, schedulePump])

      const scheduleImeCheck = React.useCallback(() => {
        imeCheckPendingRef.current = true
        if (imePollRef.current !== null) clearTimeout(imePollRef.current)
        imePollRef.current = setTimeout(() => {
          imePollRef.current = null
          void refreshIme()
        }, 250)
      }, [refreshIme])

      const markInputChange = React.useCallback((next) => {
        inputValueRef.current = next
        if (!inputOpenRef.current || loadingRef.current) return
        if (sessionIdRef.current === null && !fallbackModeRef.current) return
        desiredTextRef.current = next
        desiredRevisionRef.current += 1
        setInputError('')
        schedulePump(30)
      }, [schedulePump])

      const submitInput = React.useCallback(() => {
        if (!inputOpenRef.current || loadingRef.current) return
        if (sessionIdRef.current === null && !fallbackModeRef.current) return
        if (syncTimerRef.current !== null) {
          clearTimeout(syncTimerRef.current)
          syncTimerRef.current = null
        }
        desiredTextRef.current = inputValueRef.current
        desiredRevisionRef.current += 1
        pendingSubmitRef.current = true
        void pumpRef.current?.()
      }, [])

      const setInputText = React.useCallback((next) => {
        const changed = next !== inputValueRef.current
        setInputValue(next)
        inputValueRef.current = next
        if (changed && !compositionRef.current) markInputChange(next)
      }, [markInputChange])

      const compositionStart = React.useCallback(() => {
        compositionRef.current = true
      }, [])

      const compositionEnd = React.useCallback((next) => {
        compositionRef.current = false
        const changed = next !== inputValueRef.current
        setInputValue(next)
        inputValueRef.current = next
        if (changed) markInputChange(next)
      }, [markInputChange])

      const inputKeyDown = React.useCallback((event) => {
        if (event.key === 'Enter') {
          event.preventDefault()
          submitInput()
        } else if (event.key === 'Escape') {
          closeInputBar()
        }
      }, [submitInput, closeInputBar])

      const sendLegacyText = React.useCallback(async (payload) => {
        try {
          const body = await requestPanelOp('text', payload)
          const timing = body.latencyMs === undefined ? '' : ` · ${body.latencyMs} ms`
          setStatus(`已输入文本${timing}`, 'info', { toast: false })
        } catch (error) {
          setStatus(`输入失败：${error.message}`, 'error')
        }
      }, [])

      const sendAndroidKey = React.useCallback(async (keycode, modifiers = [], repeat = 1, options = {}) => {
        try {
          const body = await requestPanelOp('key', { keycode, modifiers, repeat })
          const timing = body.latencyMs === undefined ? '' : ` · ${body.latencyMs} ms`
          if (options.silent !== true) {
            const label = typeof options.statusLabel === 'string' && options.statusLabel !== ''
              ? options.statusLabel
              : '已发送按键'
            setStatus(`${label}${timing}`, 'info', { toast: false })
          }
          if (body.invalidated === true && inputOpenRef.current) {
            setInputLoading(true)
            setInputReady(false)
            loadingRef.current = true
            sessionIdRef.current = null
            void prepareInputSession()
          }
        } catch (error) {
          setStatus(`按键失败：${error.message}`, 'error')
        }
      }, [prepareInputSession])

      const virtualTypeChar = React.useCallback((character) => {
        if (inputOpenRef.current && inputReadyRef.current && !loadingRef.current
          && (sessionIdRef.current !== null || fallbackModeRef.current)) {
          const next = inputValueRef.current + character
          setInputValue(next)
          inputValueRef.current = next
          markInputChange(next)
          return
        }
        void sendLegacyText({ text: character })
      }, [markInputChange, sendLegacyText])

      const virtualBackspace = React.useCallback((modifiers = []) => {
        if (modifiers.length > 0) {
          void sendAndroidKey(67, modifiers)
          return
        }
        if (inputOpenRef.current && inputReadyRef.current && !loadingRef.current
          && (sessionIdRef.current !== null || fallbackModeRef.current)) {
          const current = inputValueRef.current
          if (current === '') return
          const next = codePoints(current).slice(0, -1).join('')
          setInputValue(next)
          inputValueRef.current = next
          markInputChange(next)
          return
        }
        void sendLegacyText({ backspaces: 1 })
      }, [markInputChange, sendAndroidKey, sendLegacyText])

      const virtualEnter = React.useCallback((modifiers = []) => {
        if (modifiers.length > 0) {
          void sendAndroidKey(66, modifiers)
          return
        }
        if (inputOpenRef.current && !loadingRef.current
          && (sessionIdRef.current !== null || fallbackModeRef.current)) {
          submitInput()
          return
        }
        void sendAndroidKey(66, [])
      }, [sendAndroidKey, submitInput])

      const switchKeyboardIme = React.useCallback((use) => {
        requestPanelOp('ime.set', { action: use ? 'use-adb-keyboard' : 'restore-adb-keyboard' })
          .then((body) => {
            if (use && body.installed === false) {
              setStatus('未安装 ADBKeyboard，中文/emoji 可能无法输入', 'warning', { toast: '未安装 ADBKeyboard' })
            }
          })
          .catch(() => {
            // The keyboard still works with the current IME; do not block it.
          })
      }, [])

      const openKeyboardWindow = React.useCallback(() => {
        keyboardUi.setState({ keyboardOpen: true })
        setKeyboardOpen(true)
        void switchKeyboardIme(true)
        if (!inputOpenRef.current) {
          keyboardAutoInputRef.current = true
          openInputBar(true)
        } else {
          keyboardAutoInputRef.current = false
        }
      }, [openInputBar, switchKeyboardIme])

      const closeKeyboardWindow = React.useCallback(() => {
        keyboardUi.setState({ keyboardOpen: false })
        setKeyboardOpen(false)
        void switchKeyboardIme(false)
        if (keyboardAutoInputRef.current) {
          keyboardAutoInputRef.current = false
          closeInputBar()
        }
      }, [closeInputBar, switchKeyboardIme])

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

      const toggleClipboardWindow = React.useCallback(() => {
        if (clipboardOpen) closeClipboardWindow()
        else setClipboardOpen(true)
      }, [clipboardOpen, closeClipboardWindow])

      const setSilentClipboard = React.useCallback(async (on) => {
        const controller = clipboardControllerRef.current
        if (on !== true) {
          storeSilentClipboard(false)
          setSilentClipboardOn(false)
          controller.setEnabled(false)
          return
        }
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
      }, [])

      const manualClipboardPull = React.useCallback(() => clipboardControllerRef.current.manualReadPhone(), [])
      const manualClipboardPush = React.useCallback(
        text => clipboardControllerRef.current.manualWritePhone(text),
        [],
      )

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
            diagnosticsEnabled = next
            setInfo(previous => (previous === null ? previous : { ...previous, debug: next }))
            fetch('/android/debug', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ on: next }),
            }).catch(() => { setDebugOn(!next); diagnosticsEnabled = !next })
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
          setSilent: setSilentClipboard,
          manualPull: manualClipboardPull,
          manualPush: manualClipboardPush,
        }
      }, [closeClipboardWindow, setSilentClipboard, manualClipboardPull, manualClipboardPush])

      React.useEffect(() => {
        if (!open && clipboardOpen) closeClipboardWindow()
      }, [open, clipboardOpen, closeClipboardWindow])

      React.useEffect(() => {
        const available = open && mode === MODE.ready
        clipboardControllerRef.current.setTarget({
          serial: activeDevice?.serial ?? null,
          available,
        })
        if (available) clipboardControllerRef.current.noteGesture()
      }, [open, mode, activeDevice?.serial])

      React.useEffect(() => {
        clipboardControllerRef.current.setEnabled(silentClipboardOn)
      }, [silentClipboardOn])

      React.useEffect(() => {
        if (!silentClipboardOn) return undefined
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
      }, [silentClipboardOn])

      React.useEffect(() => () => {
        clipboardControllerRef.current.setEnabled(false)
      }, [])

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

      const gestureRef = React.useRef(null)
      const liveDragRef = React.useRef(null)
      const multiRef = React.useRef(null)
      const multiNonceRef = React.useRef(null)
      const multiSeqRef = React.useRef(null)

      const notePointerKind = (kind) => {
        if (kind !== 'mouse' && kind !== 'touch') return
        if (pointerKindRef.current === kind) return
        pointerKindRef.current = kind
        setLastPointerKind(kind)
      }

      /**
       * Whether pointer events use the synthetic mouse path. The default touch
       * mode always uses touch gestures; mouse mode is an explicit opt-in.
       */
      const usesMousePointer = () => inputMode === INPUT_MODE.mouse

      const cancelMouseHover = () => {
        const state = mouseHoverRef.current
        if (state.timer !== null) {
          clearTimeout(state.timer)
          state.timer = null
        }
        state.pending = null
      }

      const flushMouseHover = () => {
        const state = mouseHoverRef.current
        state.timer = null
        const pending = state.pending
        state.pending = null
        if (pending === null || mouseRef.current !== null) return
        state.lastSentAt = Date.now()
        panelChannel.trySend('mouse', { action: 'hover', x: pending.x, y: pending.y })
      }

      const queueMouseHover = (x, y) => {
        const state = mouseHoverRef.current
        state.pending = { x, y }
        if (state.timer !== null) return
        const wait = Math.max(0, MOUSE_HOVER_INTERVAL_MS - (Date.now() - state.lastSentAt))
        if (wait === 0) {
          flushMouseHover()
          return
        }
        state.timer = setTimeout(() => {
          if (mouseRef.current !== null) {
            state.timer = null
            state.pending = null
            return
          }
          flushMouseHover()
        }, wait)
      }

      const flushMouseMove = (state) => {
        const pending = state.pending
        state.pending = null
        if (pending === null) return
        state.lastSentAt = Date.now()
        panelChannel.trySend('mouse', { action: 'move', x: pending.x, y: pending.y })
      }

      const queueMouseMove = (state) => {
        if (state.pending === null || state.timer !== null) return
        const wait = Math.max(0, MOUSE_MOVE_INTERVAL_MS - (Date.now() - state.lastSentAt))
        if (wait === 0) {
          flushMouseMove(state)
          return
        }
        state.timer = setTimeout(() => {
          state.timer = null
          if (mouseRef.current === state) flushMouseMove(state)
        }, wait)
      }

      const cancelMouseMove = (state) => {
        if (state.timer !== null) {
          clearTimeout(state.timer)
          state.timer = null
        }
        state.pending = null
      }

      const noteMouseError = (error) => {
        const message = typeof error?.message === 'string' && error.message !== ''
          ? error.message
          : String(error)
        setStatus(`鼠标回控失败：${message}`, 'error')
      }

      /** Ask the Host for its mouse backend before the first mouse event of a
       *  session. UHID is the default; the Host reports an SDK fallback. */
      const ensureMouseBackend = () => {
        const backend = mouseBackendRef.current
        if (backend.state !== 'idle' || !panelChannel.isOpen()) return
        backend.state = 'pending'
        const token = backend.token
        panelChannel.request('mouse', { action: 'enable' }).then(
          (body) => {
            if (mouseBackendRef.current !== backend || backend.token !== token) return
            backend.state = 'enabled'
            backend.mode = body?.mode === 'sdk' ? 'sdk' : 'uhid'
            if (backend.mode === 'sdk') {
              setStatus('鼠标模式（实验性）：当前设备不可用 UHID，已回退 SDK 鼠标注入', 'warning', { toast: '已回退 SDK 鼠标' })
            }
          },
          (error) => {
            if (mouseBackendRef.current !== backend || backend.token !== token) return
            backend.state = 'idle'
            backend.mode = null
            noteMouseError(error)
          },
        )
      }

      const disableMouseBackend = () => {
        const backend = mouseBackendRef.current
        const wasActive = backend.state !== 'idle'
        backend.token += 1
        backend.state = 'idle'
        backend.mode = null
        if (wasActive && panelChannel.isOpen()) {
          panelChannel.request('mouse', { action: 'disable' }).catch(() => {})
        }
      }

      /** Lift every held mouse button, e.g. on cancel, blur or mode switch. */
      const releaseMouseInput = (message = '') => {
        const state = mouseRef.current
        mouseRef.current = null
        if (state === null) return
        cancelMouseMove(state)
        const buttons = [...state.buttons]
        state.buttons.clear()
        if (buttons.length > 0 && panelChannel.isOpen()) {
          panelChannel.request('mouse', { action: 'release' }).catch(() => {})
        }
        try { state.surface?.releasePointerCapture?.(state.pointerId) } catch { /* ignore */ }
        if (message !== '') setStatus(message)
      }

      const cancelInputModePress = () => {
        const press = inputModePressRef.current
        inputModePressRef.current = null
        if (press !== null && press.timer !== null) clearTimeout(press.timer)
      }

      const openInputModeMenu = () => {
        cancelInputModePress()
        const rect = inputModeWrapRef.current?.getBoundingClientRect?.()
        if (rect !== undefined && rect.width > 0) {
          const width = Math.max(120, Math.min(210, panelWidth - 20))
          const left = Math.max(8, Math.min(rect.left, Math.max(8, window.innerWidth - width - 8)))
          const above = Math.max(0, rect.top - 10)
          const below = Math.max(0, window.innerHeight - rect.bottom - 10)
          if (above >= 140 || above >= below) {
            setInputModeMenuBox({ left, width, bottom: window.innerHeight - rect.top + 6, maxHeight: Math.max(80, above) })
          } else {
            setInputModeMenuBox({ left, width, top: rect.bottom + 6, maxHeight: Math.max(80, below) })
          }
        } else {
          setInputModeMenuBox(null)
        }
        setInputCapabilities(detectInputCapabilities())
        setInputModeMenuOpen(true)
      }

      const chooseInputMode = (next) => {
        if (next !== INPUT_MODE.touch && next !== INPUT_MODE.mouse) return
        cancelInputModePress()
        cancelMouseHover()
        releaseMouseInput()
        if (next === INPUT_MODE.touch) disableMouseBackend()
        setInputMode(next)
        storeInputMode(next)
        setInputModeMenuOpen(false)
        if (next === INPUT_MODE.mouse && view !== VIEW.video) {
          setStatus(
            '输入模式：鼠标（实验性）· 需要视频流，当前图片流下点击仍按触摸发送',
            'warning',
            { toast: '鼠标模式需要视频流' },
          )
        } else {
          setStatus(`输入模式：${INPUT_MODE_LABEL[next]}`, 'info', { toast: `输入模式：${INPUT_MODE_LABEL[next]}` })
        }
      }

      // Long press (or the context-menu key / right click) on the control
      // button opens the mode menu; a short click still toggles control.
      const onInputModePointerDown = (event) => {
        if (event.button !== undefined && event.button !== 0) return
        inputModeSuppressClickRef.current = false
        cancelInputModePress()
        const press = {
          pointerId: event.pointerId,
          startX: event.clientX,
          startY: event.clientY,
          timer: null,
        }
        press.timer = setTimeout(() => {
          press.timer = null
          if (inputModePressRef.current !== press) return
          inputModePressRef.current = null
          inputModeSuppressClickRef.current = true
          openInputModeMenu()
        }, INPUT_MODE_LONG_PRESS_MS)
        inputModePressRef.current = press
      }

      const onInputModePointerMove = (event) => {
        const press = inputModePressRef.current
        if (press === null || press.pointerId !== event.pointerId) return
        if (Math.hypot(event.clientX - press.startX, event.clientY - press.startY) > 8) cancelInputModePress()
      }

      const onInputModePointerEnd = () => {
        cancelInputModePress()
      }

      const onInputModeClick = (event) => {
        const suppressed = inputModeSuppressClickRef.current
        inputModeSuppressClickRef.current = false
        if (suppressed && event.detail !== 0) return
        setControl(value => !value)
      }

      const onInputModeContextMenu = (event) => {
        event.preventDefault()
        event.stopPropagation()
        inputModeSuppressClickRef.current = true
        openInputModeMenu()
      }

      const armSingleLongPress = (gesture) => {
        if (gesture.longPressTimer !== undefined && gesture.longPressTimer !== null) {
          clearTimeout(gesture.longPressTimer)
        }
        gesture.longPressTimer = setTimeout(() => {
          gesture.longPressTimer = null
          if (gestureRef.current !== gesture || multiRef.current !== null) return
          if (gesture.moved || gesture.longPressSent) return
          gesture.longPressSent = true
          beginLiveDrag(gesture.startNormX, gesture.startNormY, gesture.startX, gesture.startY)
        }, LONG_PRESS_TRIGGER_MS)
      }

      const clearSingleLongPress = (gesture) => {
        if (gesture !== null && gesture !== undefined
          && gesture.longPressTimer !== undefined && gesture.longPressTimer !== null) {
          clearTimeout(gesture.longPressTimer)
          gesture.longPressTimer = null
        }
      }

      const syncMultiMarkers = (session) => {
        if (session === null || session.closed) {
          setMultiPoints([])
          return
        }
        const points = []
        for (const entry of session.pointers.values()) {
          if (entry.lifted) continue
          points.push({ id: entry.browserId, x: entry.localX, y: entry.localY })
        }
        setMultiPoints(points)
      }

      const closeMultiSession = (session, silent = false) => {
        if (session === null || session.closed) return
        session.closed = true
        if (session.timer !== null) {
          clearTimeout(session.timer)
          session.timer = null
        }
        if (multiRef.current === session) multiRef.current = null
        if (!silent) {
          setMultiPoints([])
          setGesture(null)
        }
      }

      const applyRestoredGesture = (gesture) => {
        if (gesture === null || gesture === undefined) {
          gestureRef.current = null
          return
        }
        gestureRef.current = gesture
        clearSingleLongPress(gesture)
        if (gesture.longPressSent !== true && gesture.moved !== true) armSingleLongPress(gesture)
        if (gesture.moved === true) {
          setGesture({
            startX: gesture.startX,
            startY: gesture.startY,
            x: gesture.lastX ?? gesture.startX,
            y: gesture.lastY ?? gesture.startY,
          })
        }
      }

      const finishMultiSession = (session) => {
        if (session === null || session.closed) return
        closeMultiSession(session)
        session.pointers.clear()
        gestureRef.current = null
        setStatus('')
      }

      const restoreVirtualSingle = (session) => {
        if (session === null || session.closed) return
        const gesture = session.backup?.gesture ?? null
        closeMultiSession(session)
        session.pointers.clear()
        applyRestoredGesture(gesture)
        const live = liveDragRef.current
        if (live !== null && live.active === true) setStatus(live.moved ? '拖动中…' : '长按中…')
      }

      /**
       * Drop a multi-touch session and lift everything that may have reached
       * the phone. `releaseEntries` covers an uncertain initial batch: each
       * pointer is released separately so an unknown id cannot reject the
       * whole cleanup batch.
       */
      const abortMultiSession = (session, options = {}) => {
        if (session === null || session.closed) return
        const {
          message = '',
          silent = false,
          tone = 'info',
          toast,
          releaseEntries = [],
          releaseVirtual = true,
        } = options
        const entries = [...session.pointers.values()]
        closeMultiSession(session, silent)
        session.pointers.clear()
        gestureRef.current = null
        const confirmed = []
        const uncertain = []
        for (const entry of entries) {
          if (entry.virtual) continue
          if (entry.down === true) {
            confirmed.push({ pointerId: entry.protocolId, action: 'up', x: entry.x, y: entry.y })
            entry.down = false
            entry.dirty = false
          } else if (releaseEntries.includes(entry)) {
            uncertain.push({ pointerId: entry.protocolId, action: 'up', x: entry.x, y: entry.y })
          }
        }
        if (panelChannel.isOpen()) {
          if (confirmed.length > 0) panelChannel.trySend('touch', { events: confirmed })
          for (const event of uncertain) panelChannel.trySend('touch', { events: [event] })
        }
        if (releaseVirtual) {
          const live = liveDragRef.current
          const virtual = entries.find(entry => entry.virtual === true && entry.lifted !== true)
          if (virtual !== undefined && live !== null && live.active === true) {
            endLiveDrag(
              virtual.x,
              virtual.y,
              session.backup?.gesture?.startNormX ?? virtual.x,
              session.backup?.gesture?.startNormY ?? virtual.y,
              800,
            )
          }
        }
        if (!silent && message !== '') {
          setStatus(message, tone, toast === undefined ? undefined : { toast })
        }
      }

      /** Restore the first pointer's single-finger path after a definite
       *  rejection (nothing was injected for the multi-touch batch). */
      const failInitialMulti = (session, message) => {
        if (session === null || session.closed) return
        const entries = [...session.pointers.values()]
        const gesture = session.backup?.gesture ?? null
        const first = gesture === null
          ? undefined
          : entries.find(entry => entry.browserId === gesture.pointerId)
        closeMultiSession(session)
        session.pointers.clear()
        if (first !== undefined && first.lifted !== true) {
          applyRestoredGesture(gesture)
        } else {
          gestureRef.current = null
        }
        if (message !== '') setStatus(message, 'warning', { toast: '多点触控不可用' })
      }

      const flushMultiMoves = (session) => {
        if (session === null || session.closed || multiRef.current !== session) return
        const events = []
        for (const entry of session.pointers.values()) {
          if (entry.virtual || entry.lifted || entry.down !== true || entry.dirty !== true) continue
          entry.dirty = false
          events.push({ pointerId: entry.protocolId, action: 'move', x: entry.x, y: entry.y })
        }
        if (events.length === 0) return
        if (!panelChannel.trySend('touch', { events })) {
          abortMultiSession(session, { message: '多点触控连接已断开，请重试', tone: 'error' })
        }
      }

      const queueMultiFlush = (session) => {
        if (session === null || session.closed || multiRef.current !== session || session.timer !== null) return
        session.timer = setTimeout(() => {
          session.timer = null
          flushMultiMoves(session)
        }, MULTI_MOVE_INTERVAL_MS)
      }

      const allocateMultiPointerId = (session) => {
        if (session.pointers.size >= MAX_TOUCH_POINTERS) return null
        if (multiNonceRef.current === null) multiNonceRef.current = makeTouchPrefix()
        if (multiSeqRef.current === null) multiSeqRef.current = Math.floor(Math.random() * 0x100000)
        const sequence = multiSeqRef.current
        multiSeqRef.current = (sequence + 1) % 0x100000
        // Prefix is uint32; shifting by 20 bits keeps ids within 2^52.
        return multiNonceRef.current * 0x100000 + sequence
      }

      const newRawEntry = (session, browserId, x, y, localX, localY) => {
        const protocolId = allocateMultiPointerId(session)
        if (protocolId === null) return null
        const entry = {
          browserId,
          protocolId,
          virtual: false,
          x,
          y,
          localX,
          localY,
          down: false,
          downInFlight: false,
          dirty: false,
          lifted: false,
        }
        session.pointers.set(browserId, entry)
        return entry
      }

      const sendPendingDowns = (session) => {
        const batch = []
        for (const entry of session.pointers.values()) {
          if (entry.virtual || entry.lifted || entry.down === true || entry.downInFlight === true) continue
          batch.push(entry)
        }
        if (batch.length === 0) return true
        const events = batch.map(entry => ({
          pointerId: entry.protocolId,
          action: 'down',
          x: entry.x,
          y: entry.y,
        }))
        if (!panelChannel.trySend('touch', { events })) return false
        for (const entry of batch) {
          entry.down = true
          entry.dirty = true
        }
        return true
      }

      const checkMultiAfterChange = (session) => {
        if (session === null || session.closed || multiRef.current !== session) return
        const entries = [...session.pointers.values()]
        const active = entries.filter(entry => entry.lifted !== true)
        const inFlight = entries.some(entry => entry.downInFlight === true)
        if (session.phase === 'active') {
          if (active.length === 0) {
            finishMultiSession(session)
          } else if (active.length === 1 && active[0].virtual) {
            restoreVirtualSingle(session)
          }
          return
        }
        // waiting-hold / arming: the initial-down callback finishes the
        // session when no active pointers remain and nothing is in flight.
        if (active.length === 0) {
          if (!inFlight) finishMultiSession(session)
          return
        }
        if (active.length === 1 && active[0].virtual && !inFlight) {
          restoreVirtualSingle(session)
        }
      }

      const beginInitialDownloads = (session) => {
        if (session === null || session.closed || multiRef.current !== session) return
        const batch = []
        for (const entry of session.pointers.values()) {
          if (entry.virtual || entry.lifted || entry.down === true || entry.downInFlight === true) continue
          batch.push(entry)
        }
        if (batch.length === 0) {
          checkMultiAfterChange(session)
          return
        }
        if (!panelChannel.isOpen()) {
          failInitialMulti(session, '多点触控需要可用的面板 WebSocket')
          return
        }
        session.phase = 'arming'
        for (const entry of batch) entry.downInFlight = true
        const events = batch.map(entry => ({
          pointerId: entry.protocolId,
          action: 'down',
          x: entry.x,
          y: entry.y,
        }))
        panelChannel.request('touch', { events }).then(
          () => {
            for (const entry of batch) entry.downInFlight = false
            if (session.closed) {
              // Cancelled/aborted while the batch was in flight: every
              // pointer in it has now gone down on the phone.
              if (panelChannel.isOpen()) {
                panelChannel.trySend('touch', {
                  events: batch.map(entry => ({
                    pointerId: entry.protocolId,
                    action: 'up',
                    x: entry.x,
                    y: entry.y,
                  })),
                })
              }
              return
            }
            const ups = []
            for (const entry of batch) {
              if (entry.lifted === true) {
                ups.push({ pointerId: entry.protocolId, action: 'up', x: entry.x, y: entry.y })
                session.pointers.delete(entry.browserId)
              } else {
                entry.down = true
                entry.dirty = true
              }
            }
            if (ups.length > 0
              && panelChannel.isOpen()
              && !panelChannel.trySend('touch', { events: ups })) {
              abortMultiSession(session, { message: '多点触控连接已断开，请重试', tone: 'error' })
              return
            }
            session.phase = 'active'
            if (!sendPendingDowns(session)) {
              abortMultiSession(session, { message: '多点触控连接已断开，请重试', tone: 'error' })
              return
            }
            syncMultiMarkers(session)
            checkMultiAfterChange(session)
            if (session.closed) return
            setStatus('多点触控中…')
            queueMultiFlush(session)
          },
          (error) => {
            for (const entry of batch) entry.downInFlight = false
            const definitive = error?.unsent === true || error?.status === 400 || error?.status === 409
            if (session.closed) {
              if (!definitive && panelChannel.isOpen()) {
                for (const entry of batch) {
                  panelChannel.trySend('touch', {
                    events: [{ pointerId: entry.protocolId, action: 'up', x: entry.x, y: entry.y }],
                  })
                }
              }
              return
            }
            if (definitive) {
              failInitialMulti(session, '多点触控需要视频控制通道')
            } else {
              abortMultiSession(session, {
                message: '多点触控失败，请重试',
                tone: 'error',
                releaseEntries: batch,
              })
            }
          },
        )
      }

      const addRawMultiEntry = (session, event, surface) => {
        if (session.pointers.has(event.pointerId)) return false
        const point = elementPoint(event, surface)
        const x = Math.min(1, Math.max(0, point.x / point.width))
        const y = Math.min(1, Math.max(0, point.y / point.height))
        const entry = newRawEntry(session, event.pointerId, x, y, point.localX, point.localY)
        if (entry === null) {
          setStatus(`最多同时支持 ${MAX_TOUCH_POINTERS} 个触点`, 'warning')
          return false
        }
        syncMultiMarkers(session)
        if (session.phase === 'active') {
          if (!sendPendingDowns(session)) {
            abortMultiSession(session, { message: '多点触控连接已断开，请重试', tone: 'error' })
            return false
          }
          queueMultiFlush(session)
        }
        return true
      }

      const moveMultiPointer = (event) => {
        const session = multiRef.current
        if (session === null || session.closed) return
        const entry = session.pointers.get(event.pointerId)
        if (entry === undefined || entry.lifted === true) return
        const point = elementPoint(event, event.currentTarget)
        const x = Math.min(1, Math.max(0, point.x / point.width))
        const y = Math.min(1, Math.max(0, point.y / point.height))
        entry.x = x
        entry.y = y
        entry.localX = point.localX
        entry.localY = point.localY
        const gesture = session.backup?.gesture
        if (gesture !== null && gesture !== undefined && gesture.pointerId === entry.browserId) {
          gesture.lastNormX = x
          gesture.lastNormY = y
          gesture.lastX = point.localX
          gesture.lastY = point.localY
          if (!gesture.moved && Math.hypot(point.localX - gesture.startX, point.localY - gesture.startY) > 8) {
            gesture.moved = true
            clearSingleLongPress(gesture)
          }
        }
        if (entry.virtual) {
          moveLiveDrag(x, y)
        } else {
          entry.dirty = true
          if (entry.down === true) queueMultiFlush(session)
        }
        syncMultiMarkers(session)
      }

      const endMultiPointer = (event) => {
        const session = multiRef.current
        if (session === null || session.closed) return
        const entry = session.pointers.get(event.pointerId)
        if (entry === undefined || entry.lifted === true) return
        const point = elementPoint(event, event.currentTarget)
        entry.x = Math.min(1, Math.max(0, point.x / point.width))
        entry.y = Math.min(1, Math.max(0, point.y / point.height))
        entry.localX = point.localX
        entry.localY = point.localY
        entry.lifted = true
        syncMultiMarkers(session)
        if (entry.virtual) {
          const gesture = session.backup?.gesture
          endLiveDrag(
            entry.x,
            entry.y,
            gesture?.startNormX ?? entry.x,
            gesture?.startNormY ?? entry.y,
            Math.max(200, Date.now() - (gesture?.time ?? Date.now())),
          )
          session.pointers.delete(entry.browserId)
          if (session.phase !== 'active') {
            abortMultiSession(session, { releaseVirtual: false })
            return
          }
          checkMultiAfterChange(session)
          return
        }
        if (entry.down === true) {
          entry.dirty = false
          entry.down = false
          flushMultiMoves(session)
          if (session.closed) return
          const up = { pointerId: entry.protocolId, action: 'up', x: entry.x, y: entry.y }
          if (!panelChannel.trySend('touch', { events: [up] })) {
            session.pointers.delete(entry.browserId)
            abortMultiSession(session, { message: '多点触控连接已断开，请重试', tone: 'error' })
            return
          }
          session.pointers.delete(entry.browserId)
          checkMultiAfterChange(session)
          return
        }
        if (entry.downInFlight === true) return
        session.pointers.delete(entry.browserId)
        checkMultiAfterChange(session)
      }

      const onPointerDown = (event) => {
        if (!control) return
        cancelMouseHover()
        // Side buttons are forwarded by the capture-phase mouse listener
        // below. Never let them also start a touch gesture.
        if (event.button === 3 || event.button === 4) return
        const surface = event.currentTarget
        const pointerKind = pointerKindOf(event.pointerType)
        notePointerKind(pointerKind)
        const buttonName = MOUSE_BUTTON_NAMES[event.button]
        const wantsMouse = usesMousePointer()
        const mouseUsable = view === VIEW.video && frameReady && panelChannel.isOpen()
        if (wantsMouse) {
          if (buttonName !== undefined && mouseUsable) {
            const activeMouse = mouseRef.current
            if (activeMouse !== null) {
              if (activeMouse.pointerId !== event.pointerId || activeMouse.buttons.has(buttonName)) {
                event.preventDefault()
                return
              }
              const point = elementPoint(event, surface)
              const x = Math.min(1, Math.max(0, point.x / point.width))
              const y = Math.min(1, Math.max(0, point.y / point.height))
              activeMouse.buttons.add(buttonName)
              activeMouse.lastX = x
              activeMouse.lastY = y
              activeMouse.pending = null
              cancelMouseHover()
              ensureMouseBackend()
              panelChannel.request('mouse', { action: 'down', x, y, button: buttonName }).catch(noteMouseError)
              event.preventDefault()
              return
            }
            if (gestureRef.current !== null || liveDragRef.current !== null || multiRef.current !== null) {
              event.preventDefault()
              return
            }
            const point = elementPoint(event, surface)
            const x = Math.min(1, Math.max(0, point.x / point.width))
            const y = Math.min(1, Math.max(0, point.y / point.height))
            mouseRef.current = {
              pointerId: event.pointerId,
              surface,
              buttons: new Set([buttonName]),
              startX: point.localX,
              startY: point.localY,
              lastX: x,
              lastY: y,
              moved: false,
              timer: null,
              pending: null,
              lastSentAt: 0,
            }
            cancelMouseHover()
            ensureMouseBackend()
            try { surface.setPointerCapture?.(event.pointerId) } catch { /* ignore */ }
            // A touch point in manual mouse mode has no hover phase: position
            // the remote pointer before pressing so hover-aware apps see it.
            if (event.pointerType !== 'mouse') {
              panelChannel.trySend('mouse', { action: 'hover', x, y })
            }
            panelChannel.request('mouse', { action: 'down', x, y, button: buttonName }).catch(noteMouseError)
            event.preventDefault()
            return
          }
          if (event.button !== 0) {
            setStatus(
              mouseUsable ? '该鼠标按键未处理' : '鼠标回控需要视频流与可用的面板连接',
              mouseUsable ? 'info' : 'error',
              mouseUsable ? undefined : { toast: '鼠标回控不可用' },
            )
            event.preventDefault()
            return
          }
          // Mouse mode without a usable video control channel falls through
          // to the touch path so image mode keeps its adb tap/swipe fallback.
        } else if (event.pointerType === 'mouse' && event.button !== 0) {
          // Touch mode keeps primary clicks on the touch path; other mouse
          // buttons must not start a touch gesture.
          return
        }
        if (mouseRef.current !== null) {
          // Never mix a touch pointer with a held mouse button.
          event.preventDefault()
          return
        }
        const activeMulti = multiRef.current
        if (activeMulti !== null) {
          if (activeMulti.closed) return
          if (activeMulti.pointers.has(event.pointerId)) {
            event.preventDefault()
            return
          }
          try { surface.setPointerCapture?.(event.pointerId) } catch { /* ignore */ }
          addRawMultiEntry(activeMulti, event, surface)
          event.preventDefault()
          return
        }
        const existing = gestureRef.current
        const live = liveDragRef.current
        if (existing !== null || (live !== null && live.active === true)) {
          event.preventDefault()
          if (existing !== null && existing.pointerId === event.pointerId) return
          if (view !== VIEW.video || !panelChannel.isOpen()) {
            setStatus('多点触控需要视频流和可用的面板 WebSocket', 'warning', { toast: '多点触控不可用' })
            return
          }
          if (existing === null) {
            setStatus('多点触控暂不可用', 'warning', { toast: '多点触控不可用' })
            return
          }
          if (live !== null && live.active === true
            && (live.fallback || live.holdFailed || live.release !== null)) {
            setStatus('多点触控需要视频控制通道', 'warning', { toast: '多点触控不可用' })
            return
          }
          try { surface.setPointerCapture?.(event.pointerId) } catch { /* ignore */ }
          const session = {
            closed: false,
            phase: live !== null && live.active === true && !live.holdDone ? 'waiting-hold' : 'arming',
            pointers: new Map(),
            backup: { gesture: existing, live: live !== null && live.active === true ? live : null },
            timer: null,
          }
          const point = elementPoint(event, surface)
          const x = Math.min(1, Math.max(0, point.x / point.width))
          const y = Math.min(1, Math.max(0, point.y / point.height))
          if (live !== null && live.active === true) {
            session.pointers.set(existing.pointerId, {
              browserId: existing.pointerId,
              protocolId: null,
              virtual: true,
              x: live.lastX,
              y: live.lastY,
              localX: existing.lastX ?? existing.startX,
              localY: existing.lastY ?? existing.startY,
              down: true,
              downInFlight: false,
              dirty: false,
              lifted: false,
            })
            if (newRawEntry(session, event.pointerId, x, y, point.localX, point.localY) === null) {
              setStatus(`最多同时支持 ${MAX_TOUCH_POINTERS} 个触点`, 'warning')
              return
            }
          } else {
            newRawEntry(
              session,
              existing.pointerId,
              existing.lastNormX ?? existing.startNormX,
              existing.lastNormY ?? existing.startNormY,
              existing.lastX ?? existing.startX,
              existing.lastY ?? existing.startY,
            )
            if (newRawEntry(session, event.pointerId, x, y, point.localX, point.localY) === null) {
              setStatus(`最多同时支持 ${MAX_TOUCH_POINTERS} 个触点`, 'warning')
              return
            }
          }
          clearSingleLongPress(existing)
          multiRef.current = session
          gestureRef.current = null
          setGesture(null)
          setMarker(null)
          syncMultiMarkers(session)
          if (session.phase === 'waiting-hold') {
            live.holdWaiters.push((ok) => {
              if (multiRef.current !== session || session.closed) return
              if (!ok || live.active !== true || live.fallback || live.holdFailed || live.release !== null) {
                failInitialMulti(session, live.fallback ? '多点触控需要视频控制通道' : '')
                return
              }
              beginInitialDownloads(session)
            })
            return
          }
          beginInitialDownloads(session)
          return
        }
        const point = elementPoint(event, surface)
        gestureRef.current = {
          pointerId: event.pointerId,
          startX: point.localX,
          startY: point.localY,
          startNormX: Math.min(1, Math.max(0, point.x / point.width)),
          startNormY: Math.min(1, Math.max(0, point.y / point.height)),
          lastX: point.localX,
          lastY: point.localY,
          lastNormX: Math.min(1, Math.max(0, point.x / point.width)),
          lastNormY: Math.min(1, Math.max(0, point.y / point.height)),
          time: Date.now(),
          moved: false,
        }
        surface.setPointerCapture?.(event.pointerId)
        setMarker(null)
        setGesture({ startX: point.localX, startY: point.localY, x: point.localX, y: point.localY })
        armSingleLongPress(gestureRef.current)
        event.preventDefault()
      }

      const onPointerMove = (event) => {
        const activeMouse = mouseRef.current
        if (activeMouse !== null) {
          if (activeMouse.pointerId !== event.pointerId) {
            event.preventDefault()
            return
          }
          const point = elementPoint(event, event.currentTarget)
          const x = Math.min(1, Math.max(0, point.x / point.width))
          const y = Math.min(1, Math.max(0, point.y / point.height))
          activeMouse.lastX = x
          activeMouse.lastY = y
          if (!activeMouse.moved
            && Math.hypot(point.localX - activeMouse.startX, point.localY - activeMouse.startY) > 2) {
            activeMouse.moved = true
          }
          activeMouse.pending = { x, y }
          queueMouseMove(activeMouse)
          event.preventDefault()
          return
        }
        if (pointerKindOf(event.pointerType) === 'mouse') notePointerKind('mouse')
        const session = multiRef.current
        if (session !== null) {
          if (!session.closed) moveMultiPointer(event)
          event.preventDefault()
          return
        }
        const gesture = gestureRef.current
        if (gesture === null) {
          // Button-less hover updates the synthetic pointer. Only a real mouse
          // pointer hover is forwarded, and never while a touch gesture or
          // long-press drag owns the control channel.
          if (control && event.pointerType === 'mouse' && usesMousePointer()
            && view === VIEW.video && frameReady && panelChannel.isOpen()
            && liveDragRef.current === null) {
            const point = elementPoint(event, event.currentTarget)
            const x = Math.min(1, Math.max(0, point.x / point.width))
            const y = Math.min(1, Math.max(0, point.y / point.height))
            ensureMouseBackend()
            queueMouseHover(x, y)
          }
          return
        }
        if (gesture.pointerId !== event.pointerId) {
          event.preventDefault()
          return
        }
        const point = elementPoint(event, event.currentTarget)
        const x = Math.min(1, Math.max(0, point.x / point.width))
        const y = Math.min(1, Math.max(0, point.y / point.height))
        gesture.lastNormX = x
        gesture.lastNormY = y
        gesture.lastX = point.localX
        gesture.lastY = point.localY
        if (!gesture.moved && Math.hypot(point.localX - gesture.startX, point.localY - gesture.startY) > 8) {
          gesture.moved = true
          clearSingleLongPress(gesture)
        }
        if (gesture.moved) setGesture({ startX: gesture.startX, startY: gesture.startY, x: point.localX, y: point.localY })
        const live = liveDragRef.current
        if (live !== null && live.active === true) {
          moveLiveDrag(x, y)
        }
        event.preventDefault()
      }

      const onPointerUp = (event) => {
        const activeMouse = mouseRef.current
        if (activeMouse !== null) {
          if (activeMouse.pointerId !== event.pointerId) {
            event.preventDefault()
            return
          }
          const buttonName = MOUSE_BUTTON_NAMES[event.button]
            ?? (activeMouse.buttons.size === 1 ? [...activeMouse.buttons][0] : undefined)
          event.preventDefault()
          if (buttonName === undefined || !activeMouse.buttons.has(buttonName)) return
          const point = elementPoint(event, event.currentTarget)
          const x = Math.min(1, Math.max(0, point.x / point.width))
          const y = Math.min(1, Math.max(0, point.y / point.height))
          activeMouse.lastX = x
          activeMouse.lastY = y
          activeMouse.buttons.delete(buttonName)
          cancelMouseMove(activeMouse)
          panelChannel.request('mouse', { action: 'up', x, y, button: buttonName }).catch(noteMouseError)
          if (activeMouse.buttons.size === 0) {
            mouseRef.current = null
            try { event.currentTarget.releasePointerCapture?.(event.pointerId) } catch { /* ignore */ }
            if (activeMouse.moved) setStatus('已拖动', 'info', { toast: false })
            else if (buttonName === 'left') setStatus('已点击', 'info', { toast: false })
            else if (buttonName === 'right') setStatus('已右键', 'info', { toast: false })
            else setStatus('已中键', 'info', { toast: false })
          }
          return
        }
        const session = multiRef.current
        if (session !== null) {
          if (!session.closed) endMultiPointer(event)
          event.preventDefault()
          return
        }
        const gesture = gestureRef.current
        if (gesture === null) return
        if (gesture.pointerId !== event.pointerId) {
          event.preventDefault()
          return
        }
        gestureRef.current = null
        setGesture(null)
        if (gesture.longPressTimer !== undefined && gesture.longPressTimer !== null) {
          clearTimeout(gesture.longPressTimer)
          gesture.longPressTimer = null
        }
        const surface = event.currentTarget
        const point = elementPoint(event, surface)
        const endX = Math.min(1, Math.max(0, point.x / point.width))
        const endY = Math.min(1, Math.max(0, point.y / point.height))
        if (gesture.longPressSent === true) {
          // The finger went down early: lift it at the release point.
          endLiveDrag(endX, endY, gesture.startNormX, gesture.startNormY, Math.max(200, Date.now() - gesture.time))
          event.preventDefault()
          return
        }
        if (!gesture.moved) {
          sendTap(endX, endY, point.localX, point.localY)
        } else {
          const durationMs = Math.min(1_500, Math.max(80, Date.now() - gesture.time))
          sendSwipe({ x: gesture.startNormX, y: gesture.startNormY }, { x: endX, y: endY }, durationMs)
        }
        event.preventDefault()
      }

      const onPointerCancel = (event) => {
        const activeMouse = mouseRef.current
        if (activeMouse !== null) {
          if (activeMouse.pointerId === event.pointerId) releaseMouseInput()
          event.preventDefault()
          return
        }
        const session = multiRef.current
        if (session !== null) {
          if (!session.closed) abortMultiSession(session, { message: '多点触控已取消', toast: false })
          event.preventDefault()
          return
        }
        const gesture = gestureRef.current
        if (gesture === null || gesture.pointerId !== event.pointerId) return
        clearSingleLongPress(gesture)
        gestureRef.current = null
        setGesture(null)
        const live = liveDragRef.current
        if (live !== null && live.active === true) endLiveDrag(live.lastX, live.lastY, live.lastX, live.lastY, 800)
      }

      const onLostPointerCapture = (event) => {
        const activeMouse = mouseRef.current
        if (activeMouse !== null) {
          if (activeMouse.pointerId === event.pointerId) releaseMouseInput()
          return
        }
        const session = multiRef.current
        if (session !== null) {
          const entry = session.pointers.get(event.pointerId)
          if (!session.closed && entry !== undefined && entry.lifted !== true) {
            abortMultiSession(session, { message: '多点触控已取消', toast: false })
          }
          return
        }
        const gesture = gestureRef.current
        if (gesture === null || gesture.pointerId !== event.pointerId) return
        clearSingleLongPress(gesture)
        gestureRef.current = null
        setGesture(null)
        const live = liveDragRef.current
        if (live !== null && live.active === true) endLiveDrag(live.lastX, live.lastY, live.lastX, live.lastY, 800)
      }

      const onSurfaceContextMenu = (event) => {
        if (!control || inputMode === INPUT_MODE.touch) return
        // Mouse mode turns the right click (or a long press) into a
        // remote action; never open the host page menu over the mirror.
        event.preventDefault()
      }

      const onSurfaceMouseDown = (event) => {
        if (!control || inputMode === INPUT_MODE.touch) return
        if (event.button === 1 || event.button === 2) event.preventDefault()
      }

      const onSurfacePointerLeave = () => {
        cancelMouseHover()
      }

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

      // Drag support: press and move to reposition, release without moving to
      // activate. Positions are clamped to the viewport and persisted.
      const beginDrag = (event, ref, dragRef) => {
        const element = ref.current
        if (element === null) return
        const rect = element.getBoundingClientRect()
        dragRef.current = {
          pointerId: event.pointerId,
          offsetX: event.clientX - rect.left,
          offsetY: event.clientY - rect.top,
          startX: event.clientX,
          startY: event.clientY,
          moved: false,
          last: { x: rect.left, y: rect.top },
        }
        element.setPointerCapture?.(event.pointerId)
        event.preventDefault()
      }

      const moveDrag = (event, ref, dragRef, setPosition) => {
        const drag = dragRef.current
        if (drag === null || drag.pointerId !== event.pointerId) return
        const dx = event.clientX - drag.startX
        const dy = event.clientY - drag.startY
        if (!drag.moved && Math.hypot(dx, dy) < 4) return
        drag.moved = true
        const element = ref.current
        const width = element?.offsetWidth ?? 52
        const height = element?.offsetHeight ?? 52
        const next = clampPosition(event.clientX - drag.offsetX, event.clientY - drag.offsetY, width, height)
        drag.last = next
        setPosition(next)
      }

      const endDrag = (event, dragRef, key) => {
        const drag = dragRef.current
        dragRef.current = null
        if (drag === null || drag.pointerId !== event.pointerId) return null
        if (drag.moved && key !== null) storePosition(key, drag.last)
        return drag
      }

      const onButtonPointerDown = (event) => beginDrag(event, buttonRef, buttonDragRef)
      const onButtonPointerMove = (event) => moveDrag(event, buttonRef, buttonDragRef, setAnchor)
      const onButtonPointerUp = (event) => {
        const drag = endDrag(event, buttonDragRef, ANCHOR_POS_KEY)
        if (drag !== null && !drag.moved) {
          setFrameReadyKey(null)
          setControl(true)
          setOpen(true)
        }
      }
      const onPanelPointerDown = (event) => {
        if (event.button !== undefined && event.button !== 0) return
        const header = panelHeaderRef.current
        const target = event.target
        if (header === null || !(target instanceof Node) || !header.contains(target)) return
        // Never start a drag from a button or an open popup.
        if (target instanceof Element && target.closest('button, .dsh-android-popup') !== null) return
        beginDrag(event, panelRef, panelDragRef)
      }
      const onPanelPointerMove = (event) => {
        moveDrag(event, panelRef, panelDragRef, (next) => {
          setPanelPosition(next)
        })
      }
      const onPanelPointerUp = (event) => { endDrag(event, panelDragRef, null) }

      // Rail buttons double as the panel drag handles: a press that moves at
      // least 4px drags the panel (mouse/pen only, so touch can still scroll
      // the expanded list), while a shorter press stays a normal click.
      const RAIL_DRAG_THRESHOLD = 4
      const railPointerDown = (event) => {
        if (event.button !== undefined && event.button !== 0) return
        if (event.pointerType === 'touch') return
        if (event.currentTarget?.disabled === true) return
        const panel = panelRef.current
        if (panel === null) return
        const rect = panel.getBoundingClientRect()
        railDragRef.current = {
          pointerId: event.pointerId,
          startX: event.clientX,
          startY: event.clientY,
          panelX: rect.left,
          panelY: rect.top,
          width: rect.width,
          height: rect.height,
          moved: false,
        }
        railSuppressClickRef.current = false
        // Capture immediately (without preventDefault) so a drag that starts
        // at the button's outer edge still receives pointermove after leaving
        // the 32px circle; plain clicks and the control long-press are intact.
        try { event.currentTarget?.setPointerCapture?.(event.pointerId) } catch { /* ignore */ }
      }
      const railPointerMove = (event) => {
        const drag = railDragRef.current
        if (drag === null || drag.pointerId !== event.pointerId) return
        if (!drag.moved) {
          if (Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) < RAIL_DRAG_THRESHOLD) return
          drag.moved = true
          cancelInputModePress()
          setInputModeMenuOpen(false)
          setAboutOpen(false)
          setAboutBox(null)
          setDeviceSwitcherOpen(false)
          setDeviceBox(null)
        }
        const next = clampPanelPosition(
          drag.panelX + event.clientX - drag.startX,
          drag.panelY + event.clientY - drag.startY,
          drag.width,
          drag.height,
          SIDEBAR_REACH,
        )
        setPanelPosition(next)
      }
      const railPointerUp = (event) => {
        const drag = railDragRef.current
        if (drag === null || drag.pointerId !== event.pointerId) return
        railDragRef.current = null
        if (!drag.moved) return
        railSuppressClickRef.current = true
        window.setTimeout(() => { railSuppressClickRef.current = false }, 0)
      }
      const railPointerCancel = (event) => {
        const drag = railDragRef.current
        if (drag === null || drag.pointerId !== event.pointerId) return
        railDragRef.current = null
      }
      const railClick = (handler) => (event) => {
        if (railSuppressClickRef.current) {
          railSuppressClickRef.current = false
          event.preventDefault()
          event.stopPropagation()
          return
        }
        handler(event)
      }

      // Top-center floating drag bar: hidden above the top edge until its
      // hover strip is hovered or the handle is keyboard-focused, then slides
      // down. Pressing and dragging moves the panel; arrows nudge it.
      const dragBarPointerDown = (event) => {
        if (event.button !== undefined && event.button !== 0) return
        const panel = panelRef.current
        if (panel === null) return
        const rect = panel.getBoundingClientRect()
        dragBarDragRef.current = {
          pointerId: event.pointerId,
          startX: event.clientX,
          startY: event.clientY,
          panelX: rect.left,
          panelY: rect.top,
          width: rect.width,
          height: rect.height,
          moved: false,
        }
        setDragBarDragging(true)
        try { event.currentTarget?.setPointerCapture?.(event.pointerId) } catch { /* ignore */ }
      }
      const dragBarPointerMove = (event) => {
        const drag = dragBarDragRef.current
        if (drag === null || drag.pointerId !== event.pointerId) return
        if (!drag.moved) {
          if (Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) < RAIL_DRAG_THRESHOLD) return
          drag.moved = true
          setInputModeMenuOpen(false)
          setAboutOpen(false)
          setAboutBox(null)
          setDeviceSwitcherOpen(false)
          setDeviceBox(null)
        }
        const next = clampPanelPosition(
          drag.panelX + event.clientX - drag.startX,
          drag.panelY + event.clientY - drag.startY,
          drag.width,
          drag.height,
          SIDEBAR_REACH,
        )
        setPanelPosition(next)
      }
      const dragBarPointerEnd = (event) => {
        const drag = dragBarDragRef.current
        if (drag === null || drag.pointerId !== event.pointerId) return
        dragBarDragRef.current = null
        setDragBarDragging(false)
      }
      const dragBarKeyDown = (event) => {
        if (event.altKey || event.ctrlKey || event.metaKey) return
        const step = 16
        let dx = 0
        let dy = 0
        if (event.key === 'ArrowLeft') dx = -step
        else if (event.key === 'ArrowRight') dx = step
        else if (event.key === 'ArrowUp') dy = -step
        else if (event.key === 'ArrowDown') dy = step
        if (dx === 0 && dy === 0) return
        const panel = panelRef.current
        if (panel === null) return
        const rect = panel.getBoundingClientRect()
        event.preventDefault()
        setPanelPosition(clampPanelPosition(
          rect.left + dx,
          rect.top + dy,
          rect.width,
          rect.height,
          railReserve,
        ))
      }

      const railPopoverBoxFor = (button, width, height) => {
        const element = button instanceof Element ? button : null
        if (element === null) return null
        const rect = element.getBoundingClientRect()
        const boxWidth = Math.min(width, Math.max(80, window.innerWidth - 16))
        const boxHeight = Math.min(height, Math.max(80, window.innerHeight - windowsCaptionInset() - 16))
        return {
          ...railPopoverPosition(rect, boxWidth, boxHeight),
          width: boxWidth,
          height: boxHeight,
        }
      }

      const mirrorLimitsAt = (position, aspect) => ({
        maxWidth: Math.max(0, window.innerWidth - 8 - position.x - SIDEBAR_REACH),
        maxHeight: Math.max(0, window.innerHeight - 8 - position.y),
        minWidth: Math.max(0, PANEL_MIN_WIDTH),
      })

      const materializePanelPosition = () => {
        const panel = panelRef.current
        if (panel === null) return null
        const rect = panel.getBoundingClientRect()
        if (rect.width <= 0 || rect.height <= 0) return null
        return clampPanelPosition(rect.left, rect.top, rect.width, rect.height, railReserve)
      }

      const beginPanelResize = (event) => {
        if (event.button !== undefined && event.button !== 0) return
        if (panelResizeRef.current !== null || mode !== MODE.ready || frameAspect === null) return
        const panel = panelRef.current
        const mirror = viewportRef.current
        if (panel === null || mirror === null) return
        const rect = panel.getBoundingClientRect()
        const frameRect = mirror.getBoundingClientRect()
        if (frameRect.width <= 0 || frameRect.height <= 0) return
        const topLeft = clampPanelPosition(rect.left, rect.top, rect.width, rect.height, railReserve)
        const last = { width: frameRect.width, height: frameRect.height }
        panelResizeRef.current = {
          pointerId: event.pointerId,
          startX: event.clientX,
          startY: event.clientY,
          startWidth: last.width,
          startHeight: last.height,
          aspect: frameAspect,
          topLeft,
          last,
          moved: false,
        }
        setPanelPosition(topLeft)
        setResizePreview(last)
        try { event.currentTarget.setPointerCapture?.(event.pointerId) } catch { /* ignore */ }
        event.stopPropagation()
      }

      const onResizePointerMove = (event) => {
        const drag = panelResizeRef.current
        if (drag === null || drag.pointerId !== event.pointerId) return
        const rawWidth = mirrorWidthFromDrag(
          drag.startWidth,
          drag.startHeight,
          event.clientX - drag.startX,
          event.clientY - drag.startY,
          drag.aspect,
        )
        const limits = mirrorLimitsAt(drag.topLeft, drag.aspect)
        const width = clampMirrorWidth(
          rawWidth,
          drag.aspect,
          limits.maxWidth,
          limits.maxHeight,
          limits.minWidth,
        )
        if (Math.abs(width - drag.startWidth) > 0.5) drag.moved = true
        drag.last = { width, height: width / drag.aspect }
        if (resizeRafRef.current === null) {
          resizeRafRef.current = requestAnimationFrame(() => {
            resizeRafRef.current = null
            const active = panelResizeRef.current
            if (active !== null) setResizePreview(active.last)
          })
        }
        event.preventDefault()
      }

      const finishPanelResize = (event) => {
        const drag = panelResizeRef.current
        if (drag === null) return
        if (event?.pointerId !== undefined && drag.pointerId !== event.pointerId) return
        panelResizeRef.current = null
        if (resizeRafRef.current !== null) {
          cancelAnimationFrame(resizeRafRef.current)
          resizeRafRef.current = null
        }
        setResizePreview(null)
        if (drag.moved) {
          const width = Math.max(1, drag.last.width)
          const area = Math.max(1, width * (width / drag.aspect))
          setPanelArea(area)
          storePanelArea(area)
        }
        if (event?.type === 'pointerup' && event.pointerId !== undefined) {
          try { event.currentTarget.releasePointerCapture?.(event.pointerId) } catch { /* ignore */ }
        }
      }

      const commitPanelMirrorWidth = (width) => {
        if (panelResizeRef.current !== null || frameAspect === null) return
        const topLeft = materializePanelPosition()
        if (topLeft === null) return
        const limits = mirrorLimitsAt(topLeft, frameAspect)
        const nextWidth = clampMirrorWidth(
          width,
          frameAspect,
          limits.maxWidth,
          limits.maxHeight,
          limits.minWidth,
        )
        if (nextWidth <= 0) return
        const area = Math.max(1, nextWidth * (nextWidth / frameAspect))
        setPanelPosition(topLeft)
        setResizePreview(null)
        setPanelArea(area)
        storePanelArea(area)
      }

      const RESIZE_KEYBOARD_STEP = 16
      const onResizeKeyDown = (event) => {
        if (event.altKey || event.ctrlKey || event.metaKey) return
        let direction = 0
        if (event.key === 'ArrowRight' || event.key === 'ArrowDown') direction = 1
        else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') direction = -1
        if (direction === 0) return
        event.preventDefault()
        commitPanelMirrorWidth(frameWidth + direction * RESIZE_KEYBOARD_STEP)
      }

      const resetPanelSize = (event) => {
        event?.preventDefault()
        if (panelResizeRef.current !== null || frameAspect === null) return
        const area = mirrorAreaForWidth(PANEL_WIDTH, frameAspect)
        setResizePreview(null)
        setPanelArea(area)
        storePanelArea(area)
      }

      const closePanel = () => {
        stopRecording('panel-closed')
        cancelInputModePress()
        setInputModeMenuOpen(false)
        cancelMouseHover()
        releaseMouseInput()
        disableMouseBackend()
        const panel = panelRef.current
        if (panel !== null) {
          const next = anchorFromPanel(panel.getBoundingClientRect(), anchor, railReserve)
          setAnchor(next)
          storePosition(ANCHOR_POS_KEY, next)
        }
        if (keyboardOpen) closeKeyboardWindow()
        if (detailsOpen) closeDetailsWindow()
        if (filesOpen) closeFilesWindow()
        panelResizeRef.current = null
        if (resizeRafRef.current !== null) {
          cancelAnimationFrame(resizeRafRef.current)
          resizeRafRef.current = null
        }
        setResizePreview(null)
        setPanelPosition(null)
        setVersionHover(false)
        setVersionFocus(false)
        setVersionPinned(false)
        setSidebarExpanded(false)
        setAboutOpen(false)
        setAboutBox(null)
        setDeviceBox(null)
        setDeviceSwitcherOpen(false)
        railDragRef.current = null
        railSuppressClickRef.current = false
        dragBarDragRef.current = null
        setDragBarDragging(false)
        setOpen(false)
      }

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
        devices.map(group => h('div', {
          key: group.id,
          style: { display: 'flex', flexDirection: 'column', gap: 4 },
        },
          h('div', { className: 'dsh-android-caption' },
            `${group.model || 'Android 设备'}${group.id ? ` · ${group.id}` : ''}`),
          group.transports.map(transport => h(Button, {
            key: transport.serial,
            variant: 'row',
            active: transport.active,
            disabled: transport.state !== 'device',
            title: transport.state === 'device' ? `切换到 ${transport.serial}` : `设备状态：${transport.state}`,
            onClick: () => { if (transport.state === 'device') void selectDevice(transport.serial) },
          },
            h('span', { style: { minWidth: 40, opacity: 0.85 } }, transport.transport === 'usb' ? 'USB' : 'Wi-Fi'),
            h('span', { style: { flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, transport.serial),
            transport.state === 'device'
              ? (transport.active ? h('span', { style: { flex: 'none', opacity: 0.7 } }, '使用中') : null)
              : h('span', { style: { flex: 'none', opacity: 0.6 } }, transport.state),
          )),
        )),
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
        const railButton = (options) => h(IconButton, {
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
          if (inputOpen) {
            closeInputBar()
            return
          }
          openInputBar(false)
          void refreshIme()
        }
        const toggleKeyboardWindow = () => {
          if (keyboardOpen) closeKeyboardWindow()
          else openKeyboardWindow()
        }
        const refreshStream = () => {
          setFrame(null)
          setFailed(false)
          setReload(value => value + 1)
        }
        const switchView = () => {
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
            title: isRecording ? '录制中，请先停止录制再刷新视频流' : '刷新视频流',
            ariaLabel: '刷新视频流',
            onClick: refreshStream,
          }),
          view: railButton({
            key: 'view',
            name: view === VIEW.video ? 'image' : 'video',
            disabled: isRecording,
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
            onClick: isRecording ? () => stopRecording('manual') : startRecording,
          }),
          capture: railButton({
            key: 'capture',
            name: 'camera',
            title: captureTitle,
            ariaLabel: '截取当前画面',
            disabled: captureDisabled,
            onClick: () => { void captureFrame() },
          }),
          files: railButton({
            key: 'files',
            name: 'folder',
            active: filesOpen,
            title: filesOpen ? '关闭文件传输浮窗' : '文件传输',
            ariaLabel: '文件传输',
            onClick: toggleFilesWindow,
          }),
          input: railButton({
            key: 'input',
            name: 'type',
            active: inputOpen,
            title: inputOpen ? '关闭输入框' : '打开输入框（输入文本到手机焦点）',
            ariaLabel: '输入框',
            onClick: toggleInputBar,
          }),
          clipboard: railButton({
            key: 'clipboard',
            name: 'clipboard',
            active: clipboardOpen || silentClipboardOn,
            title: `${clipboardOpen ? '关闭' : '打开'}剪贴板同步浮窗（仅纯文本${silentClipboardOn ? '；静默同步已开启' : ''}）`,
            ariaLabel: '粘贴板',
            onClick: toggleClipboardWindow,
          }),
          control: railButton({
            key: 'control',
            name: 'pointer',
            buttonRef: inputModeWrapRef,
            title: `回控：${control ? '已开启' : '已关闭'} · 输入模式：${INPUT_MODE_LABEL[inputMode]}（长按或右键切换模式）`,
            ariaLabel: '回控',
            active: control,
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
            onClick: toggleKeyboardWindow,
          }),
          wake: railButton({
            key: 'wake',
            name: 'sun',
            title: '唤醒屏幕（息屏后重新点亮）',
            ariaLabel: '唤醒屏幕',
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
              onClick: toggleKeyboardWindow,
            }),
            railButton({
              key: 'rail-wake',
              name: 'sun',
              title: '唤醒屏幕（息屏后重新点亮）',
              ariaLabel: '唤醒屏幕',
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
              ? h('span', { className: 'dsh-android-caption', style: { padding: '28px 0' } }, failed ? '画面断开' : '连接中…')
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
        }, rail, viewport, resizeHandle, dragHandle, inputModeMenu, aboutPopover, devicePopover)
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

    return {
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
      },
    }
  },
})

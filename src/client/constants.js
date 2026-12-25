/** Shared client constants: routes, timings, input modes and codec gates. */

/**
 * Stacking order of the plugin's own overlays. The host mounts
 * `shell.overlay` inside its own z-index 20 layer, so these values order
 * the floating button, keyboard, details and HUD windows among themselves;
 * 66-72 keeps them clear of the host chrome scale (60/65/70/71) if the
 * slot is ever portalled to the document body.
 */
export const Z_INDEX = Object.freeze({ mirror: 66, keyboard: 67, details: 68, files: 69, clipboard: 70, hud: 72 })

/** Last device picked in the panel (adb serial / Wi-Fi endpoint). */
export const DEVICE_KEY = 'dsh-android-control-device'

export const CLIPBOARD_SILENT_KEY = 'dsh-android-control-silent-clipboard'

/** A gesture window is also bounded by our own idle timer, so a paused user always re-baselines. */
export const GESTURE_WINDOW_MS = 5000

/** Only poll while a gesture window is alive. */
export const CLIPBOARD_POLL_MS = 1000

/** Give a fresh copy priority over an already scheduled phone poll. */
export const CLIPBOARD_COPY_DEFER_MS = 100

export const MIRROR_SRC = '/android/live.mjpg'

export const TAP_URL = '/android/tap'

export const SWIPE_URL = '/android/swipe'

export const SCROLL_URL = '/android/scroll'

export const WAKE_URL = '/android/wake'

export const STAY_AWAKE_URL = '/android/stay-awake'

export const HOLD_URL = '/android/hold'

export const MOVE_URL = '/android/move'

export const RELEASE_URL = '/android/release'

export const DRAG_URL = '/android/drag'

export const PANEL_WS_PATH = '/android/panel.ws'

export const WS_RECONNECT_BASE_MS = 300

export const WS_RECONNECT_MAX_MS = 5000

export const WS_REQUEST_TIMEOUT_MS = 60_000

/** Hold this long without moving to trigger a long press. */
export const LONG_PRESS_TRIGGER_MS = 550

/** How long the finger stays down for the injected long press. */
export const LONG_PRESS_HOLD_MS = 650

/** Minimum interval between live-drag move frames. */
export const LIVE_MOVE_INTERVAL_MS = 28

/** Coalesce raw multi-touch moves to one batch per frame-ish interval. */
export const MULTI_MOVE_INTERVAL_MS = 16

/** Simultaneous touch pointers accepted by scrcpy-server. */
export const MAX_TOUCH_POINTERS = 10

/** Coalesce high-rate wheel events into roughly one batch per frame. */
export const WHEEL_COALESCE_MS = 16

/** Browser wheel units: one standard notch maps to one Android scroll unit. */
export const WHEEL_PIXELS_PER_UNIT = 100

export const WHEEL_LINES_PER_UNIT = 3

export const WHEEL_PAGE_UNITS = 8

/** The scrcpy SCROLL message carries signed fixed-point values up to ±16. */
export const WHEEL_MAX_UNITS = 16

/**
 * Mouse buttons 3/4 are the browser back/forward side buttons. Map them to
 * Android's Back and Browser Forward keycodes (`MouseEvent.button` uses
 * 3/4; the `buttons` bitmask uses 8/16).
 */
export const SIDE_BUTTON_ACTIONS = Object.freeze({
  3: Object.freeze({ keycode: 4, label: '返回' }),
  4: Object.freeze({ keycode: 125, label: '前进' }),
})

export const H264_URL = '/android/live.h264'

/** Panel view modes: `video` = WebCodecs H.264/H.265, `image` = MJPEG stills. */
export const VIEW = Object.freeze({ video: 'video', image: 'image' })

export const VIEW_LABEL = Object.freeze({ video: '视频流', image: '图片流' })

/** Panel input modes; stored as the user's manual preference. */
export const INPUT_MODE = Object.freeze({ touch: 'touch', mouse: 'mouse' })

export const INPUT_MODE_KEY = 'dsh-android-control-input-mode'

export const INPUT_MODE_ORDER = Object.freeze([INPUT_MODE.touch, INPUT_MODE.mouse])

export const INPUT_MODE_LABEL = Object.freeze({
  touch: '触摸',
  mouse: '鼠标（实验性）',
})

export const INPUT_MODE_DESC = Object.freeze({
  touch: '触屏手势：点击、拖动、长按、多指',
  mouse: '系统光标、左右中键与滚轮（需要视频流）',
})

/** Long press on the control button opens the mode menu. */
export const INPUT_MODE_LONG_PRESS_MS = 500

/** Coalesce high-rate mouse motion to about one frame. */
export const MOUSE_MOVE_INTERVAL_MS = 16

export const MOUSE_HOVER_INTERVAL_MS = 20

/** MouseEvent.button → Android mouse button name. */
export const MOUSE_BUTTON_NAMES = Object.freeze({ 0: 'left', 1: 'middle', 2: 'right' })

export const DISCONNECT_NOTICE = '画面断开，重连中…'

/** Default lifetime of a top-right message toast. */
export const NOTICE_DURATION_MS = 3000

/** Drop identical Error/Warning toasts repeated by automatic retries. */
export const NOTICE_REPEAT_WINDOW_MS = 5000

export const MAX_ACTIVE_NOTICES = 5

/** Panel lifecycle: fetch devices → pick one → stream. */
export const MODE = Object.freeze({ loading: 'loading', select: 'select', ready: 'ready' })

/**
 * Persisted codec preference. `null` means the user never picked one, so
 * the panel auto-selects H.265 only when both the phone encoder and the
 * browser decoder support it.
 */
export const CODEC_STORAGE_KEY = 'dsh-android-control-codec'

/** WebCodecs is required for the low-latency H.264 path. */
export const WEB_CODECS = typeof window !== 'undefined' && typeof window.VideoDecoder === 'function'

/** WebCodecs audio decoding plus Web Audio playback are required for sound. */
export const WEB_AUDIO = typeof window !== 'undefined' && typeof window.AudioDecoder === 'function'
  && (typeof window.AudioContext === 'function' || typeof window.webkitAudioContext === 'function')

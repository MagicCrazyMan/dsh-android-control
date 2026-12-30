/**
 * APP-mode capability catalog and availability evaluation shared by the Host
 * and browser bundle. Helper builds advertise operation states with stable
 * reason codes; this module turns them (plus the effective session scopes)
 * into enabled/disabled UI decisions and user-presentable explanations.
 *
 * This file must stay free of Node built-ins so it can also be imported by
 * src/client.
 */

export const SCOPE_LABELS = Object.freeze({
  observe: '观察',
  input: '控制',
  files: '文件',
  location: '定位',
  clipboard: '剪贴板',
  notify: '推送通知',
  notifications: '读取通知',
  shell: 'Shell',
})

/**
 * @typedef {{ label: string, scopes?: readonly string[], anyScopes?: readonly string[], backends?: readonly ('native'|'shizuku')[] }} CapabilitySpec
 */

/** @type {Readonly<Record<string, CapabilitySpec>>} */
export const CAPABILITY_CATALOG = Object.freeze({
  'location.get': { label: '读取定位', scopes: ['location'], backends: ['native'] },
  'notify.post': { label: '推送手机通知', scopes: ['notify'], backends: ['native'] },
  'notifications.read': { label: '读取通知', scopes: ['notifications'], backends: ['native'] },
  'ui.tree': { label: '读取无障碍界面树', scopes: ['observe'], backends: ['native'] },
  'ui.field': { label: '读取焦点输入框', scopes: ['observe'], backends: ['native'] },
  'ui.field.setText': { label: '写入焦点输入框文本', scopes: ['input'], backends: ['native'] },
  'ui.field.imeAction': { label: '发送输入法动作', scopes: ['input'], backends: ['native'] },
  'apps.list': { label: '列出应用', scopes: ['observe'], backends: ['native'] },
  'apps.current': { label: '读取前台应用', scopes: ['observe'], backends: ['native', 'shizuku'] },
  'apps.launch': { label: '启动应用', scopes: ['input'], backends: ['native', 'shizuku'] },
  'apps.stop': { label: '强制停止应用', scopes: ['input'], backends: ['shizuku'] },
  'device.size': { label: '读取屏幕尺寸', scopes: ['observe'], backends: ['native'] },
  'ime.get': { label: '读取输入法状态', anyScopes: ['observe', 'input'], backends: ['native', 'shizuku'] },
  'ime.set': { label: '切换 ADBKeyboard', scopes: ['input'], backends: ['shizuku'] },
  'input.tap': { label: '点击屏幕', scopes: ['input'], backends: ['native', 'shizuku'] },
  'input.swipe': { label: '滑动屏幕', scopes: ['input'], backends: ['native', 'shizuku'] },
  'input.key': { label: '键盘输入', scopes: ['input'], backends: ['shizuku'] },
  'input.key.repeat': { label: '批量重复按键', scopes: ['input'], backends: ['shizuku'] },
  'input.text': { label: 'ADBKeyboard 文本输入', scopes: ['input'], backends: ['shizuku'] },
  'input.global': { label: '系统导航动作', scopes: ['input'], backends: ['native'] },
  'input.volume': { label: '调整音量', scopes: ['input'], backends: ['native'] },
  'input.wake': { label: '唤醒设备', anyScopes: ['observe', 'input'], backends: ['shizuku'] },
  'screen.capture': { label: '截取屏幕', scopes: ['observe'], backends: ['native', 'shizuku'] },
  'screen.mirror': { label: '图片流提示', scopes: ['observe'], backends: ['native'] },
  'screen.wake': { label: '唤醒屏幕', scopes: ['input'], backends: ['shizuku'] },
  'screen.sleep': { label: '关闭屏幕', scopes: ['input'], backends: ['shizuku'] },
  'screen.unlock': { label: '尝试解锁屏幕', scopes: ['input'], backends: ['shizuku'] },
  'screen.stayAwake': { label: '充电时保持唤醒', scopes: ['input'], backends: ['shizuku'] },
  'screen.brightness': { label: '调整屏幕亮度', scopes: ['input'], backends: ['shizuku'] },
  'screen.headless': { label: '进入息屏保活', scopes: ['input'], backends: ['shizuku'] },
  'screen.restore': { label: '恢复屏幕亮度', scopes: ['input'], backends: ['shizuku'] },
  'scrcpy.start': { label: '启动 scrcpy 视频流', scopes: ['observe', 'input'], backends: ['shizuku'] },
  'scrcpy.stop': { label: '停止 scrcpy 视频流', scopes: ['observe'], backends: ['shizuku'] },
  'scrcpy.h264': { label: 'H.264 视频流', scopes: ['observe', 'input'], backends: ['shizuku'] },
  'scrcpy.h265': { label: 'H.265 视频流', scopes: ['observe', 'input'], backends: ['shizuku'] },
  'scrcpy.audio': { label: '音频流', scopes: ['observe', 'input'], backends: ['shizuku'] },
  'shell.exec': { label: '执行 Shell 命令', scopes: ['shell'], backends: ['shizuku'] },
  'files.list': { label: '浏览文件', scopes: ['files'], backends: ['native', 'shizuku'] },
  'files.read': { label: '读取文件', scopes: ['files'], backends: ['native', 'shizuku'] },
  'files.stat': { label: '查询文件信息', scopes: ['files'], backends: ['native', 'shizuku'] },
  'files.write': { label: '写入文件', scopes: ['files'], backends: ['native', 'shizuku'] },
  'files.realpath': { label: '解析文件路径', scopes: ['files'], backends: ['native', 'shizuku'] },
  'files.rename': { label: '重命名文件', scopes: ['files'], backends: ['native', 'shizuku'] },
  'files.delete': { label: '删除文件', scopes: ['files'], backends: ['native', 'shizuku'] },
  'files.shared': { label: '共享存储原生文件访问', scopes: ['files'], backends: ['native'] },
  'files.privileged': { label: '任意路径文件访问', scopes: ['files'], backends: ['shizuku'] },
  'clipboard.read': { label: '读取剪贴板', scopes: ['observe', 'input'], backends: ['shizuku'] },
  'clipboard.write': { label: '写入剪贴板', scopes: ['observe', 'input'], backends: ['shizuku'] },
})

const REASON_TEXT = Object.freeze({
  'shizuku-not-installed': '需要 Shizuku：手机上尚未安装 Shizuku',
  'shizuku-not-running': '需要 Shizuku：Shizuku 未运行，请先在手机上启动',
  'shizuku-not-authorized': '需要 Shizuku 授权：请在手机上打开 DSH 助手并授权',
  'shizuku-unsupported-identity': '需要 Shizuku：当前身份或版本不受支持，请使用 ADB/无线调试启动的非 root 版本',
  'accessibility-disabled': '需要启用 DSH 助手的无障碍服务',
  'location-permission-required': '需要定位权限：请在手机上打开 DSH 助手并允许定位',
  'notification-permission-required': '需要通知权限：请在手机上打开 DSH 助手并允许通知',
  'notification-access-required': '需要通知使用权：请在手机上打开 DSH 助手，在系统设置中开启通知使用权',
  'files-access-required': '需要授予 DSH 助手“所有文件访问”权限（Android 11+）',
  'android-version-too-low': '当前 Android 版本不支持该原生能力',
  'not-supported': '当前设备或 helper 版本不支持该能力',
})

const SHIZUKU_BACKEND_TEXT = Object.freeze({
  'not-installed': '未安装',
  'not-running': '未运行',
  'not-authorized': '未授权',
  'unsupported-identity': '身份不受支持',
  'ready': '已就绪',
})

/**
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function hasState(value) {
  return isObject(value) && isObject(value.operationStates)
}

/**
 * Evaluate one catalog capability for a device connection snapshot.
 * @param {Record<string, any> | null | undefined} device
 * @param {string} name
 * @returns {{ available: boolean, reason: string | null, text: string, backend: string | null }}
 */
export function evaluateCapability(device, name) {
  const spec = CAPABILITY_CATALOG[name]
  if (spec === undefined) {
    return { available: false, reason: 'not-supported', text: '未知能力', backend: null }
  }
  if (!isObject(device) || device.online !== true) {
    return { available: false, reason: 'offline', text: '设备离线，请在手机上打开 DSH 助手并启用常驻连接', backend: null }
  }
  const scopes = Array.isArray(device.scopes) ? device.scopes : []
  const required = Array.isArray(spec.scopes) ? spec.scopes : []
  const missing = required.filter(scope => !scopes.includes(scope))
  if (missing.length > 0) {
    const labels = missing.map(scope => SCOPE_LABELS[scope] ?? scope).join('、')
    return {
      available: false,
      reason: 'scope-missing',
      text: `尚未授予“${labels}”能力，请在设置 → Android 设备中调整授权`,
      backend: null,
    }
  }
  if (Array.isArray(spec.anyScopes) && !spec.anyScopes.some(scope => scopes.includes(scope))) {
    const labels = spec.anyScopes.map(scope => SCOPE_LABELS[scope] ?? scope).join(' 或 ')
    return {
      available: false,
      reason: 'scope-missing',
      text: `尚未授予“${labels}”能力，请在设置 → Android 设备中调整授权`,
      backend: null,
    }
  }
  const capabilities = Array.isArray(device.capabilities) ? device.capabilities : []
  if (!hasState(device)) {
    // Older helper: capabilities were advertised only when currently usable.
    if (capabilities.includes(name)) {
      return { available: true, reason: null, text: spec.label, backend: null }
    }
    return { available: false, reason: 'helper-unsupported', text: '当前 helper 版本不支持此能力，请升级 helper APK', backend: null }
  }
  const state = device.operationStates[name]
  if (!isObject(state)) {
    return { available: false, reason: 'helper-unsupported', text: '当前 helper 版本不支持此能力，请升级 helper APK', backend: null }
  }
  if (state.available === true) {
    return { available: true, reason: null, text: spec.label, backend: state.backend ?? null }
  }
  const reason = typeof state.reason === 'string' ? state.reason : 'not-supported'
  let text = REASON_TEXT[reason] ?? '当前无法执行该操作'
  const shizukuState = isObject(device.backendStates) ? device.backendStates.shizuku : null
  const shizukuAlternative = Array.isArray(spec.backends) && spec.backends.includes('shizuku')
  if (shizukuAlternative && !reason.startsWith('shizuku-') && shizukuState !== 'ready') {
    const status = typeof shizukuState === 'string' && SHIZUKU_BACKEND_TEXT[shizukuState] !== undefined
      ? `；也可授权 Shizuku（当前：${SHIZUKU_BACKEND_TEXT[shizukuState]}）`
      : '；也可在手机上授权 Shizuku 后使用'
    text += status
  }
  return { available: false, reason, text, backend: null }
}

/**
 * Evaluate every catalog capability for a device snapshot.
 * @param {Record<string, any> | null | undefined} device
 */
export function evaluateDeviceCapabilities(device) {
  const operations = {}
  for (const name of Object.keys(CAPABILITY_CATALOG)) {
    operations[name] = evaluateCapability(device, name)
  }
  return operations
}

/**
 * Convert a Host/AppDevice connection snapshot into the shape expected by
 * evaluateCapability. Keeps the API tolerant of older Host payloads.
 * @param {Record<string, any> | null | undefined} appDevice
 */
export function deviceSnapshot(appDevice) {
  if (!isObject(appDevice)) return null
  const connection = isObject(appDevice.connection) ? appDevice.connection : {}
  const online = appDevice.online === true || connection.online === true
  return {
    online,
    scopes: Array.isArray(connection.scopes) ? connection.scopes
      : Array.isArray(appDevice.scopes) ? appDevice.scopes : [],
    capabilities: Array.isArray(connection.capabilities) ? connection.capabilities
      : Array.isArray(appDevice.capabilities) ? appDevice.capabilities : [],
    operationStates: connection.operationStates ?? appDevice.operationStates ?? null,
    backendStates: connection.backendStates ?? appDevice.backendStates ?? null,
  }
}

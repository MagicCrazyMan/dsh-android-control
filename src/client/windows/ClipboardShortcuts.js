/** Hover/focus flyout with one-click clipboard sync shortcuts for the rail. */

import { IconButton } from '../ui/primitives.js'
import { h } from '../ui/runtime.js'
import { useClipboardUi } from './Clipboard.js'

export const CLIPBOARD_SHORTCUTS_ID = 'dsh-android-clipboard-shortcuts'

export function ClipboardShortcutsFlyout({
  box,
  closing,
  rootRef,
  onPointerEnter,
  onPointerLeave,
  onFocus,
  onBlur,
  onKeyDown,
}) {
  const ui = useClipboardUi()
  if (box === null) return null
  const state = ui.state
  const actions = ui.actions ?? {}
  const sessionReady = typeof state.serial === 'string' && state.serial !== ''
  const disabled = state.manualBusy === true || !sessionReady
  return h('div', {
    ref: rootRef,
    id: CLIPBOARD_SHORTCUTS_ID,
    className: `dsh-android-clipboard-flyout${closing === true ? ' is-closing' : ''}`,
    role: 'group',
    'aria-label': '粘贴板快捷同步',
    'aria-hidden': closing === true ? 'true' : undefined,
    style: { left: box.left, top: box.top },
    onPointerEnter,
    onPointerLeave,
    onFocus,
    onBlur,
    onKeyDown,
    onContextMenu: event => event.preventDefault(),
  }, [
    h(IconButton, {
      key: 'phone-to-browser',
      name: 'download',
      title: '手机同步到浏览器（读取手机剪贴板并写入浏览器剪贴板）',
      ariaLabel: '手机同步到浏览器',
      className: 'dsh-android-clipboard-flyout-btn',
      disabled,
      onClick: () => {
        if (typeof actions.pullFromPhone === 'function') void actions.pullFromPhone({ notify: true })
      },
    }),
    h(IconButton, {
      key: 'browser-to-phone',
      name: 'upload',
      title: '浏览器同步到手机（读取浏览器剪贴板并写入手机剪贴板，不自动粘贴）',
      ariaLabel: '浏览器同步到手机',
      className: 'dsh-android-clipboard-flyout-btn',
      disabled,
      onClick: () => {
        if (typeof actions.pushToPhone === 'function') void actions.pushToPhone({ notify: true })
      },
    }),
  ])
}

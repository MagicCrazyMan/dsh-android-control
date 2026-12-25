/** React-free manual clipboard sync actions shared by the clipboard window and rail shortcuts. */

import { clipboardActionError } from './ClipboardSyncController.js'

/** Empty fallback state; sensitive text never survives closing the window or a device change. */
export function emptyClipboardManualState() {
  return {
    manualBusy: false,
    manualNotice: '',
    pendingCopy: null,
    manualCopyOpen: false,
    pasteOpen: false,
    pasteText: '',
  }
}

/**
 * Owns the one-shot "phone → browser" / "browser → phone" flows. The window
 * and the rail shortcut buttons both call these actions; fallback text is
 * exposed through clipboardUi only while the window is open to render it.
 */
export class ClipboardManualController {
  constructor(deps) {
    this.deps = deps
    this.seq = 0
    this.state = emptyClipboardManualState()
  }

  _patch(patch) {
    let changed = false
    for (const key of Object.keys(patch)) {
      if (this.state[key] !== patch[key]) {
        this.state[key] = patch[key]
        changed = true
      }
    }
    if (changed) this.deps.onState?.({ ...this.state })
  }

  _notify(result, options) {
    if (options?.notify === true) this.deps.notify?.(result.notice, result.tone)
  }

  _finish(seq, patch, result, options) {
    if (seq !== this.seq) return null
    this._patch({ manualBusy: false, ...patch })
    if (result.fallback === true) this.deps.openWindow?.()
    this._notify(result, options)
    return result
  }

  reset() {
    this.seq += 1
    this._patch(emptyClipboardManualState())
  }

  setPasteText(text) {
    if (typeof text !== 'string') return
    this._patch({ pasteText: text })
  }

  clearManualNotice() {
    this._patch({ manualNotice: '' })
  }

  setManualNotice(text) {
    if (typeof text !== 'string') return
    this._patch({ manualNotice: text })
  }

  async pullFromPhone(options = {}) {
    if (this.state.manualBusy) return null
    const seq = ++this.seq
    this._patch({ manualBusy: true, manualNotice: '' })
    let text
    try {
      text = await this.deps.readPhone()
    } catch (error) {
      const notice = `读取失败：${clipboardActionError(error, '无法读取手机剪贴板')}`
      return this._finish(seq, { manualNotice: notice }, { ok: false, notice, tone: 'error' }, options)
    }
    if (seq !== this.seq) return null
    if (typeof text !== 'string' || text === '') {
      const notice = '手机剪贴板为空或不是纯文本'
      return this._finish(seq, { manualNotice: notice }, { ok: false, notice, tone: 'warning' }, options)
    }
    if (this.deps.isApiUsable() === true) {
      try {
        await this.deps.writeBrowserText(text)
        const notice = '已同步：手机 → 浏览器'
        return this._finish(seq, {
          manualNotice: notice,
          pendingCopy: null,
          manualCopyOpen: false,
        }, { ok: true, notice, tone: 'info' }, options)
      } catch {
        if (seq !== this.seq) return null
        const notice = '已读取手机剪贴板，请点击“再次复制到浏览器”'
        return this._finish(seq, {
          manualNotice: notice,
          pendingCopy: text,
          manualCopyOpen: false,
        }, { ok: false, notice, tone: 'warning', fallback: true }, options)
      }
    }
    const notice = '已读取手机剪贴板，请手动复制下方文本'
    return this._finish(seq, {
      manualNotice: notice,
      pendingCopy: text,
      manualCopyOpen: true,
    }, { ok: false, notice, tone: 'warning', fallback: true }, options)
  }

  async retryBrowserCopy(options = {}) {
    const pendingCopy = this.state.pendingCopy
    if (pendingCopy === null) return null
    if (this.deps.isApiUsable() !== true) {
      this._patch({ manualCopyOpen: true })
      return null
    }
    const seq = this.seq
    try {
      await this.deps.writeBrowserText(pendingCopy)
      if (seq !== this.seq) return null
      const notice = '已同步：手机 → 浏览器'
      this._patch({ pendingCopy: null, manualCopyOpen: false, manualNotice: notice })
      const result = { ok: true, notice, tone: 'info' }
      this._notify(result, options)
      return result
    } catch {
      if (seq !== this.seq) return null
      const notice = '浏览器仍未允许写入，请手动复制下方文本'
      this._patch({ manualCopyOpen: true, manualNotice: notice })
      const result = { ok: false, notice, tone: 'warning' }
      this._notify(result, options)
      return result
    }
  }

  async pushToPhone(options = {}) {
    if (this.state.manualBusy) return null
    if (this.deps.isApiUsable() !== true) {
      const seq = ++this.seq
      const notice = '当前页面不能直接读取剪贴板，请在下方粘贴文本后发送'
      return this._finish(seq, {
        pasteOpen: true,
        manualNotice: notice,
      }, { ok: false, notice, tone: 'warning', fallback: true }, options)
    }
    const seq = ++this.seq
    this._patch({ manualBusy: true, manualNotice: '' })
    let text
    try {
      text = await this.deps.readBrowserText()
    } catch {
      if (seq !== this.seq) return null
      const notice = '浏览器未允许读取剪贴板，请在下方粘贴文本后发送'
      return this._finish(seq, {
        pasteOpen: true,
        manualNotice: notice,
      }, { ok: false, notice, tone: 'warning', fallback: true }, options)
    }
    if (seq !== this.seq) return null
    if (typeof text !== 'string' || text === '') {
      const notice = '浏览器剪贴板为空'
      return this._finish(seq, { manualNotice: notice }, { ok: false, notice, tone: 'warning' }, options)
    }
    try {
      await this.deps.writePhone(text)
    } catch (error) {
      if (seq !== this.seq) return null
      const notice = `发送失败：${clipboardActionError(error, '无法写入手机剪贴板')}`
      return this._finish(seq, { manualNotice: notice }, { ok: false, notice, tone: 'error' }, options)
    }
    if (seq !== this.seq) return null
    const notice = '已发送到手机剪贴板'
    return this._finish(seq, {
      manualNotice: notice,
      pasteOpen: false,
      pasteText: '',
    }, { ok: true, notice, tone: 'info' }, options)
  }

  async sendPastedText(options = {}) {
    if (this.state.manualBusy) return null
    const text = this.state.pasteText
    if (text === '') {
      const notice = '请先粘贴文本'
      this._patch({ manualNotice: notice })
      return { ok: false, notice, tone: 'warning' }
    }
    const seq = ++this.seq
    this._patch({ manualBusy: true, manualNotice: '' })
    try {
      await this.deps.writePhone(text)
    } catch (error) {
      if (seq !== this.seq) return null
      const notice = `发送失败：${clipboardActionError(error, '无法写入手机剪贴板')}`
      return this._finish(seq, { manualNotice: notice }, { ok: false, notice, tone: 'error' }, options)
    }
    if (seq !== this.seq) return null
    const notice = '已发送到手机剪贴板'
    return this._finish(seq, {
      manualNotice: notice,
      pasteOpen: false,
      pasteText: '',
    }, { ok: true, notice, tone: 'info' }, options)
  }
}

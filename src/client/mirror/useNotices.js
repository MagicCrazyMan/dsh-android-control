/** Mirror status line and transient notice queue. */

import { MAX_ACTIVE_NOTICES, NOTICE_DURATION_MS, NOTICE_REPEAT_WINDOW_MS } from '../constants.js'
import { compactNotice } from '../platform/format.js'
import { React } from '../ui/runtime.js'

export function useNotices() {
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

  return {
    noticeDetail,
    notices,
    pushNotice,
    setStatus,
    status,
  }
}

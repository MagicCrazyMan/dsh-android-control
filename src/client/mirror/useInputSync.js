/** Input-bar field sync, IME coordination and key dispatch for the mirror. */

import { keyboardUi } from '../keyboard/AndroidKeyboard.js'
import { codePoints, computeTextDelta } from '../keyboard/layouts.js'
import { requestPanelOp } from '../platform/http.js'
import { capabilityGate } from '../platform/capabilities.js'
import { React } from '../ui/runtime.js'

export function useInputSync({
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
}) {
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
    // Swapping the phone IME is a Shizuku-only enhancement; native field
    // editing does not need ADBKeyboard. Keep the keyboard usable and skip
    // the disabled operation entirely when it is unavailable.
    if (!capabilityGate('ime.set').available) return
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

  return {
    closeInputBar,
    closeKeyboardWindow,
    compositionEnd,
    compositionStart,
    inputKeyDown,
    openInputBar,
    openKeyboardWindow,
    refreshIme,
    scheduleImeCheck,
    sendAndroidKey,
    setInputText,
    submitInput,
    virtualBackspace,
    virtualEnter,
    virtualTypeChar,
  }
}

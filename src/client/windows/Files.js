/** Device file browser, upload/download queue and drag-and-drop window. */

import { MODE, Z_INDEX } from '../constants.js'
import { formatBytes, formatFileTime, isAbortError, readErrorResponse } from '../platform/format.js'
import { clampPosition, detailsDefaultPosition, floatingPosition, readPosition, storePosition } from '../platform/geometry.js'
import { Button, Card, IconButton, UiIcon } from '../ui/primitives.js'
import { React, h } from '../ui/runtime.js'
import { Gated, useCapabilities } from '../ui/Capability.js'
import { capabilityGate, fileRootGate } from '../platform/capabilities.js'

export const FILES_POS_KEY = 'dsh-android-control-files-pos'

export const FILES_WIDTH = 328

export const BLOB_DOWNLOAD_LIMIT = 256 * 1024 * 1024

export const FILES_LIST_URL = '/android/files/list'

export const FILES_UPLOAD_URL = '/android/files/upload'

export const FILES_DOWNLOAD_URL = '/android/files/download'

/** Cross-window state bridge: file transfer window data and actions. */
export const filesUi = {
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

export function useFilesUi() {
  const [, forceRender] = React.useState(0)
  React.useEffect(() => filesUi.subscribe(() => forceRender(value => value + 1)), [])
  return filesUi
}

export function AndroidFiles() {
  const ui = useFilesUi()
  const capabilities = useCapabilities()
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
    const listGate = capabilityGate('files.list')
    const rootGate = fileRootGate(path)
    if (!listGate.available || !rootGate.available) {
      setLoading(false)
      setListError(!listGate.available ? listGate.text : rootGate.text)
      return
    }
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
    const writeGate = capabilityGate('files.write')
    const rootGate = fileRootGate(dir)
    if (!writeGate.available || !rootGate.available) {
      setNotice(!writeGate.available ? writeGate.text : rootGate.text)
      return
    }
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
    const readGate = capabilityGate('files.read')
    const rootGate = fileRootGate(entry.path)
    if (!readGate.available || !rootGate.available) {
      setNotice(!readGate.available ? readGate.text : rootGate.text)
      return
    }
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

  const firstBlocked = (...gates) => gates.find(gate => gate !== null && gate !== undefined && !gate.available)
    ?? { available: true, text: '' }
  const currentRoot = rootPrefix || listingPath || '/sdcard'
  const listGate = firstBlocked(capabilities.gate('files.list'), capabilities.fileRootGate(currentRoot))
  const readGate = firstBlocked(capabilities.gate('files.read'), capabilities.fileRootGate(listingPath || currentRoot))
  const writeGate = firstBlocked(capabilities.gate('files.write'), capabilities.fileRootGate(listingPath || currentRoot))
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
      h(Gated, { gate: listGate }, h(IconButton, {
        name: 'arrow-left',
        title: '上一级目录',
        ariaLabel: '上一级目录',
        disabled: parent === null || loading || !listGate.available,
        onClick: () => { if (parent !== null) navigate(parent) },
      })),
      roots.length > 1
        ? h(Gated, { gate: listGate }, h('select', {
          className: 'dsh-android-input dsh-android-files-root',
          value: rootPrefix,
          'aria-label': '根目录',
          disabled: loading || !listGate.available,
          onChange: (event) => {
            if (event.target.value) navigate(event.target.value)
          },
        }, roots.map(root => h('option', { key: root, value: root }, root))))
        : null,
      h('div', { className: 'dsh-android-files-crumbs' },
        crumbs.length === 0
          ? h('span', { className: 'dsh-android-caption' }, loading ? '正在读取目录…' : '/sdcard')
          : crumbs.map((crumb, index) => h(React.Fragment, { key: crumb.path },
            index > 0 ? h('span', { className: 'dsh-android-caption' }, '/') : null,
            h(Gated, { key: `gate-${crumb.path}`, gate: listGate }, h(Button, {
              variant: 'link',
              className: `dsh-android-files-crumb${crumb.path === listingPath ? ' is-accent' : ''}`,
              label: crumb.label,
              title: crumb.path,
              disabled: loading || !listGate.available,
              onClick: () => navigate(crumb.path),
            })))),
      ),
      h(Gated, { gate: listGate }, h(IconButton, {
        name: 'refresh',
        title: '刷新目录',
        ariaLabel: '刷新目录',
        disabled: loading || listingPath === '' || !listGate.available,
        onClick: () => { void loadDirectory(listingPath || '/sdcard', includeHidden) },
      })),
    ),
    listError !== '' ? h('div', { className: 'dsh-android-caption dsh-android-danger', style: { marginTop: 4 } }, listError) : null,
    notice !== '' ? h('div', { className: 'dsh-android-caption dsh-android-warn', style: { marginTop: 4 } }, notice) : null,
    h('div', { className: 'dsh-android-files-list' },
      entries.length === 0
        ? h('div', { className: 'dsh-android-caption', style: { padding: 8, textAlign: 'center' } },
          loading ? '正在读取目录…' : '此目录为空')
        : entries.map(entry => {
          if (entry.kind === 'dir') {
            const row = h('button', {
              key: entry.path,
              type: 'button',
              className: 'dsh-android-file-row',
              style: { width: '100%', border: 0, background: 'transparent', color: 'inherit', fontFamily: 'inherit', cursor: 'pointer', textAlign: 'left' },
              title: listGate.available ? entry.path : listGate.text,
              disabled: !listGate.available,
              onClick: () => { if (listGate.available) navigate(entry.path) },
            },
              h(UiIcon, { name: 'folder', size: 13 }),
              h('span', { className: 'dsh-android-file-name' }, entry.name),
              entry.mtimeMs > 0 ? h('span', { className: 'dsh-android-file-meta' }, formatFileTime(entry.mtimeMs)) : null,
            )
            return h(Gated, { key: entry.path, gate: listGate, className: 'dsh-ac-file-gate' }, row)
          }
          if (entry.kind === 'file') {
            return h('div', { key: entry.path, className: 'dsh-android-file-row' },
              h(UiIcon, { name: 'file', size: 13 }),
              h('span', { className: 'dsh-android-file-name', title: entry.path }, entry.name),
              h('span', { className: 'dsh-android-file-meta' }, formatBytes(entry.size)),
              h(Gated, { gate: readGate }, h(IconButton, {
                name: 'download',
                size: 13,
                title: '下载到电脑',
                ariaLabel: `下载 ${entry.name}`,
                disabled: !readGate.available,
                onClick: () => { void beginDownload(entry) },
              })),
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
      h(Gated, { gate: writeGate }, h(Button, {
        label: '选择文件',
        disabled: listingPath === '' || loading || !writeGate.available,
        title: !writeGate.available ? writeGate.text : undefined,
        onClick: () => fileInputRef.current?.click(),
      })),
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

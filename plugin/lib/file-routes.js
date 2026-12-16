/**
 * HTTP handlers for the panel's file-transfer window.
 *
 * The routes are registered inside the same DSH webServer scope as the mirror
 * and rely on the carrier's admission (session cookie + Host/Origin fence).
 * Upload bodies are raw bytes, downloads stream from a private host staging
 * file; neither buffers a whole file in memory.
 * @module dsh-android-control/file-routes
 */

import { createReadStream } from 'node:fs'
import { pipeline } from 'node:stream/promises'
import { FileTransferError, contentDisposition } from './files.js'

export const FILES_LIST_PATH = '/android/files/list'
export const FILES_UPLOAD_PATH = '/android/files/upload'
export const FILES_DOWNLOAD_PATH = '/android/files/download'

/** @param {import('node:http').ServerResponse} res @param {unknown} error */
function sendTransferError(res, error) {
  if (res.writableEnded || res.destroyed) return
  if (error instanceof FileTransferError) {
    sendJson(res, error.status, { ok: false, code: error.code, message: error.message })
    return
  }
  sendJson(res, 500, { ok: false, code: 'ADB_FAILED', message: String(error?.message ?? error) })
}

/** @param {import('node:http').ServerResponse} res @param {number} status @param {unknown} payload */
function sendJson(res, status, payload) {
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(JSON.stringify(payload))
}

/**
 * Abort work when the client disconnects before the response ends.
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 */
function routeSignal(req, res) {
  const controller = new AbortController()
  const onAborted = () => { if (!controller.signal.aborted) controller.abort() }
  const onClose = () => { if (!res.writableEnded && !controller.signal.aborted) controller.abort() }
  req.on('aborted', onAborted)
  res.on('close', onClose)
  return {
    signal: controller.signal,
    dispose() {
      req.off('aborted', onAborted)
      res.off('close', onClose)
    },
  }
}

/**
 * @param {{
 *   transfers: import('./files.js').FileTransferManager,
 *   readJsonBody: (req: import('node:http').IncomingMessage, limit?: number) => Promise<Record<string, unknown>>,
 * }} deps
 */
export function createFileRouteHandlers({ transfers, readJsonBody }) {
  return {
    async list(req, res) {
      if (req.method !== 'POST') {
        res.writeHead(405, { allow: 'POST' }).end()
        return
      }
      let body
      try {
        body = await readJsonBody(req, 16 * 1024)
      } catch (error) {
        sendJson(res, 400, { ok: false, code: 'INVALID_PATH', message: String(error?.message ?? error) })
        return
      }
      const route = routeSignal(req, res)
      try {
        const result = await transfers.listFiles({
          path: body.path,
          includeHidden: body.includeHidden === true,
        }, { signal: route.signal })
        sendJson(res, 200, result)
      } catch (error) {
        sendTransferError(res, error)
      } finally {
        route.dispose()
      }
    },

    async upload(req, res) {
      if (req.method !== 'POST') {
        res.writeHead(405, { allow: 'POST' }).end()
        return
      }
      const query = new URL(req.url ?? '/', 'http://localhost').searchParams
      const dir = query.get('dir') ?? ''
      const name = query.get('name') ?? ''
      const overwriteRaw = query.get('overwrite')
      const overwrite = overwriteRaw === '1' || overwriteRaw === 'true'
      const route = routeSignal(req, res)
      try {
        const result = await transfers.uploadFromRequest({
          req,
          dir,
          name,
          overwrite,
          signal: route.signal,
        })
        sendJson(res, 200, result)
      } catch (error) {
        // A preflight failure or oversized body can answer before the client
        // finishes sending: return readable JSON, then close the connection
        // instead of draining the rest of the upload.
        if (!req.complete) {
          res.setHeader('connection', 'close')
          res.once('finish', () => req.destroy())
        }
        sendTransferError(res, error)
      } finally {
        route.dispose()
      }
    },

    async download(req, res) {
      if (req.method !== 'POST') {
        res.writeHead(405, { allow: 'POST' }).end()
        return
      }
      let body
      try {
        body = await readJsonBody(req, 4096)
      } catch (error) {
        sendJson(res, 400, { ok: false, code: 'INVALID_PATH', message: String(error?.message ?? error) })
        return
      }
      const route = routeSignal(req, res)
      let download = null
      try {
        download = await transfers.pullToTemp({ remotePath: body.path, signal: route.signal })
        if (res.destroyed) return
        res.writeHead(200, {
          'content-type': 'application/octet-stream',
          'content-length': String(download.size),
          'content-disposition': contentDisposition(download.name),
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
          'x-accel-buffering': 'no',
        })
        await pipeline(createReadStream(download.file), res).catch(() => {
          if (!res.destroyed) res.destroy()
        })
      } catch (error) {
        sendTransferError(res, error)
      } finally {
        route.dispose()
        if (download) await download.cleanup()
      }
    },
  }
}

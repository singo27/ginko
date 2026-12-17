/**
 * 声明式只读签名请求的瞬态 CDP 主世界执行器（`signed-fetch.ts` 拆出，守 `check:host` ≤350 行与反调试规避）。
 *
 * 铁律（Phase 0 真号实测确认）：
 * - 严禁常驻挂 CDP（会触发站点反调试卡屏）；单次调用瞬时 `attach('1.3') → Runtime.callFunctionOn → finally detach()`；
 * - 零字符串拼接（I23）：参数一律走 CDP `arguments: [{ value: args }]` 结构化传递；
 * - 主世界内按 `maxBytes` 硬截断，ZIP 二进制（`0x50 0x4b`）以 base64 回传由 main 落盘。
 */
import { GinkoError } from '@ginko/browser-core'
import type { WebContents } from 'electron'

export type MainWorldFetchArgs = {
  readonly transport: 'fetch' | 'xhr'
  readonly method: string
  readonly url: string
  readonly headers: Readonly<Record<string, string>>
  readonly body?: unknown
  readonly csrfHeader?: string
  readonly csrfToken?: string
  readonly timeoutMs: number
  readonly maxBytes: number
  readonly responseKind?: 'json' | 'text' | 'base64' | 'hostFetch'
}

export type MainWorldFetchRawResult = {
  readonly ok: boolean
  readonly status: number
  readonly finalUrl?: string
  readonly contentType?: string
  readonly bytes: number
  readonly isZip?: boolean
  readonly base64?: string
  readonly text?: string
  readonly error?: string
}

/** 页内结构化签名请求函数（只经 CDP `Runtime.callFunctionOn` 传参，零字符串拼接，守 I23）。 */
export const MAIN_WORLD_SIGNED_FETCH_FN = `async function(req) {
  const headers = Object.assign({ accept: 'application/json, text/plain, */*' }, req.headers || {})
  if (req.csrfHeader && req.csrfToken) {
    headers[req.csrfHeader] = req.csrfToken
  }
  const hasBody = req.body !== undefined && req.body !== null && req.method !== 'GET' && req.method !== 'HEAD'
  const bodyStr = hasBody ? (typeof req.body === 'string' ? req.body : JSON.stringify(req.body)) : undefined
  const hasContentType = Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')
  if (hasBody && !hasContentType) {
    headers['content-type'] = 'application/json;charset=UTF-8'
  }

  if (req.transport === 'xhr') {
    return await new Promise((resolve) => {
      try {
        const xhr = new XMLHttpRequest()
        xhr.open(req.method, req.url, true)
        xhr.withCredentials = true
        xhr.timeout = req.timeoutMs || 30000
        xhr.responseType = 'arraybuffer'
        for (const [k, v] of Object.entries(headers)) {
          xhr.setRequestHeader(k, String(v))
        }
        xhr.onload = () => {
          const buf = xhr.response instanceof ArrayBuffer ? xhr.response : new ArrayBuffer(0)
          const bytes = buf.byteLength
          const contentType = String(xhr.getResponseHeader('content-type') || '')
          const finalUrl = String(xhr.responseURL || req.url)
          if (bytes > req.maxBytes) {
            resolve({ ok: false, status: xhr.status, finalUrl, contentType, bytes, error: 'max_bytes_exceeded' })
            return
          }
          const u8 = new Uint8Array(buf)
          const isZip = req.responseKind !== 'json' && u8.length >= 2 && u8[0] === 0x50 && u8[1] === 0x4b
          if (isZip) {
            let bin = ''
            for (let i = 0; i < u8.length; i += 1) bin += String.fromCharCode(u8[i])
            resolve({ ok: xhr.status >= 200 && xhr.status < 300, status: xhr.status, finalUrl, contentType, bytes, isZip: true, base64: btoa(bin) })
            return
          }
          const text = new TextDecoder('utf-8').decode(u8)
          resolve({ ok: xhr.status >= 200 && xhr.status < 300, status: xhr.status, finalUrl, contentType, bytes, text })
        }
        xhr.onerror = () => resolve({ ok: false, status: 0, bytes: 0, error: 'xhr_network_error' })
        xhr.ontimeout = () => resolve({ ok: false, status: 0, bytes: 0, error: 'xhr_timeout' })
        xhr.send(bodyStr)
      } catch (err) {
        resolve({ ok: false, status: 0, bytes: 0, error: String((err && err.message) || err) })
      }
    })
  }

  try {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), req.timeoutMs || 30000)
    try {
      const resp = await window.fetch(req.url, {
        method: req.method,
        credentials: 'include',
        headers,
        body: bodyStr,
        signal: controller.signal,
      })
      const contentType = String(resp.headers.get('content-type') || '')
      const finalUrl = String(resp.url || req.url)
      const buf = await resp.arrayBuffer()
      const bytes = buf.byteLength
      if (bytes > req.maxBytes) {
        return { ok: false, status: resp.status, finalUrl, contentType, bytes, error: 'max_bytes_exceeded' }
      }
      const u8 = new Uint8Array(buf)
      const isZip = req.responseKind !== 'json' && u8.length >= 2 && u8[0] === 0x50 && u8[1] === 0x4b
      if (isZip) {
        let bin = ''
        for (let i = 0; i < u8.length; i += 1) bin += String.fromCharCode(u8[i])
        return { ok: resp.ok, status: resp.status, finalUrl, contentType, bytes, isZip: true, base64: btoa(bin) }
      }
      const text = new TextDecoder('utf-8').decode(u8)
      return { ok: resp.ok, status: resp.status, finalUrl, contentType, bytes, text }
    } finally {
      clearTimeout(timer)
    }
  } catch (err) {
    return { ok: false, status: 0, bytes: 0, error: String((err && err.message) || err) }
  }
}`

const transientAttachments = new WeakMap<WebContents, { count: number; attachedByUs: boolean }>()

/** 在目标 `webContents` 上瞬时挂载 CDP 执行一次结构化 `Runtime.callFunctionOn`，并发引用计数归零后 detach（防反调试）。 */
export async function runMainWorldFetchTransient(
  webContents: WebContents,
  args: MainWorldFetchArgs,
): Promise<MainWorldFetchRawResult> {
  const dbg = webContents.debugger
  let state = transientAttachments.get(webContents)
  if (state === undefined) {
    const alreadyAttached = dbg.isAttached()
    if (!alreadyAttached) dbg.attach('1.3')
    state = { count: 1, attachedByUs: !alreadyAttached }
    transientAttachments.set(webContents, state)
  } else {
    if (!dbg.isAttached()) dbg.attach('1.3')
    state.count += 1
  }
  try {
    const winObj = (await dbg.sendCommand('Runtime.evaluate', {
      expression: 'window',
      returnByValue: false,
    })) as { result?: { objectId?: string } }
    const objectId = winObj.result?.objectId
    if (objectId === undefined || objectId === '') {
      throw new GinkoError('STAGE_UNAVAILABLE', '无法获取目标页主世界 window 引用')
    }
    const callRes = (await dbg.sendCommand('Runtime.callFunctionOn', {
      objectId,
      functionDeclaration: MAIN_WORLD_SIGNED_FETCH_FN,
      arguments: [{ value: args }],
      awaitPromise: true,
      returnByValue: true,
    })) as { result?: { value?: MainWorldFetchRawResult }; exceptionDetails?: { text?: string } }
    if (callRes.exceptionDetails !== undefined) {
      throw new GinkoError('STAGE_UNAVAILABLE', `页内签名请求异常：${callRes.exceptionDetails.text ?? 'unknown'}`)
    }
    if (callRes.result?.value === undefined) {
      throw new GinkoError('STAGE_UNAVAILABLE', '页内签名请求未返回结构化结果')
    }
    return callRes.result.value
  } finally {
    state.count -= 1
    if (state.count <= 0) {
      transientAttachments.delete(webContents)
      if (state.attachedByUs && dbg.isAttached()) {
        try {
          dbg.detach()
        } catch {
          // 视图已关闭时忽略
        }
      }
    }
  }
}

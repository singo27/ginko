/**
 * 内置本地页面 HTTP 服务（起始页 / 网络错误页 / 代理安全阻断专页 / 标签崩溃页）。
 *
 * 为什么是本地 http 服务而不是 `data:` / `file:`：导航白名单只放行 `http(s)`（invariants I11），
 * 把内置页放在 `127.0.0.1:<随机端口>` 上既不破坏导航纪律，也不给页面任何特权
 * （页面世界零探针、零 SDK，与普通网页同等对待；Chromium 对 `127.0.0.1` 默认直连绕过代理，
 * 因此即使会话挂载了 fail-closed 代理黑洞，`127.0.0.1` 上的内置页依然可达）。
 *
 * 页面 HTML / CSS / TS 源码位于 `apps/desktop/src/pages/**`，经 `vite.pages.config.ts` 构建到 `dist/pages/**`。
 */
import { randomBytes } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { BrowserStore, Clock } from '@ginko/browser-core'
import { GinkoError } from '@ginko/browser-core'
import {
  buildSearchUrl,
  DEFAULT_SEARCH_ENGINE_TEMPLATE,
  SEARCH_ENGINES,
  searchEngineName,
} from '@ginko/desktop-contracts'
import {
  escapeHtml,
  readStaticPageAsset,
  renderCrashPage,
  renderErrorPage,
  renderProxyBlockedPage,
  renderStartPageHtml,
} from './page-assets'

export { isProxyErrorCode, renderCrashPage, renderErrorPage, renderProxyBlockedPage } from './page-assets'

export type StartPageServer = {
  /** 某身份的新标签页 URL。 */
  urlForSession(sessionId: string): string
  /** 是否本起始页 URL（用于持久化时归一成 about:blank 与地址栏隐藏）。 */
  isStartPageUrl(url: string): boolean
  /** 是否本服务托管的任意内置页 URL（不写入浏览历史、不拉取站点图标）。 */
  isInternalPageUrl(url: string): boolean
  /** 本地网络错误页 URL（走 127.0.0.1 的 http，不破坏导航白名单，也不会递归触发 data: 拦截）。 */
  errorPageUrl(input: { code: number; description: string; url: string }): string
  /** 本地代理安全阻断专页 URL（会话代理黑洞 / 代理不可达时展示）。 */
  proxyBlockedPageUrl(input: {
    code: number
    description: string
    url: string
    sessionId?: string
    identity?: string
    blocked?: boolean
  }): string
  /** 本地标签渲染进程崩溃恢复页 URL。 */
  crashPageUrl(input: { reason: string; url: string }): string
  close(): Promise<void>
}

export type StartPageDeps = {
  store: BrowserStore
  clock: Clock
  pagesDir?: string
  preferSourceAssets?: boolean
  onSearchEngineChange?: (sessionId: string, template: string) => Promise<void> | void
}

const MAX_SEARCH_QUERY_CHARS = 2000
const MAX_ENGINE_BODY_BYTES = 1024

function readCurrentSearchEngineTemplate(store: BrowserStore): string {
  let raw: unknown
  try {
    raw = store.getSetting('preferences')
  } catch {
    return DEFAULT_SEARCH_ENGINE_TEMPLATE
  }
  if (typeof raw !== 'object' || raw === null) return DEFAULT_SEARCH_ENGINE_TEMPLATE
  const template = (raw as { searchEngineTemplate?: unknown }).searchEngineTemplate
  if (typeof template === 'string' && template.startsWith('https://') && template.includes('%s')) {
    return template
  }
  return DEFAULT_SEARCH_ENGINE_TEMPLATE
}

function findBuiltinEngine(engineId: string) {
  return SEARCH_ENGINES.find((item) => item.id === engineId) ?? null
}

async function readJsonBody(
  request: IncomingMessage,
  maxBytes: number,
): Promise<Record<string, unknown> | 'too_large' | 'invalid'> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of request) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer)
    total += buf.length
    if (total > maxBytes) return 'too_large'
    chunks.push(buf)
  }
  try {
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return 'invalid'
    return parsed as Record<string, unknown>
  } catch {
    return 'invalid'
  }
}

const BUILTIN_HTML_CSP =
  "default-src 'none'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'"

function sendText(response: ServerResponse, status: number, contentType: string, body: string): void {
  const headers: Record<string, string> = {
    'content-type': contentType,
    'cache-control': 'no-store',
    'x-frame-options': 'DENY',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
  }
  if (contentType.startsWith('text/html')) {
    headers['content-security-policy'] = BUILTIN_HTML_CSP
  }
  response.writeHead(status, headers)
  response.end(body)
}

function sendJson(response: ServerResponse, status: number, data: Record<string, unknown>): void {
  sendText(response, status, 'application/json; charset=utf-8', JSON.stringify(data))
}

/** 启动本地内置页 HTTP 服务（监听 127.0.0.1 随机端口）。 */
export async function startStartPageServer(deps: StartPageDeps): Promise<StartPageServer> {
  let baseUrl = ''
  let expectedHost = ''
  const csrfToken = randomBytes(16).toString('hex')
  const animatedSessions = new Set<string>()
  const assetOptions = {
    ...(deps.pagesDir !== undefined ? { pagesDir: deps.pagesDir } : {}),
    ...(deps.preferSourceAssets !== undefined ? { preferSource: deps.preferSourceAssets } : {}),
  }

  async function handleRequest(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (expectedHost !== '' && request.headers.host !== expectedHost) {
      sendText(response, 403, 'text/plain; charset=utf-8', 'forbidden host')
      return
    }
    const url = new URL(request.url ?? '/', baseUrl === '' ? 'http://127.0.0.1' : baseUrl)
    if (request.method === 'POST' && url.pathname === '/search-engine') {
      const origin = request.headers.origin
      const secFetchSite = request.headers['sec-fetch-site']
      const token = request.headers['x-ginko-start-token']
      const validFetchSite = secFetchSite === undefined || secFetchSite === 'same-origin'
      if (origin !== baseUrl || !validFetchSite || token !== csrfToken) {
        sendJson(response, 403, { error: 'forbidden' })
        return
      }
      const body = await readJsonBody(request, MAX_ENGINE_BODY_BYTES)
      if (body === 'too_large') {
        sendJson(response, 413, { error: 'payload too large' })
        return
      }
      if (body === 'invalid') {
        sendJson(response, 400, { error: 'invalid json' })
        return
      }
      const sessionId = typeof body.session === 'string' ? body.session : ''
      const engineId = typeof body.engine === 'string' ? body.engine : ''
      const session = deps.store.getSession(sessionId)
      const matched = findBuiltinEngine(engineId)
      if (session === null || matched === null) {
        sendJson(response, 400, { error: 'invalid session or engine' })
        return
      }
      await deps.onSearchEngineChange?.(sessionId, matched.template)
      sendJson(response, 200, { ok: true })
      return
    }

    if (request.method !== 'GET') {
      sendText(response, 404, 'text/plain; charset=utf-8', 'not found')
      return
    }

    if (url.pathname === '/error') {
      sendText(response, 200, 'text/html; charset=utf-8', renderErrorPage(url.searchParams, assetOptions))
      return
    }

    if (url.pathname === '/proxy-blocked') {
      sendText(response, 200, 'text/html; charset=utf-8', renderProxyBlockedPage(url.searchParams, assetOptions))
      return
    }

    if (url.pathname === '/crash') {
      sendText(response, 200, 'text/html; charset=utf-8', renderCrashPage(url.searchParams, assetOptions))
      return
    }

    if (url.pathname === '/search') {
      const sessionId = url.searchParams.get('session') ?? ''
      if (deps.store.getSession(sessionId) === null) {
        sendText(response, 404, 'text/plain; charset=utf-8', 'unknown session')
        return
      }
      const query = (url.searchParams.get('q') ?? '').trim().slice(0, MAX_SEARCH_QUERY_CHARS)
      if (query === '') {
        response.writeHead(302, {
          location: `/start?session=${encodeURIComponent(sessionId)}`,
          'cache-control': 'no-store',
          'referrer-policy': 'no-referrer',
        })
        response.end()
        return
      }
      const engineId = url.searchParams.get('engine') ?? ''
      const matched = findBuiltinEngine(engineId)
      const currentTemplate = readCurrentSearchEngineTemplate(deps.store)
      const targetTemplate = matched?.template ?? currentTemplate
      response.writeHead(302, {
        location: buildSearchUrl(targetTemplate, query),
        'cache-control': 'no-store',
        'referrer-policy': 'no-referrer',
      })
      response.end()
      return
    }

    if (url.pathname === '/start') {
      const sessionId = url.searchParams.get('session') ?? ''
      const session = deps.store.getSession(sessionId)
      if (session === null) {
        sendText(response, 404, 'text/plain; charset=utf-8', 'unknown session')
        return
      }
      const history = deps.store.searchHistory({ sessionId, limit: 1 })
      const firstRun = history.length === 0
      const hasExternalPairing = deps.store
        .listPairings()
        .some((item) => item.revokedAt === null && item.harnessKind !== 'companion')
      const shouldAutoAnimate = !animatedSessions.has(sessionId)
      if (shouldAutoAnimate) animatedSessions.add(sessionId)
      const currentTemplate = readCurrentSearchEngineTemplate(deps.store)
      const matchedBuiltin = SEARCH_ENGINES.find((item) => item.template === currentTemplate) ?? null
      const engineOptionsHtml = [
        ...SEARCH_ENGINES.map(
          (engine) =>
            `<option value="${escapeHtml(engine.id)}" data-label="${escapeHtml(engine.name)}"${
              matchedBuiltin?.id === engine.id ? ' selected' : ''
            }>${escapeHtml(engine.name)}</option>`,
        ),
        ...(matchedBuiltin === null ? [`<option value="custom" data-label="自定义" selected>自定义</option>`] : []),
      ].join('')
      const initialEngineLabel = matchedBuiltin === null ? '自定义' : matchedBuiltin.name
      const initialPlaceholder =
        matchedBuiltin === null ? '在搜索引擎中搜索…' : `在 ${searchEngineName(currentTemplate)} 中搜索…`
      const html = renderStartPageHtml(
        {
          sessionId,
          csrfToken,
          shouldAutoAnimate,
          engineOptionsHtml,
          initialEngineLabel,
          initialPlaceholder,
          firstRun,
          showPairingHint: !hasExternalPairing,
        },
        assetOptions,
      )
      sendText(response, 200, 'text/html; charset=utf-8', html)
      return
    }

    const staticAsset = readStaticPageAsset(url.pathname, assetOptions)
    if (staticAsset !== null) {
      sendText(response, 200, staticAsset.contentType, staticAsset.body)
      return
    }

    sendText(response, 404, 'text/plain; charset=utf-8', 'not found')
  }

  const server: Server = createServer((request, response) => {
    void handleRequest(request, response).catch(() => {
      if (!response.headersSent) {
        sendText(response, 500, 'text/plain; charset=utf-8', 'internal error')
      } else {
        response.end()
      }
    })
  })

  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', () => resolveListen()))
  const address = server.address()
  if (address === null || typeof address === 'string') {
    throw new GinkoError('STAGE_UNAVAILABLE', '起始页服务监听失败')
  }
  expectedHost = `127.0.0.1:${address.port}`
  baseUrl = `http://${expectedHost}`
  void deps.clock
  return {
    urlForSession: (sessionId: string) => `${baseUrl}/start?session=${encodeURIComponent(sessionId)}`,
    errorPageUrl: ({ code, description, url }) => {
      const params = new URLSearchParams({
        code: String(code),
        description,
        url: url.slice(0, 2000),
      })
      return `${baseUrl}/error?${params.toString()}`
    },
    proxyBlockedPageUrl: ({ code, description, url, sessionId, identity, blocked }) => {
      const resolvedIdentity =
        typeof identity === 'string' && identity.trim() !== ''
          ? identity.trim().slice(0, 80)
          : typeof sessionId === 'string' && sessionId !== ''
            ? (deps.store.getSession(sessionId)?.name ?? '').trim().slice(0, 80)
            : ''
      const params = new URLSearchParams({
        code: String(code),
        description,
        url: url.slice(0, 2000),
        ...(resolvedIdentity !== '' ? { identity: resolvedIdentity } : {}),
        ...(blocked === true ? { blocked: '1' } : {}),
      })
      return `${baseUrl}/proxy-blocked?${params.toString()}`
    },
    crashPageUrl: ({ reason, url }) => {
      const params = new URLSearchParams({
        reason: reason.slice(0, 64),
        url: url.slice(0, 2000),
      })
      return `${baseUrl}/crash?${params.toString()}`
    },
    isStartPageUrl: (url: string) => url === `${baseUrl}/start` || url.startsWith(`${baseUrl}/start?`),
    isInternalPageUrl: (url: string) => url === baseUrl || url.startsWith(`${baseUrl}/`),
    close: () =>
      new Promise<void>((resolveClose) => {
        server.close(() => resolveClose())
      }),
  }
}

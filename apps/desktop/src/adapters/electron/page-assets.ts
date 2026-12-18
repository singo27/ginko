/**
 * 内置网页资产加载与槽位注入（支持 `dist/pages` 构建产物与无前置构建的单测 `src/pages` 回退）。
 *
 * 设计约束：
 * - 页面 HTML / CSS / TS 真源全部位于 `src/pages/**`，本模块只负责读取文件与受控注释槽位替换；
 * - 常规 HTTP 托管保持外部样式表与脚本（CSP `style-src 'self'`，零 `'unsafe-inline'`）；
 * - 仅当 `optional` 的 `start-page` 插件未挂载、调用方显式传 `inlineStyles: true` 构造 `data:text/html`
 *   兜底页时，才把同源样式内联进 `<style>`。
 */
import { existsSync, readFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import { dirname, extname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

export type BuiltinPageId = 'start' | 'error' | 'proxy-blocked' | 'crash'

export type StaticPageAsset = {
  contentType: string
  body: string
}

export type RenderStatusPageOptions = {
  /** 仅 `data:text/html` 降级兜底置 true：把外部 `<link rel="stylesheet">` 展开成内联 `<style>`。 */
  inlineStyles?: boolean
  pagesDir?: string
  preferSource?: boolean
}

export type StartPageTemplateInput = {
  sessionId: string
  csrfToken: string
  shouldAutoAnimate: boolean
  engineOptionsHtml: string
  initialEngineLabel: string
  initialPlaceholder: string
  firstRun: boolean
  /** 尚无外部 Agent 配对时展示轻量首屏接入入口（配对首个外部 Agent 后自动收起）。 */
  showPairingHint?: boolean
}

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function moduleBaseDir(): string {
  if (typeof __dirname === 'string' && __dirname !== '') return __dirname
  return dirname(fileURLToPath(import.meta.url))
}

/**
 * 解析内置页根目录：优先 `dist/pages`（打包 `app.asar` 与 `pnpm build` 后），
 * 不存在时回退 `src/pages`（纯源码 `vitest` 环境零前置构建直接可跑）。
 */
export function resolvePagesDir(options?: { pagesDir?: string; preferSource?: boolean }): string {
  if (options?.pagesDir !== undefined && options.pagesDir !== '') return resolve(options.pagesDir)
  const base = moduleBaseDir()
  const distCandidates = [
    // dist/electron/main.cjs -> dist/pages
    resolve(base, '..', 'pages'),
    // src/adapters/electron/page-assets.ts -> dist/pages
    resolve(base, '..', '..', '..', 'dist', 'pages'),
  ]
  const srcCandidates = [
    // src/adapters/electron/page-assets.ts -> src/pages
    resolve(base, '..', '..', 'pages'),
    // dist/electron/main.cjs -> src/pages（开发期未单独打 pages 时的兜底）
    resolve(base, '..', '..', 'src', 'pages'),
  ]
  const ordered =
    options?.preferSource === true ? [...srcCandidates, ...distCandidates] : [...distCandidates, ...srcCandidates]
  for (const candidate of ordered) {
    // 区分 dist/pages 与 src/pages：dist/pages 下带有编译产出的 assets/start.js；
    // preferSource=false 时优先命中完整构建目录，否则落回含 start/start.ts 的源码目录。
    const hasStartHtml = existsSync(join(candidate, 'start', 'index.html'))
    if (!hasStartHtml) continue
    if (options?.preferSource === true) {
      if (existsSync(join(candidate, 'start', 'start.ts'))) return candidate
      continue
    }
    if (existsSync(join(candidate, 'assets', 'start.js')) || existsSync(join(candidate, 'start', 'start.ts'))) {
      return candidate
    }
  }
  throw new Error(`找不到内置页面目录（基准路径：${base}）`)
}

/**
 * 成对注释槽位替换：`<!--slot:key-->默认预览内容<!--/slot:key-->` -> 运行时安全 HTML 片段。
 * 任一期望槽位在 HTML 中缺失时立即抛错，防止模板重构后静默漏注入。
 */
export function replaceSlots(template: string, slots: Readonly<Record<string, string>>): string {
  let output = template
  for (const [key, value] of Object.entries(slots)) {
    const pattern = new RegExp(`<!--slot:${key}-->[\\s\\S]*?<!--\\/slot:${key}-->`, 'g')
    if (!pattern.test(output)) {
      throw new Error(`内置页模板缺少槽位 <!--slot:${key}-->`)
    }
    output = output.replace(pattern, () => value)
  }
  return output
}

function resolveInsideRoot(rootDir: string, urlPathname: string): string | null {
  const normalizedRoot = resolve(rootDir)
  const relativePath = urlPathname.replace(/^\/+/, '')
  if (relativePath === '' || relativePath.includes('\0')) return null
  const candidate = resolve(normalizedRoot, relativePath)
  if (!candidate.startsWith(normalizedRoot + sep)) return null
  return candidate
}

/** 递归展开 CSS 文件内的相对 `@import`（仅供 `data:text/html` 离线兜底内联使用）。 */
function bundleCssFile(cssPath: string, rootDir: string, visited = new Set<string>()): string {
  const realTarget = resolve(cssPath)
  if (!realTarget.startsWith(resolve(rootDir) + sep) || visited.has(realTarget) || !existsSync(realTarget)) {
    return ''
  }
  visited.add(realTarget)
  const raw = readFileSync(realTarget, 'utf8')
  return raw.replace(/@import\s+['"]([^'"]+)['"]\s*;/g, (_match, specifier: string) => {
    const imported = specifier.startsWith('/')
      ? resolveInsideRoot(rootDir, specifier)
      : resolve(dirname(realTarget), specifier)
    if (imported === null) return ''
    return bundleCssFile(imported, rootDir, visited)
  })
}

function inlineStylesheets(html: string, rootDir: string): string {
  const withInlineStyle = html.replace(/<link\b[^>]*>/gi, (tag) => {
    if (!/\brel\s*=\s*["']stylesheet["']/i.test(tag)) return tag
    const hrefMatch = /\bhref\s*=\s*["']([^"']+)["']/i.exec(tag)
    const href = hrefMatch?.[1]
    if (href === undefined) return ''
    const target = resolveInsideRoot(rootDir, href)
    if (target === null) return ''
    const css = bundleCssFile(target, rootDir).replace(/<\/style/gi, '<\\/style')
    return `<style>${css}</style>`
  })
  return withInlineStyle.replace(/style-src\s+'self'/g, "style-src 'unsafe-inline'")
}

function isHttpRetryUrl(rawUrl: string): boolean {
  if (!/^https?:\/\//i.test(rawUrl)) return false
  try {
    const parsed = new URL(rawUrl)
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.host !== ''
  } catch {
    return false
  }
}

function readPageTemplate(
  pageId: BuiltinPageId,
  options?: { pagesDir?: string; preferSource?: boolean },
): { html: string; rootDir: string } {
  const rootDir = resolvePagesDir(options)
  const htmlPath = join(rootDir, pageId, 'index.html')
  return { html: readFileSync(htmlPath, 'utf8'), rootDir }
}

/** 读取静态样式 / 脚本资产（供本地 127.0.0.1 HTTP 服务响应 `/assets/*`、`/start.js` 与源码回退路径）。 */
export function readStaticPageAsset(
  pathname: string,
  options?: { pagesDir?: string; preferSource?: boolean },
): StaticPageAsset | null {
  const rootDir = resolvePagesDir(options)
  if (pathname === '/start.js') {
    const builtJs = join(rootDir, 'assets', 'start.js')
    if (existsSync(builtJs)) {
      return { contentType: 'application/javascript; charset=utf-8', body: readFileSync(builtJs, 'utf8') }
    }
    const sourceTs = join(rootDir, 'start', 'start.ts')
    if (existsSync(sourceTs)) {
      const stripped = stripTypeScriptTypes(readFileSync(sourceTs, 'utf8'), { mode: 'strip' })
      return { contentType: 'application/javascript; charset=utf-8', body: stripped }
    }
    return null
  }

  const target = resolveInsideRoot(rootDir, pathname)
  if (target === null || !existsSync(target)) return null
  const ext = extname(target).toLowerCase()
  if (ext === '.css') {
    // 源码回退模式下浏览器请求 `/start/start.css` 等，服务端直接展开相对 `@import` 避免二次路径偏差
    const body = pathname.startsWith('/assets/') ? readFileSync(target, 'utf8') : bundleCssFile(target, rootDir)
    return { contentType: 'text/css; charset=utf-8', body }
  }
  if (ext === '.js') {
    return { contentType: 'application/javascript; charset=utf-8', body: readFileSync(target, 'utf8') }
  }
  if (ext === '.ts') {
    const stripped = stripTypeScriptTypes(readFileSync(target, 'utf8'), { mode: 'strip' })
    return { contentType: 'application/javascript; charset=utf-8', body: stripped }
  }
  return null
}

/** Chromium 代理类网络错误判定（与 `sessionHost.proxyBlocked` 共同决定是否分流至代理阻断专页）。 */
export function isProxyErrorCode(code: number, description = ''): boolean {
  if (
    code === -111 || // ERR_TUNNEL_CONNECTION_FAILED
    code === -115 || // ERR_PROXY_AUTH_UNSUPPORTED
    code === -120 || // ERR_SOCKS_CONNECTION_FAILED
    code === -121 || // ERR_SOCKS_CONNECTION_HOST_UNREACHABLE
    code === -127 || // ERR_PROXY_AUTH_REQUESTED
    code === -130 || // ERR_PROXY_CONNECTION_FAILED
    code === -131 || // ERR_MANDATORY_PROXY_CONFIGURATION_FAILED
    code === -135 || // ERR_PROXY_AUTH_REQUESTED_WITH_NO_CONNECTION
    code === -136 || // ERR_PROXY_CERTIFICATE_INVALID
    code === -141 || // ERR_HTTPS_PROXY_TUNNEL_RESPONSE_REDIRECT
    code === -327 || // ERR_PAC_SCRIPT_FAILED
    code === -336 || // ERR_NO_SUPPORTED_PROXIES
    code === -341 // ERR_UNEXPECTED_PROXY_AUTH
  ) {
    return true
  }
  return /ERR_(?:(?:MANDATORY_|HTTPS_|UNEXPECTED_)?PROXY|SOCKS|TUNNEL|PAC|NO_SUPPORTED_PROXIES)/i.test(description)
}

function classifyNetworkBadge(code: number, description: string): string {
  if (code === -106 || /INTERNET_DISCONNECTED/i.test(description)) return '网络未连接'
  if (code === -105 || /NAME_NOT_RESOLVED/i.test(description)) return '域名解析失败'
  if (code === -118 || code === -7 || /TIMED_OUT/i.test(description)) return '连接超时'
  if ((code <= -200 && code >= -299) || /CERT|SSL|TLS/i.test(description)) return '安全连接异常'
  return '连接异常'
}

function renderFailedUrlSlot(failedUrl: string): string {
  return failedUrl === '' ? '' : `<div class="status-url"><code>${escapeHtml(failedUrl)}</code></div>`
}

export function renderStartPageHtml(
  input: StartPageTemplateInput,
  options?: { pagesDir?: string; preferSource?: boolean },
): string {
  const { html } = readPageTemplate('start', options)
  const emblemClass = input.shouldAutoAnimate ? 'emblem-btn is-pending-intro' : 'emblem-btn'
  const escapedSession = escapeHtml(input.sessionId)
  const escapedToken = escapeHtml(input.csrfToken)
  return replaceSlots(html, {
    'emblem-open': `<button type="button" id="brand-emblem" class="${emblemClass}" data-auto-animate="${
      input.shouldAutoAnimate ? '1' : '0'
    }" aria-label="重播银杏扇展动画" title="点击重播动画">`,
    'form-open': `<form id="search-form" class="search-form" action="/search" method="GET" data-session="${escapedSession}" data-token="${escapedToken}">`,
    'form-hidden': `<input type="hidden" name="session" value="${escapedSession}">`,
    'engine-options': input.engineOptionsHtml,
    'engine-label': escapeHtml(input.initialEngineLabel),
    'search-input': `<input id="search-input" class="search-input" type="search" name="q" autocomplete="off" autofocus placeholder="${escapeHtml(
      input.initialPlaceholder,
    )}" aria-label="搜索">`,
    'migration-hint': (() => {
      const links: string[] = []
      if (input.firstRun) {
        links.push('<a class="hint-link" href="ginko://migration">从 Chrome 迁移书签与历史 →</a>')
      }
      if (input.showPairingHint === true) {
        links.push('<a class="hint-link" href="ginko://pairing">连接你的 AI（Claude / Codex / Cursor…）→</a>')
      }
      return links.length === 0
        ? ''
        : `<p class="hint">${links.join('<span class="hint-sep" aria-hidden="true">·</span>')}</p>`
    })(),
  })
}

export function renderErrorPage(params: URLSearchParams, options?: RenderStatusPageOptions): string {
  const { html, rootDir } = readPageTemplate('error', options)
  const rawCode = (params.get('code') ?? '').slice(0, 32)
  const numericCode = Number(rawCode)
  const rawDescription = (params.get('description') ?? '页面加载失败').slice(0, 200)
  const failedUrl = (params.get('url') ?? '').slice(0, 2000)
  const badge = escapeHtml(classifyNetworkBadge(Number.isFinite(numericCode) ? numericCode : 0, rawDescription))
  const description = escapeHtml(rawDescription)
  const codeText = escapeHtml(rawCode)
  // 只有合法 http(s) 失败地址才给「重试」链接，避免错误页成为危险协议跳板。
  const actions = isHttpRetryUrl(failedUrl)
    ? `<div class="status-actions"><a class="action action-primary" href="${escapeHtml(failedUrl)}">重试</a></div>`
    : ''
  const rendered = replaceSlots(html, {
    badge: `<span class="status-badge error-badge"><span class="status-badge-dot" aria-hidden="true"></span>${badge}</span>`,
    headline: '页面加载失败',
    description: `${description}${codeText === '' ? '' : `（${codeText}）`}`,
    'failed-url': renderFailedUrlSlot(failedUrl),
    diagnostic: codeText === '' ? '' : `<p class="status-meta">错误代码：${codeText}</p>`,
    actions,
  })
  return options?.inlineStyles === true ? inlineStylesheets(rendered, rootDir) : rendered
}

export function renderProxyBlockedPage(params: URLSearchParams, options?: RenderStatusPageOptions): string {
  const { html, rootDir } = readPageTemplate('proxy-blocked', options)
  const rawCode = (params.get('code') ?? '').slice(0, 32)
  const rawDescription = (params.get('description') ?? '').slice(0, 200)
  const failedUrl = (params.get('url') ?? '').slice(0, 2000)
  const codeText = escapeHtml(rawCode)
  const descDetail =
    rawDescription === ''
      ? '当前身份配置的代理节点不可达或凭据不可用。为防止真实网络出口意外泄露，Ginko 已主动拦截本次请求，不会回退为本机直连。'
      : `当前身份代理不可用（${escapeHtml(rawDescription)}）。为防止真实网络出口泄露，Ginko 已主动拦截本次请求，不会回退为本机直连。`
  const retryLink = isHttpRetryUrl(failedUrl) ? `<a class="action" href="${escapeHtml(failedUrl)}">重试连接</a>` : ''
  const actions = `<div class="status-actions"><a class="action action-primary" href="ginko://identities">检查身份代理设置</a>${retryLink}</div>`
  const rendered = replaceSlots(html, {
    description: descDetail,
    'failed-url': renderFailedUrlSlot(failedUrl),
    diagnostic: codeText === '' ? '' : `<p class="status-meta">诊断代码：${codeText}</p>`,
    actions,
  })
  return options?.inlineStyles === true ? inlineStylesheets(rendered, rootDir) : rendered
}

function formatCrashReasonLabel(reason: string): string {
  if (reason === 'oom') return '内存不足（oom）'
  if (reason === 'killed') return '进程被终止（killed）'
  if (reason === 'launch-failed') return '渲染进程启动失败（launch-failed）'
  if (reason === 'integrity-failure') return '代码完整性校验失败（integrity-failure）'
  if (reason === 'abnormal-exit') return '异常退出（abnormal-exit）'
  if (reason === '' || reason === 'crashed') return '异常退出（crashed）'
  return escapeHtml(reason)
}

export function renderCrashPage(params: URLSearchParams, options?: RenderStatusPageOptions): string {
  const { html, rootDir } = readPageTemplate('crash', options)
  const rawReason = (params.get('reason') ?? 'crashed').slice(0, 64)
  const failedUrl = (params.get('url') ?? '').slice(0, 2000)
  const actions = isHttpRetryUrl(failedUrl)
    ? `<div class="status-actions"><a class="action action-primary" href="${escapeHtml(failedUrl)}">重新加载页面</a></div>`
    : ''
  const rendered = replaceSlots(html, {
    description: '该标签页的网页渲染进程意外终止，其它身份与浏览器主窗口不受影响。你可以重新加载恢复访问。',
    'failed-url': renderFailedUrlSlot(failedUrl),
    diagnostic: `<p class="status-meta">退出原因：${formatCrashReasonLabel(rawReason)}</p>`,
    actions,
  })
  return options?.inlineStyles === true ? inlineStylesheets(rendered, rootDir) : rendered
}

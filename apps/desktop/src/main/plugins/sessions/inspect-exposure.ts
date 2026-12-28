/**
 * `session_inspectExposure`（0014 F）：只读暴露面，禁止 CDP / 为自检导航公网。
 * `probeExit` 默认关；探测走该身份 Session 网络栈，审计不含账密。
 */
import { resolveSessionUserAgent, type Session } from '@ginko/browser-core'
import type {
  CommandInput,
  CommandOutput,
  ExposureSharedSurface,
  ExposureUserAgentData,
  SessionExposureReport,
} from '@ginko/desktop-contracts'

export const EXIT_PROBE_URL = 'https://cloudflare.com/cdn-cgi/trace'
export const EXIT_PROBE_TIMEOUT_MS = 4_000
const UA_CH_UNEXPOSED = '页面未暴露'

const PAGE_ENV_SCRIPT = `(() => {
  const data = navigator.userAgentData
  return {
    userAgent: String(navigator.userAgent ?? ''),
    language: String(navigator.language ?? ''),
    languages: Array.from(navigator.languages ?? []).map(String),
    timeZone: String(Intl.DateTimeFormat().resolvedOptions().timeZone ?? ''),
    userAgentData: data
      ? {
          brands: Array.from(data.brands ?? []).map((item) => ({
            brand: String(item.brand ?? ''),
            version: String(item.version ?? ''),
          })),
          platform: String(data.platform ?? ''),
          mobile: Boolean(data.mobile),
        }
      : null,
  }
})()`

export const SHARED_SURFACES: readonly ExposureSharedSurface[] = [
  { id: 'gpu', shared: true, note: 'GPU 设备特征仍跨身份共享（本刀不做伪装）' },
  { id: 'canvas', shared: true, note: 'Canvas 指纹仍跨身份共享（本刀不做伪装）' },
  { id: 'webgl', shared: true, note: 'WebGL 渲染器/参数仍跨身份共享（本刀不做伪装）' },
  { id: 'font', shared: true, note: '系统字体列表仍跨身份共享（本刀不做伪装）' },
  { id: 'screen', shared: true, note: '屏幕分辨率/色深仍跨身份共享（本刀不做伪装）' },
  { id: 'chromium', shared: true, note: 'Chromium 版本与构建仍跨身份共享（本刀不做伪装）' },
  { id: 'tls', shared: true, note: 'TLS 指纹仍跨身份共享（本刀不做伪装）' },
]

export type InspectableElectronSession = {
  getUserAgent?(): string
  fetch?(
    input: string,
    init?: { signal?: AbortSignal },
  ): Promise<{ ok?: boolean; status?: number; text(): Promise<string> }>
}

export type InspectExposurePageRuntime = {
  listAllForSession(sessionId: string): ReadonlyArray<{ tabId: string }>
  webContentsFor(tabId: string): { executeJavaScript(code: string): Promise<unknown> }
}

export type InspectExposureDeps = {
  sessions: { get(sessionId: string): Session }
  getElectronSession: (sessionId: string) => InspectableElectronSession | undefined
  proxyBlocked: { has(sessionId: string): boolean }
  getNativeUserAgent: (sessionId: string) => string | null
  hideClientUserAgent?: boolean
  getPageRuntime: (sessionId: string) => InspectExposurePageRuntime | null
  resolveProxy: (session: Session) => {
    config: { mode: string; rules?: string; bypassList?: string }
    source: 'session' | 'software' | 'system'
    label?: string
  }
  onAudit: (event: { type: string; [key: string]: unknown }) => void
}

type PageEnv = {
  userAgent: string
  language: string
  languages: string[]
  timeZone: string
  userAgentData: ExposureUserAgentData
}

/** 去掉 `user:pass@` / `user@`，避免 EffectiveProxy 内存 rules 泄漏到人侧响应。 */
export function redactProxyUserinfo(rules: string): string {
  return rules.replace(/(\/\/)[^/@\s]+@/g, '$1')
}

function webRtcPolicyForProxyMode(mode: string): SessionExposureReport['webRtcPolicy'] {
  return mode === 'direct' ? 'default' : 'disable_non_proxied_udp'
}

function osTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
}

function osLanguage(): string {
  return Intl.DateTimeFormat().resolvedOptions().locale || 'en-US'
}

function isPageEnv(value: unknown): value is PageEnv {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const row = value as Record<string, unknown>
  return typeof row.userAgent === 'string' && typeof row.language === 'string' && typeof row.timeZone === 'string'
}

async function readPageEnv(runtime: InspectExposurePageRuntime | null, sessionId: string): Promise<PageEnv | null> {
  if (runtime === null) return null
  for (const entry of runtime.listAllForSession(sessionId)) {
    try {
      const raw = await runtime.webContentsFor(entry.tabId).executeJavaScript(PAGE_ENV_SCRIPT)
      if (isPageEnv(raw)) {
        return {
          userAgent: raw.userAgent,
          language: raw.language,
          languages: Array.isArray(raw.languages) ? raw.languages.filter((item) => typeof item === 'string') : [],
          timeZone: raw.timeZone,
          userAgentData: normalizeUaCh(raw.userAgentData),
        }
      }
    } catch {
      // 标签 webContents 可能已销毁
    }
  }
  return null
}

function normalizeUaCh(value: unknown): ExposureUserAgentData {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  const row = value as {
    brands?: unknown
    platform?: unknown
    mobile?: unknown
  }
  const brands = Array.isArray(row.brands)
    ? row.brands.flatMap((item) => {
        if (item === null || typeof item !== 'object') return []
        const brand = item as { brand?: unknown; version?: unknown }
        if (typeof brand.brand !== 'string' || typeof brand.version !== 'string') return []
        return [{ brand: brand.brand, version: brand.version }]
      })
    : []
  return {
    brands,
    platform: typeof row.platform === 'string' ? row.platform : '',
    mobile: row.mobile === true,
  }
}

function sessionUserAgent(
  session: Session,
  electronSession: InspectableElectronSession | undefined,
  native: string | null,
  hideClientToken: boolean,
): string | null {
  const applied = electronSession?.getUserAgent?.()?.trim()
  if (applied !== undefined && applied !== '') return applied
  if (native !== null) {
    const resolved = resolveSessionUserAgent(session.userAgent, native, { hideClientToken })
    return resolved === '' ? null : resolved
  }
  const explicit = session.userAgent?.trim()
  return explicit !== undefined && explicit !== '' ? explicit : null
}

function parseTrace(text: string): { ip?: string; colo?: string; loc?: string } {
  const out: { ip?: string; colo?: string; loc?: string } = {}
  for (const line of text.split('\n')) {
    const split = line.indexOf('=')
    if (split <= 0) continue
    const key = line.slice(0, split).trim()
    const value = line.slice(split + 1).trim()
    if (value === '') continue
    if (key === 'ip' || key === 'colo' || key === 'loc') out[key] = value
  }
  return out
}

function probeErrorCode(error: unknown): string {
  const name = error !== null && typeof error === 'object' && 'name' in error ? String(error.name) : ''
  if (name === 'AbortError' || name === 'TimeoutError') return 'probe_timeout'
  return 'probe_failed'
}

async function probeExitIp(
  electronSession: InspectableElectronSession | undefined,
): Promise<NonNullable<SessionExposureReport['exit']>> {
  const fetch = electronSession?.fetch
  if (fetch === undefined) return { probed: false, error: 'partition_unmounted' }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), EXIT_PROBE_TIMEOUT_MS)
  try {
    const response = await fetch(EXIT_PROBE_URL, { signal: controller.signal })
    if (response.ok === false) return { probed: false, error: `http_${response.status ?? 0}` }
    const summary = parseTrace(await response.text())
    return { probed: true, ...summary }
  } catch (error) {
    return { probed: false, error: probeErrorCode(error) }
  } finally {
    clearTimeout(timer)
  }
}

export async function inspectSessionExposure(
  deps: InspectExposureDeps,
  input: CommandInput<'session_inspectExposure'>,
): Promise<CommandOutput<'session_inspectExposure'>> {
  const session = deps.sessions.get(input.sessionId)
  const unavailable: string[] = []
  const electronSession = deps.getElectronSession(input.sessionId)
  if (electronSession === undefined) unavailable.push('partition_unmounted')

  let proxyBlocked = deps.proxyBlocked.has(input.sessionId)
  let webRtcMode = 'system'
  const report: SessionExposureReport = {
    sessionId: input.sessionId,
    proxyBlocked,
    unavailable,
    userAgent: { value: null, from: 'session' },
    userAgentData: null,
    userAgentDataNote: UA_CH_UNEXPOSED,
    timeZone: { value: osTimeZone(), from: 'os' },
    language: { value: osLanguage(), from: 'os' },
    languages: { value: [osLanguage()], from: 'os' },
    webRtcPolicy: webRtcPolicyForProxyMode(webRtcMode),
    sharedSurfaces: [...SHARED_SURFACES],
  }

  try {
    const effective = deps.resolveProxy(session)
    report.proxySource = effective.source
    if (effective.label !== undefined) report.proxyLabel = effective.label
    if (
      effective.config.mode === 'direct' ||
      effective.config.mode === 'system' ||
      effective.config.mode === 'fixed_servers'
    ) {
      report.proxyMode = effective.config.mode
    }
    if (typeof effective.config.rules === 'string') report.proxyRules = redactProxyUserinfo(effective.config.rules)
    if (typeof effective.config.bypassList === 'string') report.proxyBypass = effective.config.bypassList
    webRtcMode = effective.config.mode
  } catch {
    proxyBlocked = true
    report.proxyBlocked = true
    unavailable.push('proxy_resolve_failed')
    webRtcMode = 'system'
  }
  report.webRtcPolicy = webRtcPolicyForProxyMode(webRtcMode)

  const page = await readPageEnv(deps.getPageRuntime(input.sessionId), input.sessionId)
  if (page !== null) {
    report.userAgent = { value: page.userAgent, from: 'page' }
    report.timeZone = { value: page.timeZone || osTimeZone(), from: 'page' }
    report.language = { value: page.language || osLanguage(), from: 'page' }
    report.languages = { value: page.languages.length > 0 ? page.languages : [report.language.value], from: 'page' }
    report.userAgentData = page.userAgentData
    if (page.userAgentData === null) report.userAgentDataNote = UA_CH_UNEXPOSED
    else delete report.userAgentDataNote
  } else {
    report.userAgent = {
      value: sessionUserAgent(
        session,
        electronSession,
        deps.getNativeUserAgent(input.sessionId),
        deps.hideClientUserAgent === true,
      ),
      from: 'session',
    }
  }

  if (input.probeExit === true) {
    if (report.proxyBlocked) {
      report.exit = { probed: false, error: 'proxy_blocked' }
      return report
    }
    if (electronSession?.fetch !== undefined) {
      deps.onAudit({ type: 'session_exposure_probed', sessionId: input.sessionId })
    }
    report.exit = await probeExitIp(electronSession)
  }
  return report
}

/**
 * 诊断日志出口脱敏（`decisions/0041` / `security.md` §2）。
 *
 * 纪律：脱敏发生在**写入口**，且对 `shell.renderer` / MCP 桥消息在 main 侧再脱敏一次。
 * 只保留定位所需信息：URL 仅 origin + pathname（长数字 / UUID / 32+ hex 段掩码），
 * 禁止页面标题、元素文本、请求 / 响应 body 与 header；错误只留 name / message / code 与栈前 3 帧。
 */
import type { LogErrorSummary, LogRecord } from '@ginko/desktop-contracts'

const SENSITIVE_KEY_PATTERN = /(cookie|authorization|password|passwd|secret|token|credential|api[-_]?key|ginko_pat)/i
const SENSITIVE_VALUE_PREFIX = /^(bearer\s+|basic\s+|ginko_pat_|sk-|ghp_|xox[baprs]-)/i
const URL_PATTERN = /https?:\/\/[^\s"'<>]+/g
const URL_USERINFO_PATTERN = /(\b(?:https?|wss?|socks5h?|socks4a?):\/\/)[^/\s@]+@/gi
const INLINE_HEADER_SECRET_PATTERN = /\b(set-cookie|cookie|authorization)\s*:\s*[^\r\n]+/gi
const INLINE_AUTH_HEADER_PATTERN = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi
const INLINE_GINKO_PAT_PATTERN = /\bginko_pat_[A-Za-z0-9_-]{6,}/gi
const INLINE_PROVIDER_TOKEN_PATTERN = /\b(?:sk|pk|ghp|gho|github_pat|xox[baprs])[-_][A-Za-z0-9_-]{8,}/g
const INLINE_JWT_PATTERN = /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{6,}\b/g
const INLINE_KV_SECRET_PATTERN =
  /(["']?)([A-Za-z0-9_-]{0,24}(?:password|passwd|pwd|secret|token|api[-_]?key|apikey|credential|authorization|cookie|private[_-]?key)[A-Za-z0-9_-]{0,24})\1(\s*[:=]\s*)(?:"[^"\r\n]{1,4096}"|'[^'\r\n]{1,4096}'|[^\s"',;}\])]{2,4096})/gi
const UUID_PATTERN = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi
const LONG_HEX_PATTERN = /\b[0-9a-f]{32,}\b/gi
const LONG_DIGITS_PATTERN = /\b\d{6,}\b/g
const MASK = '***'
const REDACTED = '[REDACTED]'

function maskSegment(segment: string): string {
  return segment.replace(UUID_PATTERN, MASK).replace(LONG_HEX_PATTERN, MASK).replace(LONG_DIGITS_PATTERN, MASK)
}

function maskUrl(raw: string): string {
  try {
    const url = new URL(raw)
    const path = url.pathname
      .split('/')
      .map((segment) => maskSegment(segment))
      .join('/')
    return `${url.origin}${path}`
  } catch {
    // 非法 URL：丢弃 query / fragment，再按通用规则掩码。
    return maskSensitiveText(raw.replace(/[?#].*$/, ''), false)
  }
}

/** 文本级脱敏（不做键名判断）；覆盖行中凭据/令牌/Cookie 头/URL 账密（含 ws/wss/socks5）与长标识符。 */
export function maskSensitiveText(input: string, maskUrls = true): string {
  let output = input
    .replace(URL_USERINFO_PATTERN, '$1[REDACTED]@')
    .replace(INLINE_HEADER_SECRET_PATTERN, `$1: ${REDACTED}`)
    .replace(INLINE_AUTH_HEADER_PATTERN, `$1 ${REDACTED}`)
    .replace(INLINE_GINKO_PAT_PATTERN, REDACTED)
    .replace(INLINE_PROVIDER_TOKEN_PATTERN, REDACTED)
    .replace(INLINE_JWT_PATTERN, REDACTED)
    .replace(INLINE_KV_SECRET_PATTERN, `$1$2$1$3${REDACTED}`)
  if (maskUrls) {
    output = output.replace(URL_PATTERN, (raw) => maskUrl(raw))
  }
  output = output.replace(UUID_PATTERN, MASK).replace(LONG_HEX_PATTERN, MASK).replace(LONG_DIGITS_PATTERN, MASK)
  return output
}

function redactError(error: LogErrorSummary): LogErrorSummary {
  const stack = error.stack
    ?.slice(0, 3)
    .map((frame) => maskSensitiveText(frame))
    .filter((frame) => frame !== '')
  return {
    name: maskSensitiveText(error.name),
    message: maskSensitiveText(error.message),
    ...(error.code !== undefined ? { code: error.code } : {}),
    ...(stack !== undefined && stack.length > 0 ? { stack } : {}),
  }
}

function redactValue(value: unknown, key: string | undefined, depth: number): unknown {
  if (key !== undefined && SENSITIVE_KEY_PATTERN.test(key)) return REDACTED
  if (typeof value === 'string') {
    if (SENSITIVE_VALUE_PREFIX.test(value.trim())) return REDACTED
    return maskSensitiveText(value)
  }
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) return value
  if (typeof value === 'bigint') return value.toString()
  if (depth >= 4) return '[depth-limit]'
  if (Array.isArray(value)) return value.slice(0, 20).map((item) => redactValue(item, undefined, depth + 1))
  if (typeof value === 'object') {
    const output: Record<string, unknown> = {}
    for (const [childKey, child] of Object.entries(value as Record<string, unknown>).slice(0, 30)) {
      output[childKey] = redactValue(child, childKey, depth + 1)
    }
    return output
  }
  return String(value)
}

/** 对任意诊断结构化数据（如导出设置快照）做深度递归脱敏；返回新值，不修改入参。 */
export function redactDiagnosticValue(value: unknown): unknown {
  return redactValue(value, undefined, 0)
}

/** 对完整信封出口脱敏；返回新对象，不修改入参。 */
export function redactRecord(record: LogRecord): LogRecord {
  return {
    ...record,
    msg: maskSensitiveText(record.msg),
    ...(record.data !== undefined ? { data: redactValue(record.data, undefined, 0) as Record<string, unknown> } : {}),
    ...(record.err !== undefined ? { err: redactError(record.err) } : {}),
  }
}

/** 供错误对象转摘要：立即对 name / message / stack 脱敏，只取栈前 3 帧。 */
export function toErrorSummary(error: unknown): LogErrorSummary {
  if (error instanceof Error) {
    const stack = error.stack
      ?.split('\n')
      .slice(1, 4)
      .map((frame) => maskSensitiveText(frame))
      .filter((frame) => frame !== '')
    const code = (error as Error & { code?: unknown }).code
    return {
      name: maskSensitiveText(error.name),
      message: maskSensitiveText(error.message),
      ...(typeof code === 'string' ? { code } : {}),
      ...(stack !== undefined && stack.length > 0 ? { stack } : {}),
    }
  }
  return { name: 'Error', message: maskSensitiveText(String(error)) }
}

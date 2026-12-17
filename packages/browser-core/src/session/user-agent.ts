/**
 * 会话默认 User-Agent 卫生（`docs/design/01-browser/session-model.md` §2.1 / `0053`）：
 * 未设整串覆盖时剥离 `Electron/<version>`，对齐内置 Chromium；空串不算覆盖。
 */
export function stripElectronToken(ua: string): string {
  return ua
    .replace(/\s*Electron\/[^\s]+/gi, '')
    .replace(/\s{2,}/g, ' ')
    .trim()
}

/**
 * 显式覆盖优先；否则对内置 UA 去 `Electron/`。
 * 返回空串表示无法得到可写入的 UA，调用方禁止把它交给 `setUserAgent('')`。
 */
export function resolveSessionUserAgent(explicit: string | undefined, nativeUa: string): string {
  const trimmed = typeof explicit === 'string' ? explicit.trim() : ''
  if (trimmed !== '') return trimmed
  return stripElectronToken(nativeUa)
}

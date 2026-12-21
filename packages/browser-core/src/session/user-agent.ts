/**
 * 会话默认 User-Agent 卫生（`docs/design/01-browser/session-model.md` §2.1 / `0053`）：
 * 未设整串覆盖时剥离 `Electron/<version>`，对齐内置 Chromium；空串不算覆盖。
 * 开启「隐藏 Ginko 浏览器标识」时，进一步剥离客户端应用标识（如 `Ginko/<ver>`、`GinkoDev/<ver>`）。
 */
export type ResolveUserAgentOptions = {
  /** 是否同时剥离默认 UA 中的客户端（Ginko）应用标识。 */
  hideClientToken?: boolean
}

export function stripElectronToken(ua: string): string {
  return ua
    .replace(/\s*Electron\/[^\s]+/gi, '')
    .replace(/\s{2,}/g, ' ')
    .trim()
}

/**
 * 剥离 `Electron/<version>` 及客户端应用标识（如 `Ginko/<ver>`、`GinkoDev/<ver>`、`@ginko/desktop/<ver>`），
 * 仅保留标准 Chromium User-Agent；幂等。
 */
export function stripClientUserAgentToken(ua: string): string {
  return stripElectronToken(ua)
    .replace(/(\(KHTML,\s*like\s*Gecko\))\s+(?:(?!Chrome\/)\S+\s+)+(?=Chrome\/)/gi, '$1 ')
    .replace(/\s*(?:@ginko\/[^\s]+|Ginko(?:Dev)?\/[^\s]+)/gi, '')
    .replace(/\s{2,}/g, ' ')
    .trim()
}

/**
 * 显式覆盖优先；否则对内置 UA 去 `Electron/`（启用 `hideClientToken` 时一并去客户端标识）。
 * 返回空串表示无法得到可写入的 UA，调用方禁止把它交给 `setUserAgent('')`。
 */
export function resolveSessionUserAgent(
  explicit: string | undefined,
  nativeUa: string,
  options: ResolveUserAgentOptions = {},
): string {
  const trimmed = typeof explicit === 'string' ? explicit.trim() : ''
  if (trimmed !== '') return trimmed
  return options.hideClientToken === true ? stripClientUserAgentToken(nativeUa) : stripElectronToken(nativeUa)
}

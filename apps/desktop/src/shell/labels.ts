/** 壳层展示用枚举 → 中文标签（内部英文 id 不直接上屏）。 */

/** 身份副标题：优先账号备注；未备注时优先匹配已安装平台插件展示名，不把 `generic` 这类内部枚举喷给用户。 */
export function identitySubtitle(
  accountHint: string | null | undefined,
  platform: string,
  installedPackages?: ReadonlyArray<{ id: string; name: string }>,
): string {
  const hint = (accountHint ?? '').trim()
  if (hint !== '') return hint
  if (platform === '' || platform === 'generic') return '未标注'
  const matched = installedPackages?.find((pkg) => pkg.id === platform)
  if (matched !== undefined && matched.name.trim() !== '') return matched.name.trim()
  return platform
}

/** 已配对 harness 类型。 */
export function harnessLabel(harnessKind: string): string {
  switch (harnessKind) {
    case 'claude-code':
      return 'Claude Code'
    case 'codex':
      return 'Codex'
    case 'cursor':
      return 'Cursor'
    case 'generic':
      return '通用客户端'
    default:
      return harnessKind
  }
}

/** 能力档位（动作记录筛选与行标签）。 */
export function tierLabel(tier: string): string {
  switch (tier) {
    case 'read':
      return '只读'
    case 'act':
      return '动作'
    case 'act.lent':
      return '借出动作'
    case 'system':
      return '系统'
    case 'data.write':
      return '数据写'
    case 'platform.write':
      return '平台写'
    case 'gate_request':
      return '写闸门'
    case 'human-only':
      return '仅人'
    default:
      return tier
  }
}

/** 身份网络代理模式标签。 */
export function proxyModeLabel(
  mode: 'direct' | 'system' | 'inherit' | 'profile' | 'fixed_servers' | undefined,
  profileLabel?: string,
): string {
  if (mode === 'direct') return '直连'
  if (mode === 'fixed_servers') return '固定代理'
  if (mode === 'inherit') return '跟随软件默认'
  if (mode === 'profile') return profileLabel !== undefined && profileLabel !== '' ? profileLabel : '已选配置'
  return '跟随系统'
}

/** 生效代理来源（`EffectiveProxy.source`）。 */
export function proxySourceLabel(source: 'session' | 'software' | 'system' | undefined): string {
  if (source === 'software') return '软件默认'
  if (source === 'system') return '系统'
  if (source === 'session') return '身份配置'
  return '未知'
}

/** 暴露面字段来源。 */
export function exposureFromLabel(from: 'page' | 'session' | 'os'): string {
  if (from === 'page') return '页面'
  if (from === 'session') return '身份'
  return '系统'
}

/** WebRTC 策略面向用户的中文标签。 */
export function webRtcPolicyLabel(policy: string): string {
  if (policy === 'disable_non_proxied_udp') return '仅经代理转发（禁用直连 UDP）'
  if (policy === 'default') return '系统默认'
  return policy
}

/** 跨身份共享面面向用户的中文标签。 */
export function sharedSurfaceLabel(id: string): string {
  const labels: Record<string, string> = {
    gpu: 'GPU 设备',
    canvas: 'Canvas 渲染',
    webgl: 'WebGL 参数',
    font: '系统字体',
    screen: '屏幕分辨率',
    chromium: '浏览器内核版本',
    tls: 'TLS 握手特征',
  }
  return labels[id] ?? id
}

/** 宿主操作系统中文标签。 */
export function platformSystemLabel(platform: 'macos' | 'windows' | 'linux'): string {
  if (platform === 'macos') return 'macOS'
  if (platform === 'windows') return 'Windows'
  return 'Linux'
}

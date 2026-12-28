/**
 * 身份色与健康态展示的唯一工具层。
 *
 * 纪律：具体色值只在 `styles.css` 的身份色板里定义一次；组件里只按 token 切
 * `.identity-<token>` 类（该类只设置 `--identity-color`），不得再出现 `:style` 拼色值。
 */
import type { SessionSummary } from '@ginko/desktop-contracts'

/** 10 色身份色板 token（与 `sessions.color` 一一对应，顺序即新建身份的轮转顺序）。 */
export const COLOR_TOKENS = [
  'crimson',
  'tangerine',
  'amber',
  'lime',
  'jade',
  'teal',
  'azure',
  'indigo',
  'violet',
  'magenta',
] as const

export type IdentityColorToken = (typeof COLOR_TOKENS)[number]

/** 身份色类名：设置 `--identity-color`，供本元素及其后代的身份色组件类使用。 */
export function identityClass(color: string): string {
  return `identity-${color}`
}

/** 健康态中文标签（会话行 / 快速切换面板）。 */
export function healthLabel(health: SessionSummary['health']): string {
  if (health === 'valid') return '在线'
  if (health === 'expired') return '需登录'
  if (health === 'challenge') return '需验证'
  return '未知'
}

/** 健康态文字色（语义 token，不新增色值）。 */
export function healthClass(health: SessionSummary['health']): string {
  if (health === 'valid') return 'text-success'
  if (health === 'expired') return 'text-warning'
  if (health === 'challenge') return 'text-danger'
  return 'text-text-muted'
}

/** 身份色中文名（色板悬停 / 读屏提示用；内部 token 不上屏）。 */
export function identityColorLabel(color: string): string {
  const labels: Record<string, string> = {
    crimson: '绯红',
    tangerine: '橘橙',
    amber: '琥珀',
    lime: '青柠',
    jade: '翠玉',
    teal: '青碧',
    azure: '天蓝',
    indigo: '靛蓝',
    violet: '紫罗兰',
    magenta: '品红',
  }
  return labels[color] ?? color
}

/**
 * 收齐态 28×28 会话 chip 首字（`decisions/0056`）：
 * 形如 `平台 · 店铺名` / `平台-店铺名` 时取分隔符后的店铺名首字，避免同平台多店缩成重复字；
 * 无分隔符时回退取名称首字。
 */
export function sessionShortGlyph(name: string): string {
  const trimmed = name.trim()
  if (trimmed === '') return '?'
  const parts = trimmed
    .split(/[·•\-—/:：|]+/)
    .map((part) => part.trim())
    .filter((part) => part !== '')
  const target = parts.length > 1 ? (parts[parts.length - 1] ?? trimmed) : trimmed
  return Array.from(target)[0] ?? '?'
}

export interface SessionDropPlan {
  togglePin: boolean
  toIndex: number | null
}

/**
 * 计算会话拖拽放置计划（支持同组调序与跨组自动切换固定态）：
 * - 同组：仅返回目标 `toIndex`（无位移返回 `null`）；
 * - 未固定 → 固定：`togglePin = true`（`session_togglePin` 会先追加到固定组末尾），
 *   若目标插槽不是固定组末尾则继续 `reorder` 到 `toIndex`；
 * - 固定 → 未固定：`togglePin = true`（`session_togglePin` 会先插回普通组首位），
 *   若目标插槽不是普通组首位则继续 `reorder` 到 `toIndex`。
 */
export function computeSessionDropPlan(
  sessions: readonly Pick<SessionSummary, 'id' | 'pinned'>[],
  dragSessionId: string,
  targetSessionId: string,
  edge: 'before' | 'after',
): SessionDropPlan | null {
  if (dragSessionId === targetSessionId) return null
  const fromIndex = sessions.findIndex((session) => session.id === dragSessionId)
  const targetIndex = sessions.findIndex((session) => session.id === targetSessionId)
  if (fromIndex < 0 || targetIndex < 0) return null

  const source = sessions[fromIndex]
  const target = sessions[targetIndex]
  if (source === undefined || target === undefined) return null

  if (source.pinned === target.pinned) {
    const rawSlot = edge === 'before' ? targetIndex : targetIndex + 1
    const toIndex = fromIndex < rawSlot ? rawSlot - 1 : rawSlot
    return toIndex === fromIndex ? null : { togglePin: false, toIndex }
  }

  const pinnedCount = sessions.filter((session) => session.pinned).length
  if (!source.pinned && target.pinned) {
    const desiredIndex = edge === 'before' ? targetIndex : targetIndex + 1
    return {
      togglePin: true,
      toIndex: desiredIndex === pinnedCount ? null : desiredIndex,
    }
  }

  const defaultAfterUnpin = pinnedCount - 1
  const desiredIndex = edge === 'before' ? targetIndex - 1 : targetIndex
  return {
    togglePin: true,
    toIndex: desiredIndex === defaultAfterUnpin ? null : desiredIndex,
  }
}

/**
 * 计算会话同组拖拽放置后的目标下标（`session_reorder` 入参）。
 * 仅允许同组（同为固定或同为普通）重排；跨组或无位置变化返回 `null`。
 */
export function computeSessionReorderIndex(
  sessions: readonly Pick<SessionSummary, 'id' | 'pinned'>[],
  dragSessionId: string,
  targetSessionId: string,
  edge: 'before' | 'after',
): number | null {
  const plan = computeSessionDropPlan(sessions, dragSessionId, targetSessionId, edge)
  if (plan === null || plan.togglePin) return null
  return plan.toIndex
}

/** 判断指定会话是否可在所属分组内上移（`delta = -1`）或下移（`delta = 1`）。 */
export function canMoveSessionInGroup(
  sessions: readonly Pick<SessionSummary, 'id' | 'pinned'>[],
  sessionId: string,
  delta: -1 | 1,
): boolean {
  const index = sessions.findIndex((session) => session.id === sessionId)
  if (index < 0) return false
  const neighbor = sessions[index + delta]
  return neighbor !== undefined && neighbor.pinned === sessions[index]?.pinned
}

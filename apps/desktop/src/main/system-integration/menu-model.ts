/**
 * 托盘菜单模型（纯函数）：显示 / 新建 / 身份 / 设置 / 关闭行为 A/B / 退出。
 */
import { normalizeCloseBehavior, type CloseBehavior } from '@ginko/desktop-contracts'

export type TrayIdentityItem = {
  sessionId: string
  name: string
  opened: boolean
}

export type CloseBehaviorOption = {
  id: CloseBehavior
  label: string
  checked: boolean
  enabled: boolean
}

export type TrayMenuModel = {
  showAllLabel: string
  newWindowLabel: string
  identitiesLabel: string
  identities: TrayIdentityItem[]
  openSettingsLabel: string
  closeBehaviorLabel: string
  closeBehaviorOptions: CloseBehaviorOption[]
  quitLabel: string
}

export type TrayMenuModelInput = {
  sessions: readonly { id: string; name: string; lastUsedAt: number }[]
  openSessionIds: ReadonlySet<string>
  closeBehavior: CloseBehavior
  trayAvailable: boolean
}

export function buildTrayMenuModel(input: TrayMenuModelInput): TrayMenuModel {
  const behavior = normalizeCloseBehavior(input.closeBehavior)
  const identities = [...input.sessions]
    .sort((a, b) => b.lastUsedAt - a.lastUsedAt)
    .map((session) => ({
      sessionId: session.id,
      name: session.name,
      opened: input.openSessionIds.has(session.id),
    }))
  return {
    showAllLabel: '显示所有窗口',
    newWindowLabel: '新建窗口',
    identitiesLabel: '打开身份',
    identities,
    openSettingsLabel: '设置…',
    closeBehaviorLabel: '关闭窗口时',
    closeBehaviorOptions: [
      {
        id: 'tray',
        label: '关闭到系统托盘，后台继续运行',
        checked: behavior === 'tray',
        enabled: input.trayAvailable,
      },
      {
        id: 'quit',
        label: '关闭最后一个窗口即完全退出',
        checked: behavior === 'quit',
        enabled: true,
      },
    ],
    quitLabel: '退出 Ginko',
  }
}

export function identityMenuLabel(item: TrayIdentityItem): string {
  return item.opened ? `${item.name}（已打开）` : item.name
}

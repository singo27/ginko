/**
 * 全局快速跳转 / 命令面板（Cmd/Ctrl + K）纯检索与排序引擎。
 *
 * 覆盖四域：
 * 1. 身份切换（`session_switch` / `app_newWindow`）；
 * 2. 当前身份已打开标签（严格过滤 `tab.sessionId === activeSessionId`，`tab_activate`）；
 * 3. 已启动插件工作台（`startedPackageIds`，`ui_setViewMode` -> `workspace`）；
 * 4. 设置分栏（`SETTINGS_SECTIONS`，`ui_setViewMode` -> `settings`）。
 */
import {
  DEFAULT_DATA_PANEL_ID,
  SETTINGS_SECTIONS,
  type InstalledPackageView,
  type SessionSummary,
  type SettingsSectionView,
  type TabSummary,
} from '@ginko/desktop-contracts'
import { identitySubtitle } from './labels'

export type CommandPaletteGroup = 'identity' | 'tab' | 'workbench' | 'settings'

export type CommandPaletteItem =
  | {
      id: string
      group: 'identity'
      sessionId: string
      title: string
      subtitle: string
      color: string
      health: SessionSummary['health']
      pinned: boolean
      isCurrent: boolean
    }
  | {
      id: string
      group: 'tab'
      tabId: string
      sessionId: string
      title: string
      subtitle: string
      faviconUrl?: string
      isActive: boolean
    }
  | {
      id: string
      group: 'workbench'
      packageId: string
      panel: string
      title: string
      subtitle: string
      isActive: boolean
    }
  | {
      id: string
      group: 'settings'
      section: SettingsSectionView
      title: string
      subtitle: string
      isActive: boolean
    }

const SETTINGS_CATALOG: Readonly<Record<SettingsSectionView, { label: string; subtitle: string; keywords: string }>> = {
  identities: {
    label: '身份与网络',
    subtitle: '设置 › 通用与身份',
    keywords: 'identity session proxy socks5 useragent ua webrtc 身份 会话 代理 网络 节点 站点数据 权限',
  },
  appearance: {
    label: '外观与搜索',
    subtitle: '设置 › 通用与身份',
    keywords: 'theme dark light scale zoom search home spellcheck 外观 主题 深色 浅色 缩放 搜索 主页 书签栏 拼写检查',
  },
  system: {
    label: '常规与系统',
    subtitle: '设置 › 通用与身份',
    keywords: 'general system tray default browser close 常规 系统 托盘 默认浏览器 关闭行为',
  },
  pairing: {
    label: 'Agent 配对与授权',
    subtitle: '设置 › AI 与扩展',
    keywords: 'mcp agent claude codex cursor pairing grant token 配对 授权 接入 技能',
  },
  packages: {
    label: '平台包',
    subtitle: '设置 › AI 与扩展',
    keywords: 'plugin package store workbench 插件 平台包 商店 扩展 工作台',
  },
  bookmarks: {
    label: '书签管理器',
    subtitle: '设置 › 个人数据',
    keywords: 'bookmarks favorite 书签 收藏 文件夹 导入 导出',
  },
  passwords: {
    label: '密码',
    subtitle: '设置 › 个人数据',
    keywords: 'passwords credentials autofill 密码 凭据 自动填充 账号',
  },
  history: {
    label: '浏览历史',
    subtitle: '设置 › 个人数据',
    keywords: 'history 历史 记录 访问',
  },
  downloads: {
    label: '下载内容',
    subtitle: '设置 › 个人数据',
    keywords: 'downloads files 下载 文件',
  },
  migration: {
    label: '从 Chrome 迁移',
    subtitle: '设置 › 个人数据',
    keywords: 'chrome import migrate 迁移 导入 浏览器',
  },
  records: {
    label: '动作记录',
    subtitle: '设置 › 审计与关于',
    keywords: 'audit timeline log 动作 审计 时间线 安全记录',
  },
  diagnostics: {
    label: '诊断与日志',
    subtitle: '设置 › 审计与关于',
    keywords: 'diagnostics logs trace export update check 诊断 日志 排障 导出 检查更新 版本更新',
  },
  about: {
    label: '关于',
    subtitle: '设置 › 审计与关于',
    keywords: 'about version electron chromium license 关于 版本 许可证',
  },
}

export function commandPaletteGroupLabel(group: CommandPaletteGroup): string {
  switch (group) {
    case 'identity':
      return '切换身份'
    case 'tab':
      return '当前身份标签页'
    case 'workbench':
      return '已启动插件工作台'
    case 'settings':
      return '设置分栏'
  }
}

export type BuildCommandPaletteInput = {
  query: string
  activeSessionId: string | null
  activeRightView?: 'session' | 'package' | 'settings'
  activePackageId?: string | null
  activeSettingsSection?: SettingsSectionView
  sessions: readonly SessionSummary[]
  tabs: readonly TabSummary[]
  startedPackageIds: readonly string[]
  installedPackages?: readonly InstalledPackageView[]
}

function scoreCandidate(tokens: readonly string[], title: string, subtitle: string, extraKeywords: string): number {
  if (tokens.length === 0) return 1
  const lowerTitle = title.toLowerCase()
  const lowerSubtitle = subtitle.toLowerCase()
  const lowerExtra = extraKeywords.toLowerCase()
  let total = 0
  for (const token of tokens) {
    if (lowerTitle === token) total += 120
    else if (lowerTitle.startsWith(token)) total += 95
    else if (lowerTitle.includes(token)) total += 75
    else if (lowerSubtitle.includes(token)) total += 55
    else if (lowerExtra.includes(token)) total += 40
    else return 0
  }
  return total
}

export function buildCommandPaletteItems(input: BuildCommandPaletteInput): CommandPaletteItem[] {
  const rawQuery = input.query.trim().toLowerCase()
  const tokens = rawQuery === '' ? [] : rawQuery.split(/\s+/).filter((part) => part !== '')
  const scored: Array<{ item: CommandPaletteItem; score: number; order: number }> = []
  let order = 0

  // 1. 身份列表（session.switch）
  for (const session of input.sessions) {
    const rawSub = identitySubtitle(session.accountHint, session.platform, input.installedPackages)
    const subtitle = rawSub === '未标注' ? '' : rawSub
    const score = scoreCandidate(tokens, session.name, subtitle, `${session.platform} 身份 会话 切换`)
    if (score > 0) {
      scored.push({
        item: {
          id: `identity:${session.id}`,
          group: 'identity',
          sessionId: session.id,
          title: session.name,
          subtitle,
          color: session.color,
          health: session.health,
          pinned: session.pinned,
          isCurrent: session.id === input.activeSessionId,
        },
        score: tokens.length === 0 ? 100 : score + 8,
        order: order++,
      })
    }
  }

  // 2. 当前活跃身份的已打开标签（严格过滤 tab.sessionId === activeSessionId，零跨身份泄漏）
  if (input.activeSessionId !== null && input.activeSessionId !== '') {
    for (const tab of input.tabs) {
      if (tab.sessionId !== input.activeSessionId) continue
      const title = tab.title.trim() === '' ? '新标签页' : tab.title
      const subtitle = tab.url === 'about:blank' ? '' : tab.url
      const score = scoreCandidate(tokens, title, subtitle, 'tab 标签 网页')
      if (score > 0) {
        scored.push({
          item: {
            id: `tab:${tab.tabId}`,
            group: 'tab',
            tabId: tab.tabId,
            sessionId: tab.sessionId,
            title,
            subtitle,
            ...(tab.faviconUrl !== undefined ? { faviconUrl: tab.faviconUrl } : {}),
            isActive: tab.active && input.activeRightView === 'session',
          },
          score: tokens.length === 0 ? 90 : score + 6,
          order: order++,
        })
      }
    }
  }

  // 3. 已启动插件工作台（ui.setViewMode -> workspace）
  const installedById = new Map((input.installedPackages ?? []).map((pkg) => [pkg.id, pkg]))
  for (const packageId of input.startedPackageIds) {
    const meta = installedById.get(packageId)
    const title = meta?.name?.trim() ? `${meta.name} 工作台` : `${packageId} 工作台`
    const subtitle = meta?.description?.trim() || `插件工作台 · ${packageId}`
    const score = scoreCandidate(tokens, title, subtitle, `${packageId} plugin workspace 插件 工作台 看板`)
    if (score > 0) {
      scored.push({
        item: {
          id: `workbench:${packageId}`,
          group: 'workbench',
          packageId,
          panel: DEFAULT_DATA_PANEL_ID,
          title,
          subtitle,
          isActive: input.activeRightView === 'package' && input.activePackageId === packageId,
        },
        score: tokens.length === 0 ? 80 : score + 4,
        order: order++,
      })
    }
  }

  // 4. 设置分栏（ui.setViewMode -> settings）
  for (const section of SETTINGS_SECTIONS) {
    const entry = SETTINGS_CATALOG[section]
    const score = scoreCandidate(tokens, entry.label, entry.subtitle, `${section} ${entry.keywords}`)
    if (score > 0) {
      scored.push({
        item: {
          id: `settings:${section}`,
          group: 'settings',
          section,
          title: entry.label,
          subtitle: entry.subtitle,
          isActive: input.activeRightView === 'settings' && input.activeSettingsSection === section,
        },
        score: tokens.length === 0 ? 70 : score,
        order: order++,
      })
    }
  }

  if (tokens.length > 0) {
    scored.sort((a, b) => b.score - a.score || a.order - b.order)
  }
  return scored.map((entry) => entry.item)
}

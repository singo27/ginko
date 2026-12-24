/**
 * 侧栏底栏外形、收齐首字提取与去品牌顶栏（`decisions/0055`、`0056`）：
 * 源码级锁定，避免底栏再长回「数据」或顶栏长回 Ginko 品牌字 / ◧。
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  canMoveSessionInGroup,
  computeSessionDropPlan,
  computeSessionReorderIndex,
  sessionShortGlyph,
} from '../../src/shell/identity'

const shellDir = join(dirname(fileURLToPath(import.meta.url)), '../../src/shell')

function readShell(relativePath: string): string {
  return readFileSync(join(shellDir, relativePath), 'utf8')
}

function readShellCss(): string {
  return readShell('styles.css').replace(/@import\s+['"](\.\/styles\/[^'"]+)['"]\s*;/g, (_match, rel: string) =>
    readShell(rel),
  )
}

describe('侧栏底栏与去品牌顶栏（0055 / 0056）', () => {
  it('Sidebar 展开 208px / 收齐 52px，底栏为胶囊设置钮 + 正圆折叠钮，无 data-button', () => {
    const source = readShell('components/layout/Sidebar.vue')
    expect(source).not.toContain('data-button')
    expect(source).not.toContain('openData')
    expect(source).toContain('data-testid="settings-button"')
    expect(source).toContain('data-testid="sidebar-collapse"')
    expect(source).toContain('w-[208px]')
    expect(source).toContain('w-[52px]')
    expect(source).toContain('shell-settings-pill')
    expect(source).toContain('rounded-full')
  })

  it('TopBar 48px 去品牌、无折叠开关，全平台对齐右卡起点并在 Win/Linux 渲染四杏标', () => {
    const source = readShell('components/layout/TopBar.vue')
    expect(source).not.toContain('sidebar-collapse')
    expect(source).not.toContain('toggleSidebarCollapsed')
    expect(source).not.toContain('> Ginko <')
    expect(source).not.toContain('>Ginko<')
    expect(source).toContain('h-12')
    expect(source).toContain('data-testid="topbar-leading"')
    expect(source).toContain('data-testid="topbar-brand-mark"')
    expect(source).toContain('w-[228px]')
    expect(source).toContain('w-[86px]')
    expect(source).toContain('w-[72px]')
    expect(source).not.toContain('pl-2.5')
  })

  it('App 不再有独立 data 第 4 态；PackageWorkspace 瘦身为占满整张 main-card 的纯插件视口测量占位容器', () => {
    const app = readShell('App.vue')
    expect(app).not.toContain('DataWorkspace')
    expect(app).not.toContain("rightView === 'data'")
    const workspace = readShell('components/package/PackageWorkspace.vue')
    expect(workspace).toContain('data-testid="package-standalone-page"')
    expect(workspace).toContain('shell-page-viewport')
    expect(workspace).toContain('shell-viewport-bridge-img')
    expect(workspace).toContain('layout_reportViewport')
    expect(workspace).not.toContain('<DataWorkspace')
    expect(workspace).not.toContain('<header')
  })

  it('sessionShortGlyph 提取分隔符后店铺名首字，避免同平台多店重字', () => {
    expect(sessionShortGlyph('示例甲 · 主店')).toBe('主')
    expect(sessionShortGlyph('示例甲 · 二号店')).toBe('二')
    expect(sessionShortGlyph('示例乙-旗舰店')).toBe('旗')
    expect(sessionShortGlyph('示例丙/内容号')).toBe('内')
    expect(sessionShortGlyph('默认身份')).toBe('默')
    expect(sessionShortGlyph('   ')).toBe('?')
  })

  it('Sidebar 收敛为无框原位图钉 + 更多菜单，含分组细线、收齐固定角标与拖拽', () => {
    const source = readShell('components/layout/Sidebar.vue')
    expect(source).toContain('data-testid="session-pin-toggle"')
    expect(source).toContain('data-testid="session-more-menu"')
    expect(source).toContain('data-testid="session-pin-divider"')
    expect(source).toContain('data-testid="session-chip-pin"')
    expect(source).toContain('draggable="true"')
    expect(source).toContain('openSessionMenu(session.id)')
    expect(source).not.toContain('shell-session-hover-actions')
    expect(source).not.toContain('⧉')
  })

  it('computeSessionDropPlan / computeSessionReorderIndex / canMoveSessionInGroup 正确计算同组与跨组拖拽', () => {
    const list = [
      { id: 'p1', pinned: true },
      { id: 'p2', pinned: true },
      { id: 'u1', pinned: false },
      { id: 'u2', pinned: false },
      { id: 'u3', pinned: false },
    ]
    // 同组向下拖拽：u1 放到 u3 后面 -> 新索引 4
    expect(computeSessionDropPlan(list, 'u1', 'u3', 'after')).toEqual({ togglePin: false, toIndex: 4 })
    expect(computeSessionReorderIndex(list, 'u1', 'u3', 'after')).toBe(4)
    // 同组向上拖拽：u3 放到 u1 前面 -> 新索引 2
    expect(computeSessionDropPlan(list, 'u3', 'u1', 'before')).toEqual({ togglePin: false, toIndex: 2 })
    expect(computeSessionReorderIndex(list, 'u3', 'u1', 'before')).toBe(2)
    // 原地不动：u1 放到 u2 前面 -> 返回 null
    expect(computeSessionDropPlan(list, 'u1', 'u2', 'before')).toBeNull()
    expect(computeSessionReorderIndex(list, 'u1', 'u2', 'before')).toBeNull()

    // 跨组（未固定 → 固定）：自动固定并落到目标插槽
    expect(computeSessionDropPlan(list, 'u1', 'p1', 'before')).toEqual({ togglePin: true, toIndex: 0 })
    expect(computeSessionDropPlan(list, 'u2', 'p1', 'after')).toEqual({ togglePin: true, toIndex: 1 })
    // 落到固定组末尾时 togglePin 已恰好落位，无需再 reorder
    expect(computeSessionDropPlan(list, 'u2', 'p2', 'after')).toEqual({ togglePin: true, toIndex: null })

    // 跨组（固定 → 未固定）：自动取消固定并落到目标插槽
    // 落到普通组首位时 togglePin 已恰好落位，无需再 reorder
    expect(computeSessionDropPlan(list, 'p1', 'u1', 'before')).toEqual({ togglePin: true, toIndex: null })
    expect(computeSessionDropPlan(list, 'p1', 'u1', 'after')).toEqual({ togglePin: true, toIndex: 2 })
    expect(computeSessionDropPlan(list, 'p2', 'u3', 'after')).toEqual({ togglePin: true, toIndex: 4 })

    // 边界：1 固定 + 1 未固定
    const pair = [
      { id: 'p1', pinned: true },
      { id: 'u1', pinned: false },
    ]
    expect(computeSessionDropPlan(pair, 'p1', 'u1', 'before')).toEqual({ togglePin: true, toIndex: null })
    expect(computeSessionDropPlan(pair, 'p1', 'u1', 'after')).toEqual({ togglePin: true, toIndex: 1 })
    expect(computeSessionDropPlan(pair, 'u1', 'p1', 'before')).toEqual({ togglePin: true, toIndex: 0 })
    expect(computeSessionDropPlan(pair, 'u1', 'p1', 'after')).toEqual({ togglePin: true, toIndex: null })

    // computeSessionReorderIndex 保持严格同组语义
    expect(computeSessionReorderIndex(list, 'u1', 'p2', 'after')).toBeNull()
    expect(computeSessionReorderIndex(list, 'p1', 'u1', 'before')).toBeNull()
    // 自身 / 缺失禁止
    expect(computeSessionDropPlan(list, 'u1', 'u1', 'after')).toBeNull()
    expect(computeSessionDropPlan(list, 'missing', 'u1', 'before')).toBeNull()

    // 上移 / 下移边界
    expect(canMoveSessionInGroup(list, 'p1', -1)).toBe(false)
    expect(canMoveSessionInGroup(list, 'p1', 1)).toBe(true)
    expect(canMoveSessionInGroup(list, 'p2', 1)).toBe(false)
    expect(canMoveSessionInGroup(list, 'u1', -1)).toBe(false)
    expect(canMoveSessionInGroup(list, 'u2', -1)).toBe(true)
    expect(canMoveSessionInGroup(list, 'u2', 1)).toBe(true)
    expect(canMoveSessionInGroup(list, 'u3', 1)).toBe(false)
  })

  it('侧栏采用固定轨原地交叉编排、连续变形底栏与 1:1 视口快照桥接，支持减弱动态效果', () => {
    const sidebar = readShell('components/layout/Sidebar.vue')
    const viewport = readShell('components/browser/PageViewport.vue')
    const styles = readShellCss()
    // 禁用 v-if="ui.sidebarCollapsed" 整块硬切 DOM，改固定轨双层原地交叉
    expect(sidebar).not.toContain('v-if="ui.sidebarCollapsed"')
    expect(sidebar).toContain('overflow-hidden')
    expect(sidebar).toContain('shell-sidebar-layer-collapsed')
    expect(sidebar).toContain('shell-sidebar-layer-expanded')
    expect(sidebar).toContain('shell-sidebar-footer-inner')
    expect(sidebar).toContain('shell-collapse-chevron')
    expect(sidebar).toContain('onSidebarTransitionEnd')

    expect(viewport).toContain('shell-viewport-bridge-img')
    expect(viewport).toContain('viewportSnapshotUrl')
    expect(viewport).toContain('sidebarBridging')

    expect(styles).toContain('--sidebar-duration: 220ms')
    expect(styles).toContain('prefers-reduced-motion: reduce')
    expect(styles).toContain('.shell-viewport-bridge-img')
  })
})

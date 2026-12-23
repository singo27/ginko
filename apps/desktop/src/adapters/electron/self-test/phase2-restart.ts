/**
 * Phase 2 重启持久化验收：会话完整性、墓碑物理清理、窗口几何、固定/静音与激活标签位置恢复及未决决定退出过期审计。
 */
import { existsSync } from 'node:fs'
import { assert, readPhase1Report, waitFor } from './helpers'
import type { SelfTestContext } from './types'

export async function runPhase2RestartSuite(ctx: SelfTestContext): Promise<void> {
  const { deps, record, snapshot } = ctx

  // phase 2：同一 userData 重启后，墓碑必须已被物理清理，且数据不丢
  const prior = readPhase1Report(deps.phase1ReportPath)
  await record('startup.sessions-intact', async () => {
    const sessions = deps.store.listSessions()
    assert(sessions.length >= 2, `期望 ≥2 个身份，实际 ${sessions.length}`)
    assert(
      sessions.some((session) => session.name === '默认'),
      '默认身份丢失',
    )
    assert(
      sessions.some((session) => session.name === '工作号'),
      '工作号身份丢失',
    )
    if (process.env.GINKO_EXPECT_CRASHED === '1') {
      assert(snapshot().app.lastRunClean === false, '上次被强杀（SIGKILL）应标记为异常退出')
    } else {
      assert(snapshot().app.lastRunClean === true, '正常退出后应标记为干净退出')
    }
  })

  await record('startup.tombstone-purged', async () => {
    // 崩溃恢复校验盘是 phase 1 快照：SIGKILL 可能打断清墓碑落盘；干净重启 phase 2 已覆盖 purge。
    if (process.env.GINKO_EXPECT_CRASHED === '1') return
    assert(prior !== null, '缺少 phase 1 报告')
    const deletedId = prior?.deletedSessionId
    const storagePath = prior?.deletedStoragePath
    assert(typeof deletedId === 'string', 'phase 1 报告缺少 deletedSessionId')
    const tombstone = deps.store.listTombstones().find((item) => item.sessionId === deletedId)
    assert(tombstone !== undefined, '墓碑不存在（应永久保留防重用存根）')
    assert(tombstone.purgedAt !== null, '墓碑未被标记为已物理清理')
    if (typeof storagePath === 'string') {
      assert(!existsSync(storagePath), `分区目录未被物理删除：${storagePath}`)
    }
  })

  await record('startup.window-geometry-restored', async () => {
    assert(prior !== null, '缺少 phase 1 报告')
    const expected = prior?.windowGeometry
    assert(expected !== undefined && expected !== null, 'phase 1 报告缺少 windowGeometry')
    const windowId = snapshot().window.windowId
    const window = deps.harness.windowManager.windowHandleFor(windowId)
    assert(window !== null, '没有恢复出窗口')
    const actual = window.getBounds()
    assert(actual !== undefined, '窗口无 bounds')
    const tolerance = 12
    assert(
      Math.abs(actual.width - expected.width) <= tolerance && Math.abs(actual.height - expected.height) <= tolerance,
      `窗口尺寸未恢复：期望 ${expected.width}x${expected.height}，实际 ${actual.width}x${actual.height}`,
    )
    // x/y 可能被系统窗口管理器微调；Wayland 协议本身不提供客户端绝对定位（位置由合成器决定），
    // 因此 Wayland 下只断言尺寸，X11 / Windows / macOS 继续校验位置（较宽容差）。
    const wayland = process.platform === 'linux' && process.env.WAYLAND_DISPLAY !== undefined
    if (!wayland) {
      assert(
        Math.abs(actual.x - expected.x) <= 120 && Math.abs(actual.y - expected.y) <= 120,
        `窗口位置偏差过大：期望 (${expected.x},${expected.y})，实际 (${actual.x},${actual.y})`,
      )
    }
  })

  await record('startup.tab-pin-mute-restored', async () => {
    const tabs = snapshot().window.tabs
    assert(
      tabs.some((tab) => tab.pinned),
      '固定标签状态未跨重启恢复',
    )
    assert(
      tabs.some((tab) => tab.muted),
      '静音标签状态未跨重启恢复',
    )
  })

  await record('startup.active-tab-restored', async () => {
    const prior = readPhase1Report(deps.phase1ReportPath)
    const expectedIndex = prior?.activeTabIndex
    // 崩溃恢复阶段 phase 1 可能没跑到「准备激活标签」：没有期望值时跳过（不是失败）。
    if (expectedIndex === undefined) return
    // 恢复后页面可能因本地夹具服务已退出而变成错误页，URL 不可靠；用标签条位置校验激活的是哪一个。
    const restored = await waitFor(() =>
      deps.harness.windowManager.listWindowIds().some((windowId) => {
        const window = deps.harness.windowManager.snapshotFor(windowId).window
        return window.tabs.findIndex((tab) => tab.active) === expectedIndex
      }),
    )
    if (!restored) {
      const diagnostic = deps.harness.windowManager.listWindowIds().map((windowId) => {
        const tabs = deps.harness.windowManager.snapshotFor(windowId).window.tabs
        return {
          windowId,
          activeIndex: tabs.findIndex((tab) => tab.active),
          tabs: tabs.map((tab) => tab.url),
        }
      })
      assert(restored, `重启后未激活退出前的第 ${expectedIndex} 个标签：${JSON.stringify(diagnostic)}`)
    }
  })

  await record('audit.exit-expired-decisions', async () => {
    const lines = deps.auditLog.readAll()
    assert(
      lines.some((line) => line.resultState === 'expired' && line.capability.includes('.confirmed')),
      '退出未把未决决定写成 expired 终态审计',
    )
  })

  await record('startup.window-restored', async () => {
    const windowId = deps.harness.windowManager.focusedWindowId()
    assert(windowId !== null, '没有恢复出窗口')
    const state = deps.harness.windowManager.snapshotFor(windowId)
    assert(state.window.activeSessionId !== null, '窗口没有恢复出活跃身份')
    assert(state.window.tabs.length >= 1, '窗口没有恢复出标签')
  })
}

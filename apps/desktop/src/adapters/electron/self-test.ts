/**
 * 应用内 E2E 自测驱动器编排入口（替代 Playwright Electron）。
 *
 * 背景（实测结论，2026-11-16，Electron 45.3.3）：该构建**移除了**全局 CDP 调试入口
 * （`--remote-debugging-port` / `--remote-debugging-pipe` 均报 `bad option`），
 * 与 `docs/design/invariants.md` I12「生产包严禁全局调试端口」同源。
 * 因此 Playwright 的 Electron 自动化不可用；端到端验收改为本驱动器：
 * 在真实 Electron 主进程内启动应用，用能力注册表驱动业务、用 `executeJavaScript`
 * 检查壳层 DOM、用 `BaseWindow.contentView.children` 检查原生 Z-Order，最后写 JSON 报告。
 *
 * 用法：仓库根 `pnpm m1:check`（内部以 `GINKO_SELF_TEST=1` 起两个阶段进程）。
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { runBootAndPackagesUiSuite } from './self-test/boot-and-packages-ui'
import { runBrowserSessionsTabsSuite } from './self-test/browser-sessions-tabs'
import { runControlAuditStressSuite } from './self-test/control-audit-stress'
import { runDevtoolsDebugAndMcpSuite } from './self-test/devtools-debug-and-mcp'
import { runDownloadsBookmarksIdentitySuite } from './self-test/downloads-bookmarks-identity'
import { startFixtureServer } from './self-test/fixture-server'
import { createSelfTestContext, waitFor } from './self-test/helpers'
import { runLendingReclaimOsrSuite } from './self-test/lending-reclaim-osr'
import { runPackagesCompanionAndTailSuite } from './self-test/packages-companion-and-tail'
import { runPageReadActOopifWaitSuite } from './self-test/page-read-act-oopif-wait'
import { runPhase2RestartSuite } from './self-test/phase2-restart'
import { runSurfacesAndRuntimeSuite } from './self-test/surfaces-and-runtime'
import type { Phase1SelfTestContext, SelfTestCase, SelfTestDeps, SelfTestReport } from './self-test/types'

export type { SelfTestCase, SelfTestDeps, SelfTestReport }

export async function runSelfTest(phase: 1 | 2, deps: SelfTestDeps): Promise<SelfTestReport> {
  const ctx = createSelfTestContext(deps)
  mkdirSync(deps.outputDir, { recursive: true })

  if (phase === 1) {
    const fixture = await startFixtureServer()
    const phase1Ctx: Phase1SelfTestContext = { ...ctx, fixture: { url: fixture.url } }
    try {
      await runBootAndPackagesUiSuite(phase1Ctx)
      await runBrowserSessionsTabsSuite(phase1Ctx)
      await runDownloadsBookmarksIdentitySuite(phase1Ctx)
      await runLendingReclaimOsrSuite(phase1Ctx)
      await runControlAuditStressSuite(phase1Ctx)
      await runSurfacesAndRuntimeSuite(phase1Ctx)
      await runDevtoolsDebugAndMcpSuite(phase1Ctx)
      await runPageReadActOopifWaitSuite(phase1Ctx)
      await runPackagesCompanionAndTailSuite(phase1Ctx)
    } finally {
      await fixture.close()
    }
  } else {
    await runPhase2RestartSuite(ctx)
  }

  // 部分 Wayland 桌面会在运行中把窗口自动最大化（窗口管理器行为，非应用逻辑）：
  // phase 1 退出前把窗口恢复到用例记录的几何并重新记录，确保 window_sessions
  // 持久化的是被测几何，而不是被窗口管理器改写的状态。
  if (phase === 1) {
    const windowId = deps.harness.windowManager.focusedWindowId()
    const window = windowId === null ? null : deps.harness.windowManager.windowHandleFor(windowId)
    if (window !== null) {
      if (window.isMaximized()) window.unmaximize()
      const target = ctx.state.latestGeometry
      if (target !== null) {
        window.setBounds(target)
        await waitFor(() => {
          const normal = window.getNormalBounds()
          return Math.abs(normal.width - target.width) <= 12 && Math.abs(normal.height - target.height) <= 12
        }, 3_000)
      }
      ctx.state.latestGeometry = window.getNormalBounds()
      deps.harness.windowManager.persistAllWindowStates()
    }
  }

  const {
    latestDeleted,
    latestScreenshotPath,
    latestGeometry,
    latestBench,
    latestStress,
    latestActiveTabUrl,
    latestActiveTabIndex,
  } = ctx.state

  return {
    phase,
    pass: ctx.cases.every((item) => item.ok),
    cases: ctx.cases,
    ...(latestDeleted !== null
      ? { deletedSessionId: latestDeleted.sessionId, deletedStoragePath: latestDeleted.storagePath }
      : {}),
    ...(latestScreenshotPath !== null ? { screenshotPath: latestScreenshotPath } : {}),
    ...(latestGeometry !== null ? { windowGeometry: latestGeometry } : {}),
    ...(latestActiveTabUrl !== null ? { activeTabUrl: latestActiveTabUrl } : {}),
    ...(latestActiveTabIndex !== null ? { activeTabIndex: latestActiveTabIndex } : {}),
    ...(latestStress !== null ? { stress: latestStress } : {}),
    ...(latestBench !== null ? { bench: latestBench } : {}),
  }
}

/** 写报告（同步写，保证 app.exit 前落盘）。 */
export function writeSelfTestReport(reportPath: string, report: SelfTestReport): void {
  mkdirSync(dirname(reportPath), { recursive: true })
  writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`)
}

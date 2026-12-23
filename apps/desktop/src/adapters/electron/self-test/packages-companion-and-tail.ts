/**
 * 可见标签容量上限 50、首屏 fail-open 兜底显窗、退出前激活标签准备、壳层截图与独立伴生插件运行时全链路自测。
 */
import { app } from 'electron'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { BOOT_REVEAL_DEADLINE_DEV_MS } from '@ginko/browser-core'
import { runPluginSelfTestCases } from '../self-test-plugin'
import { assert, HEADLESS, shellWebContents, sleep, waitFor } from './helpers'
import type { Phase1SelfTestContext } from './types'

export async function runPackagesCompanionAndTailSuite(ctx: Phase1SelfTestContext): Promise<void> {
  const { deps, state, fixture, record, invoke, invokeOk, exec, snapshot, connectMcpClient } = ctx

  // 47. 单身份可见标签容量硬上限 50、横向滚动与满标签拖拽保底区
  await record('tabs.capacity-scroll-and-drag-handle', async () => {
    const sessionId = snapshot().window.activeSessionId
    assert(typeof sessionId === 'string', '没有活跃身份')
    // 先清理此前用例遗留的客户端可见标签，按「人标签 + 客户端可见标签」统一计数填满上限
    await deps.harness.closeAllClientTabs()
    const limit = snapshot().window.maxVisibleTabsPerSession
    assert(limit === 50, `默认 MAX_VISIBLE_TABS_PER_SESSION 应为 50，实际 ${limit}`)
    const visibleTotal = () =>
      snapshot().window.tabs.length + snapshot().window.agentTabs.filter((t) => t.render === 'visible').length
    const openedTempIds: string[] = []
    try {
      while (visibleTotal() < limit) {
        const created = await invokeOk<{ tabId: string }>('tab_open', {
          url: 'about:blank',
          activate: false,
        })
        openedTempIds.push(created.tabId)
      }
      const overflow = await invoke('tab_open', { url: 'about:blank', activate: false })
      assert(
        !overflow.ok && overflow.error.code === 'CAPACITY',
        `超出 50 上限应返回 CAPACITY：${JSON.stringify(overflow)}`,
      )
      const stripMetrics = await waitFor(async () => {
        const data = (await exec(`(() => {
          const scroll = document.querySelector('[data-testid="tabstrip-scroll"]');
          const newBtn = document.querySelector('[data-testid="new-tab-button"]');
          const dragSpacer = document.querySelector('[data-testid="tabstrip-drag-spacer"]');
          return {
            disabled: Boolean(newBtn && newBtn.disabled),
            scrollable: Boolean(scroll && scroll.scrollWidth > scroll.clientWidth),
            dragWidth: dragSpacer ? Math.round(dragSpacer.getBoundingClientRect().width) : 0,
          };
        })()`)) as { disabled: boolean; scrollable: boolean; dragWidth: number }
        return data.disabled && data.scrollable && data.dragWidth >= 44
      })
      assert(stripMetrics, '满 50 标签时未同时满足「+ 置灰禁用 + 标签条横向可滚 + ≥44px 窗口拖拽保底区」')
    } finally {
      for (const tempId of openedTempIds) {
        await invoke('tab_close', { tabId: tempId })
      }
    }
    // 确保退出前当前身份仍保留至少一个固定 + 静音标签供 phase 2 跨重启断言
    const finalActive = snapshot().window.tabs.find((tab) => tab.active) ?? snapshot().window.tabs[0]
    if (finalActive !== undefined) {
      if (!finalActive.pinned) await invokeOk('tab_togglePin', { tabId: finalActive.tabId })
      if (!finalActive.muted) await invokeOk('tab_toggleMute', { tabId: finalActive.tabId })
    }
  })

  // 48. 首屏 fail-open：用「壳层不加载壳应用」的探针窗口注入 chrome 不握手负例
  await record('boot.fail-open', async () => {
    const shownSessions = new Set(
      deps.harness.windowManager
        .listWindowIds()
        .map((id) => deps.harness.windowManager.snapshotFor(id).window.activeSessionId),
    )
    const target = deps.store.listSessions().find((session) => !shownSessions.has(session.id))
    assert(target !== undefined, '找不到可用于 fail-open 探针的无窗口身份')
    const probeId = await deps.harness.windowManager.createWindow(target.id, {
      entry: { type: 'url', url: 'data:text/html;charset=utf-8,%3Ctitle%3Eprobe%3C/title%3E' },
    })
    try {
      const startedAt = Date.now()
      const visible = await waitFor(
        () => deps.harness.windowManager.windowHandleFor(probeId)?.isVisible() === true,
        8_000,
      )
      assert(visible, 'fail-open 未在兜底时限内强制显窗')
      assert(Date.now() - startedAt >= BOOT_REVEAL_DEADLINE_DEV_MS - 500, '探针窗口过早显窗，未走 ready 门控')
      const notices = deps.harness.windowManager.noticeProjectionFor(probeId)?.notices ?? []
      assert(
        notices.some((notice) => notice.severity === 'warning'),
        'fail-open 未 raise 警告 notice',
      )
      const trace = deps.harness.windowManager.lifecycleTraceFor(probeId)
      assert(trace.includes('visible'), `fail-open 后生命周期缺少 visible：${trace.join('→')}`)
      assert(!trace.includes('ready'), `未握手的探针窗口不应进入 ready：${trace.join('→')}`)
    } finally {
      await deps.harness.closeWindow(probeId)
    }
    assert(
      await waitFor(() => deps.harness.windowManager.listWindowIds().length === 1, 5_000),
      '探针窗口关闭后未回到单窗口',
    )
  })

  // 49. 壳层截图（人工检查身份色锚点与布局）
  // 退出前把激活标签固定在第二页：phase 2 校验重启恢复的是它，而不是标签栈最后一个
  await record('startup.prepare-active-tab', async () => {
    const sessionId = snapshot().window.activeSessionId
    assert(typeof sessionId === 'string', '没有活跃身份')
    await invokeOk('nav_go', { input: `${fixture.url}/second` })
    const persisted = await waitFor(() => deps.store.getSessionLastActiveTabUrl(sessionId) === `${fixture.url}/second`)
    assert(persisted, '退出前激活标签 URL 未写入会话记录')
    // 再开一个后台标签，确保「激活标签」不是标签栈最后一个：恢复逻辑若退化为取末尾会被抓出来。
    await invokeOk('tab_open', { url: `${fixture.url}/third`, activate: false })
    await waitFor(() => snapshot().window.tabs.length >= 2)
    const index = snapshot().window.tabs.findIndex((tab) => tab.active)
    assert(index >= 0 && index < snapshot().window.tabs.length - 1, '准备用例未把激活标签放在非末尾位置')
    state.latestActiveTabUrl = `${fixture.url}/second`
    state.latestActiveTabIndex = index
  })

  await record('ui.shell-screenshot', async () => {
    // 无头 / 锁屏环境没有可捕获的 display surface：截图是人工视觉检查，跳过不算失败。
    if (HEADLESS) return
    // 等一次快照推送 + 重绘后再截图（避免截到删除身份前的旧帧）
    await sleep(250)
    const windowId = deps.harness.windowManager.focusedWindowId()
    assert(windowId !== null, '没有活动窗口')
    const webContents = shellWebContents(windowId, deps.harness.windowManager)
    assert(webContents !== null, '找不到壳层 webContents')
    const image = await webContents.capturePage()
    const path = join(deps.outputDir, 'shell.png')
    writeFileSync(path, image.toPNG())
    state.latestScreenshotPath = path
  })

  // M2 数据面真机用例（0013 §4.4/§4.7）：放在浏览器用例全部收口之后；
  // 熔断用例会让数据面停摆，不能影响标签 / 几何 / 崩溃恢复断言。
  // 数据用例会开 / 关标签并切视图，跑完必须把「退出时激活标签」还原，否则 phase 2 的
  // `startup.active-tab-restored` 会被自测自身改坏（不是产品回归）。
  // snapshot() 不得在 record() 外抛：Linux + --bench 关窗竞态曾把整场打成「未产出报告」。
  if (deps.harness.windowManager.listWindowIds().length === 0) {
    try {
      await deps.harness.windowManager.createWindow()
      await waitFor(() => deps.harness.windowManager.listWindowIds().length > 0)
    } catch {
      // 补窗失败则下面 activeTab 为空，数据面用例在 record() 内各自失败。
    }
  }
  let activeSessionBeforeData: string | null = null
  let activeTabBeforeData: string | null = null
  try {
    const snapBeforeData = snapshot()
    activeSessionBeforeData = snapBeforeData.window.activeSessionId
    activeTabBeforeData = snapBeforeData.window.activeTabId
  } catch {
    activeSessionBeforeData = null
    activeTabBeforeData = null
  }
  await runPluginSelfTestCases({
    record,
    invoke,
    invokeOk,
    waitFor,
    snapshot,
    auditLog: deps.auditLog,
    control: deps.control,
    connectMcpClient,
    reclaimTab: async (tabId) => {
      const wid = deps.harness.windowManager.focusedWindowId()
      assert(wid !== null, '没有活动窗口')
      await deps.harness.reclaimTab(wid, tabId)
    },
    deleteSession: async (sessionId) => {
      await invoke('session_delete', { sessionId }).catch(() => undefined)
    },
    fixtureUrl: fixture.url,
    userDataDir: app.getPath('userData'),
    appPath: app.getAppPath(),
  })
  if (typeof activeSessionBeforeData === 'string' && activeSessionBeforeData !== '') {
    try {
      if (deps.harness.windowManager.listWindowIds().length === 0) {
        await deps.harness.windowManager.createWindow()
        await waitFor(() => deps.harness.windowManager.listWindowIds().length > 0)
      }
      if (snapshot().window.activeSessionId !== activeSessionBeforeData) {
        await invokeOk('session_switch', { sessionId: activeSessionBeforeData })
      }
    } catch {
      // 还原会话失败交由后续断言报告
    }
  }
  if (typeof activeTabBeforeData === 'string' && activeTabBeforeData !== '') {
    try {
      if (deps.harness.windowManager.listWindowIds().length === 0) {
        await deps.harness.windowManager.createWindow()
        await waitFor(() => deps.harness.windowManager.listWindowIds().length > 0)
      }
      await invokeOk('tab_activate', { tabId: activeTabBeforeData })
      const sessionId = snapshot().window.activeSessionId
      const expectedUrl = state.latestActiveTabUrl
      if (typeof sessionId === 'string' && typeof expectedUrl === 'string') {
        await waitFor(() => deps.store.getSessionLastActiveTabUrl(sessionId) === expectedUrl)
      }
    } catch {
      // 还原失败不掩盖数据面结论；phase 2 会单独报激活标签。
    }
  }
}

/**
 * 地址栏导航、主页/搜索引擎/缩放、页面探针快照、会话创建与代理/UA、多窗口几何与标签交互自测。
 */
import { screen } from 'electron'
import { FIXTURE_HOME_TITLE, FIXTURE_SECOND_TITLE } from './fixture-server'
import { assert, HEADLESS, sleep, waitFor } from './helpers'
import type { Phase1SelfTestContext } from './types'

export async function runBrowserSessionsTabsSuite(ctx: Phase1SelfTestContext): Promise<void> {
  const { deps, state, fixture, record, invoke, invokeOk, exec, snapshot, pageWebContents } = ctx

  // 4. 地址栏导航（http 分流 + 标签标题）
  await record('nav.http-navigation', async () => {
    await invokeOk('nav_go', { input: `${fixture.url}/` })
    const loaded = await waitFor(() => {
      const state = snapshot()
      return state.window.tabs.some((tab) => tab.title.includes(FIXTURE_HOME_TITLE) && tab.url.startsWith(fixture.url))
    })
    assert(loaded, '标签标题 / URL 未在超时内更新为夹具首页')
    let addressValue: unknown = ''
    const addressSynced = await waitFor(async () => {
      addressValue = await exec(`document.querySelector('[data-testid="address-input"]')?.value ?? ''`)
      return typeof addressValue === 'string' && addressValue.startsWith(fixture.url)
    }, 5_000)
    assert(addressSynced, `地址栏未回填最终 URL：${String(addressValue)}`)
  })

  // 4.1 主页（偏好解析 + 主页按钮能力；清空后回内置起始页）
  await record('nav_home', async () => {
    await invokeOk('settings_update', { patch: { homeUrl: `${fixture.url}/second` } })
    const home = await invokeOk<{ url: string }>('nav_home', {})
    assert(home.url === `${fixture.url}/second`, `主页目标不符：${home.url}`)
    const loaded = await waitFor(() => snapshot().window.tabs.some((tab) => tab.title.includes(FIXTURE_SECOND_TITLE)))
    assert(loaded, '主页按钮未导航到已设置的主页地址')
    await invokeOk('settings_update', { patch: { homeUrl: '' } })
    await invokeOk('nav_home', {})
    const startPage = await waitFor(() => {
      const tab = snapshot().window.tabs.find((item) => item.active)
      return tab !== undefined && tab.url === '' && tab.title.includes('新标签页')
    })
    assert(startPage, '清空主页地址后未回到内置起始页')
    const invalid = await invoke('settings_update', { patch: { homeUrl: 'javascript:alert(1)' } })
    assert(!invalid.ok, '非法主页地址应被拒绝')
    const payload = (invalid as { ok: false; error: { code: string } }).error
    assert(payload.code === 'INVALID_INPUT', `主页校验期望 INVALID_INPUT，实际 ${payload.code}`)
    await invokeOk('nav_go', { input: `${fixture.url}/` })
    await waitFor(() => snapshot().window.tabs.some((tab) => tab.title.includes(FIXTURE_HOME_TITLE)))
  })

  // 5. 危险协议拦截（能力层错误码）
  await record('nav.blocked-protocol', async () => {
    const result = await invoke('nav_go', { input: 'javascript:alert(1)' })
    assert(!result.ok, 'javascript: 协议应被拦截')
    const payload = (result as { ok: false; error: { code: string } }).error
    assert(payload.code === 'INVALID_INPUT', `期望 INVALID_INPUT，实际 ${payload.code}`)
  })

  // 6. 页面快照（隔离世界探针）：结构、脱敏、docGen 与页面世界零泄漏
  await record('probe.snapshot', async () => {
    const tabId = snapshot().window.activeTabId
    assert(typeof tabId === 'string', '没有激活标签')
    const data = await invokeOk<{
      untrusted: boolean
      origin: string
      docGen: string
      title: string
      nodes: Array<{
        tag: string
        role: string
        name: string
        value?: string
        sensitivity: string
      }>
      truncated: boolean
    }>('page_snapshot', { tabId })
    assert(data.untrusted === true, '快照缺少不可信信封')
    assert(data.title.includes(FIXTURE_HOME_TITLE), `快照标题不符：${data.title}`)
    assert(data.nodes.length >= 3, `快照节点过少：${data.nodes.length}`)
    const password = data.nodes.find((node) => node.tag === 'input' && node.sensitivity === 'password')
    assert(password !== undefined, '快照未标记密码输入框')
    assert(password.value === '[REDACTED]', `密码值未脱敏：${String(password.value)}`)
    assert(!JSON.stringify(data).includes('hunter2'), '快照泄漏密码明文（金丝雀值出现在快照中）')
    const button = data.nodes.find((node) => node.role === 'button' || node.tag === 'button')
    assert(button !== undefined, '快照未包含按钮节点')
    // 页面 main world 零探针痕迹（I22 / S5）
    const page = pageWebContents()
    assert(page !== null, '找不到页面 webContents')
    const leaked = (await page.executeJavaScript(
      'Object.keys(window).filter((key) => /ginko|probe|electron/i.test(key)).length',
    )) as number
    assert(leaked === 0, `页面世界出现探针全局（${leaked} 个）`)
    const firstDocGen = data.docGen
    await invokeOk('nav_go', { input: `${fixture.url}/second` })
    await waitFor(() => snapshot().window.tabs.some((tab) => tab.title.includes(FIXTURE_SECOND_TITLE)))
    const secondTabId = snapshot().window.activeTabId
    assert(typeof secondTabId === 'string', '导航后没有激活标签')
    const second = await invokeOk<{ docGen: string }>('page_snapshot', {
      tabId: secondTabId,
    })
    assert(second.docGen !== firstDocGen, 'docGen 未随文档导航变化')
    await invokeOk('nav_go', { input: `${fixture.url}/` })
    await waitFor(() => snapshot().window.tabs.some((tab) => tab.title.includes(FIXTURE_HOME_TITLE)))
  })

  // 7. 页内查找
  await record('find.matches', async () => {
    await invokeOk('find_update', { query: '列表项 1' })
    const matched = await waitFor(() => snapshot().window.find.matches > 0)
    assert(matched, `页内查找未在超时内产出匹配（matches=${snapshot().window.find.matches}）`)
    await invokeOk('find_stop', {})
  })

  // 8. 新建身份（能力注册表 -> 领域 -> 分区 -> 快照）
  await record('session.create-and-switch', async () => {
    const created = await invokeOk<{ sessionId: string }>('session_create', { name: '工作号' })
    assert(typeof created.sessionId === 'string', '未返回 sessionId')
    const switched = await waitFor(
      () => snapshot().sessions.length === 2 && snapshot().sessions.some((session) => session.name === '工作号'),
    )
    assert(switched, '新身份未出现在快照中')
    const domOk = await waitFor(async () => Boolean(await exec(`document.body.innerText.includes('工作号')`)))
    assert(domOk, '壳层顶栏未切换到新身份')
  })

  // 9. 新标签打开 / 关闭
  await record('tabs.open-and-close', async () => {
    const opened = await invokeOk<{ tabId: string }>('tab_open', { url: `${fixture.url}/second` })
    const loaded = await waitFor(() => snapshot().window.tabs.some((tab) => tab.title.includes(FIXTURE_SECOND_TITLE)))
    assert(loaded, '第二个标签未加载出夹具第二页')
    assert(snapshot().window.tabs.length === 2, '期望 2 个标签')
    await invokeOk('tab_close', { tabId: opened.tabId })
    const closed = await waitFor(() => snapshot().window.tabs.length === 1)
    assert(closed, '标签关闭后数量未回到 1')
  })

  // 10. 多窗口并排：另一身份新开窗口 -> 两个窗口同时存在 -> 关闭
  await record('window.multi-window', async () => {
    const myIdentity = snapshot().sessions.find((session) => session.name === '默认')
    assert(myIdentity !== undefined, '找不到「默认」')
    const created = await invokeOk<{ windowId: string }>('app_newWindow', {
      sessionId: myIdentity.id,
    })
    const opened = await waitFor(() => deps.harness.windowManager.listWindowIds().length === 2)
    assert(opened, `期望 2 个业务窗口，实际 ${deps.harness.windowManager.listWindowIds().length}`)
    const titles = deps.harness.windowManager
      .listWindowIds()
      .map((windowId) => deps.harness.windowManager.windowHandleFor(windowId)?.getTitle() ?? '')
    assert(
      titles.some((title) => title.includes('默认')),
      `第二个窗口标题未含身份名：${titles.join(' | ')}`,
    )
    await deps.harness.closeWindow(created.windowId)
    const closed = await waitFor(() => deps.harness.windowManager.listWindowIds().length === 1)
    assert(closed, '第二个窗口未关闭')
  })

  // 11. 关闭行为往返（自测环境不创建托盘，不得误用托盘路径）
  await record('settings.close-behavior', async () => {
    const initial = snapshot()
    assert(initial.app.trayAvailable === false, '自测环境不应创建托盘')
    assert(initial.app.preferences.closeBehavior === 'tray', '默认关闭行为应为托盘')
    await invokeOk('settings_update', { patch: { closeBehavior: 'quit' } })
    const quitSnap = snapshot()
    assert(quitSnap.app.preferences.closeBehavior === 'quit', '快照未切到 quit')
    const gotQuit = await invokeOk<{ closeBehavior: string }>('settings_get', {})
    assert(gotQuit.closeBehavior === 'quit', 'settings_get 未返回 quit')
    await invokeOk('settings_update', { patch: { closeBehavior: 'tray' } })
    const traySnap = snapshot()
    assert(traySnap.app.preferences.closeBehavior === 'tray', '快照未切回 tray')
    const gotTray = await invokeOk<{ closeBehavior: string }>('settings_get', {})
    assert(gotTray.closeBehavior === 'tray', 'settings_get 未返回 tray')
  })

  // 12. 书签栏开关（偏好经 settings_update 持久化，壳层按快照渲染）
  await record('ui.bookmark-bar', async () => {
    await invokeOk('settings_update', { patch: { bookmarkBarVisible: true } })
    const shown = await waitFor(async () =>
      Boolean(await exec(`Boolean(document.querySelector('[data-testid="bookmark-bar"]'))`)),
    )
    assert(shown, '书签栏未显示')
    await invokeOk('settings_update', { patch: { bookmarkBarVisible: false } })
    const hidden = await waitFor(async () =>
      Boolean(await exec(`!document.querySelector('[data-testid="bookmark-bar"]')`)),
    )
    assert(hidden, '书签栏未隐藏')
  })

  // 12. 窗口几何持久化（移动 / 缩放 -> window_sessions）
  // 几何必须完整落在当前屏幕工作区内：小屏（如 1280x800）下超出工作区的尺寸
  // 会被窗口管理器异步夹紧并挪位，phase 2 的恢复断言就会拿到与 phase 1 不同的值。
  await record('window.geometry-persisted', async () => {
    const windowId = deps.harness.windowManager.focusedWindowId()
    assert(windowId !== null, '没有焦点窗口')
    const window = deps.harness.windowManager.windowHandleFor(windowId)
    assert(window !== null, '窗口不存在')
    // 无边框窗口不渲染窗口内菜单栏（快捷键仍由 ApplicationMenu 提供）
    if (process.platform !== 'darwin') {
      assert(window.isMenuBarVisible() === false, '无边框窗口不应显示窗口内菜单栏')
    }
    // 保守尺寸：部分 Wayland 桌面会把「接近工作区大小」的新建窗口自动最大化，
    // 导致 phase 2 按保存值创建时拿不到原尺寸；这里留足工作区边距（非产品行为）。
    if (window.isMaximized()) window.unmaximize()
    if (window.isFullScreen()) window.setFullScreen(false)
    const workArea = screen.getPrimaryDisplay().workArea
    const width = Math.min(1000, workArea.width - 120)
    const height = Math.min(660, workArea.height - 120)
    const x = workArea.x + Math.min(120, Math.max(0, workArea.width - width - 20))
    const y = workArea.y + Math.min(80, Math.max(0, workArea.height - height - 20))
    window.setBounds({ x, y, width, height })
    // 静默窗口常不发 resize/move；落盘写的是 getNormalBounds，不能拿 getBounds 去对。
    const matched = await waitFor(() => {
      deps.harness.windowManager.persistAllWindowStates()
      const geometry = window.getNormalBounds()
      state.latestGeometry = window.getBounds()
      return deps.store.listWindowSessions().some((item) => {
        if (item.windowId !== windowId) return false
        try {
          const value = JSON.parse(item.geometryJson) as { width?: number; height?: number }
          return value.width === geometry.width && value.height === geometry.height
        } catch {
          return false
        }
      })
    }, 3_000)
    assert(deps.store.listWindowSessions().length >= 1, '未写入 window_sessions 恢复记录')
    assert(matched, 'window_sessions 未记录当前窗口几何')
  })

  // 13. 搜索引擎分流（偏好经 settings_update 生效）
  await record('nav.search-engine', async () => {
    await invokeOk('settings_update', {
      patch: { searchEngineTemplate: 'https://www.baidu.com/s?wd=%s' },
    })
    const result = await invokeOk<{ kind: string; url: string }>('nav_go', { input: 'Ginko 多身份浏览' })
    assert(result.kind === 'search', `期望 search，实际 ${result.kind}`)
    assert(result.url.startsWith('https://www.baidu.com/s?wd='), `搜索 URL 不符：${result.url}`)
    await invokeOk('settings_update', {
      patch: { searchEngineTemplate: 'https://www.bing.com/search?q=%s' },
    })
    // 回到夹具页，保持后续页面级断言稳定
    await invokeOk('nav_go', { input: `${fixture.url}/` })
    await waitFor(() => snapshot().window.tabs.some((tab) => tab.title.includes(FIXTURE_HOME_TITLE)))
  })

  // 14. 页面缩放（按身份 × 站点记忆；验证能力链路与 webContents 生效）
  await record('nav_zoom', async () => {
    const zoomed = await invokeOk<{ zoomFactor: number }>('nav_zoom', { action: 'in' })
    assert(zoomed.zoomFactor > 1, `放大后 zoomFactor=${zoomed.zoomFactor}`)
    const reset = await invokeOk<{ zoomFactor: number }>('nav_zoom', { action: 'reset' })
    assert(reset.zoomFactor === 1, `重置后 zoomFactor=${reset.zoomFactor}`)
  })

  // 15. 清除站点数据（按身份 × 站点）
  await record('site-data.clear', async () => {
    await invokeOk('app_clearSiteData', { origin: new URL(fixture.url).origin })
  })

  // 16. 身份代理 / UA 编辑（真实写入分区并影响页面 UA）
  await record('session.proxy-ua-edit', async () => {
    const sessionId = snapshot().window.activeSessionId
    assert(typeof sessionId === 'string', '没有活跃身份')
    const webContentsBefore = pageWebContents()
    assert(webContentsBefore !== null, '找不到页面 webContents')
    const mountedUa = (await webContentsBefore.executeJavaScript('navigator.userAgent')) as string
    assert(!mountedUa.includes('Electron/'), `新会话默认 UA 仍含 Electron/：${mountedUa}`)
    await invokeOk('session_update', {
      sessionId,
      patch: { userAgent: 'Ginko-E2E-UA/1.0', proxy: { mode: 'direct' } },
    })
    const updated = snapshot().sessions.find((item) => item.id === sessionId)
    assert(updated?.userAgent === 'Ginko-E2E-UA/1.0', '会话 UA 未更新')
    assert(updated?.proxy?.mode === 'direct', '会话代理未更新')
    await invokeOk('nav_reload', {})
    await sleep(900)
    const webContents = pageWebContents()
    assert(webContents !== null, '找不到页面 webContents')
    const ua = (await webContents.executeJavaScript('navigator.userAgent')) as string
    assert(ua.includes('Ginko-E2E-UA/1.0'), `页面 UA 未生效：${ua}`)
    await invokeOk('session_update', { sessionId, patch: { userAgent: '' } })
    await invokeOk('nav_reload', {})
    await sleep(900)
    const cleared = (await webContents.executeJavaScript('navigator.userAgent')) as string
    assert(!cleared.includes('Ginko-E2E-UA/1.0'), `清空覆盖后仍是自定义 UA：${cleared}`)
    assert(!cleared.includes('Electron/'), `默认 UA 仍含 Electron/：${cleared}`)
    await invokeOk('settings_update', { patch: { hideClientUserAgent: true } })
    await invokeOk('nav_reload', {})
    await sleep(900)
    const hiddenClientUa = (await webContents.executeJavaScript('navigator.userAgent')) as string
    assert(!/\bGinko(?:Dev)?\//i.test(hiddenClientUa), `开启隐藏客户端标识后仍含 Ginko/：${hiddenClientUa}`)
    assert(!hiddenClientUa.includes('Electron/'), `开启隐藏客户端标识后仍含 Electron/：${hiddenClientUa}`)
    await invokeOk('settings_update', { patch: { hideClientUserAgent: false } })
    await invokeOk('nav_reload', {})
    await sleep(900)
    const restoredClientUa = (await webContents.executeJavaScript('navigator.userAgent')) as string
    assert(!restoredClientUa.includes('Electron/'), `关闭隐藏客户端标识后仍含 Electron/：${restoredClientUa}`)
  })

  // 17. 标签拖拽排序（reorder -> 快照顺序）
  await record('tabs.reorder', async () => {
    const before = snapshot().window.tabs.length
    const first = await invokeOk<{ tabId: string }>('tab_open', { url: 'about:blank' })
    const second = await invokeOk<{ tabId: string }>('tab_open', { url: 'about:blank' })
    await waitFor(() => snapshot().window.tabs.length === before + 2)
    await invokeOk('tab_reorder', { tabId: second.tabId, toIndex: 0 })
    const reordered = await waitFor(() => snapshot().window.tabs[0]?.tabId === second.tabId)
    assert(reordered, '标签排序未生效')
    await invokeOk('tab_close', { tabId: second.tabId })
    await invokeOk('tab_close', { tabId: first.tabId })
    await waitFor(() => snapshot().window.tabs.length === before)
  })

  // 18. 快捷键标签导航（Cmd/Ctrl+1..9 与 Ctrl+Tab 的能力层）
  await record('tabs.index-navigation', async () => {
    const before = snapshot().window.tabs
    const extra = await invokeOk<{ tabId: string }>('tab_open', { url: 'about:blank' })
    await waitFor(() => snapshot().window.tabs.length === before.length + 1)
    const activated = await invokeOk<{ tabId: string | null }>('tab_activateIndex', { index: 0 })
    assert(activated.tabId === snapshot().window.tabs[0]?.tabId, '按序号激活标签未生效')
    const cycled = await invokeOk<{ tabId: string | null }>('tab_cycle', { step: 1 })
    assert(cycled.tabId !== null && cycled.tabId !== activated.tabId, 'Ctrl+Tab 未切换到其它标签')
    const cycledBack = await invokeOk<{ tabId: string | null }>('tab_cycle', { step: -1 })
    assert(cycledBack.tabId === activated.tabId, 'Ctrl+Shift+Tab 未回到原标签')
    await invokeOk('tab_close', { tabId: extra.tabId })
  })

  // 18.5 界面整体缩放：三壳层视图 setZoomFactor、内容矩形按 DIP 换算、150% 无横向溢出
  await record('ui.scale-application', async () => {
    // 无头 / 锁屏下没有真实合成器与布局观察，缩放后的 DIP 对齐无法可靠测量。
    if (HEADLESS) return
    const windowId = deps.harness.windowManager.focusedWindowId()
    assert(windowId !== null, '没有活动窗口')
    const shell = deps.harness.windowManager.shellWebContentsFor(windowId)
    assert(shell !== null, '找不到壳层 webContents')
    try {
      await invokeOk('ui_setScale', { scale: 1.5 })
      const zoomed = await waitFor(() => Math.abs(shell.getZoomFactor() - 1.5) < 0.01)
      assert(zoomed, `壳层 zoomFactor 未应用：${shell.getZoomFactor()}`)
      const applied = await waitFor(async () => {
        const dom = (await shell.executeJavaScript(
          `(() => { const el = document.querySelector('.shell-page-viewport'); if (el === null) return null; const r = el.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) }; })()`,
          true,
        )) as { x: number; y: number; width: number; height: number } | null
        if (dom === null) return false
        const trace = deps.harness.windowManager.planTraceFor(windowId).filter((entry) => entry.pageVisible)
        const last = trace[trace.length - 1]
        if (last === undefined) return false
        const expected = {
          x: Math.round(dom.x * 1.5),
          y: Math.round(dom.y * 1.5),
          width: Math.round(dom.width * 1.5),
        }
        const aligned =
          Math.abs(last.rect.x - expected.x) <= 2 &&
          Math.abs(last.rect.y - expected.y) <= 2 &&
          Math.abs(last.rect.width - expected.width) <= 2
        return aligned
      })
      assert(applied, '150% 下 page 槽位未按 DIP 换算对齐')
      const noOverflow = (await shell.executeJavaScript(
        `(() => { const se = document.scrollingElement; return se ? se.scrollWidth <= se.clientWidth + 1 : true; })()`,
        true,
      )) as boolean
      assert(noOverflow, '150% 下壳层出现横向溢出')
    } finally {
      await invokeOk('ui_setScale', { scale: 1 })
      await waitFor(() => Math.abs(shell.getZoomFactor() - 1) < 0.01)
      assert(snapshot().app.preferences.uiScale === 1, '恢复 100% 后快照 uiScale 未同步')
    }
  })

  // 18b. 失败导航：显示本机 http 错误页，且不会递归生成错误页（防 OOM）
  await record('navigation.error-page', async () => {
    const windowId = deps.harness.windowManager.focusedWindowId()
    assert(windowId !== null, '没有活动窗口')
    await invokeOk('nav_go', { input: 'http://127.0.0.1:9/unreachable' })
    const shown = await waitFor(() => {
      const tab = snapshot().window.tabs.find((item) => item.active)
      return tab !== undefined && tab.title.includes('页面加载失败')
    })
    assert(shown, '失败导航未显示本地错误页')
    const failedTab = snapshot().window.tabs.find((item) => item.active)
    assert(
      failedTab !== undefined && failedTab.url === 'http://127.0.0.1:9/unreachable',
      `错误页恢复目标 URL 异常：${failedTab?.url ?? ''}`,
    )
    const errorPageUrl = deps.harness.windowManager.pageWebContentsFor(windowId)?.getURL() ?? ''
    assert(errorPageUrl.includes('/error?'), `底层错误页 URL 异常：${errorPageUrl}`)
    // 回到夹具页，避免影响后续用例
    await invokeOk('nav_go', { input: `${fixture.url}/` })
    await waitFor(() => snapshot().window.tabs.some((tab) => tab.active && tab.url === `${fixture.url}/`))
  })

  // 19. 起始页（内置本地新标签页 + 首次使用引导）
  await record('start-page', async () => {
    const opened = await invokeOk<{ tabId: string }>('tab_open', {})
    // 起始页 URL 在快照里被归一为空串（地址栏隐藏），据此等待真实加载完成
    const shown = await waitFor(() => {
      const tab = snapshot().window.tabs.find((item) => item.tabId === opened.tabId)
      return tab !== undefined && tab.url === ''
    })
    assert(shown, '起始页未在超时内加载（快照 URL 仍为 about:blank）')
    const tab = snapshot().window.tabs.find((item) => item.tabId === opened.tabId)
    assert((tab?.title ?? '').includes('新标签页'), `起始页标题不符：${String(tab?.title)}`)
    const webContents = pageWebContents()
    assert(webContents !== null, '找不到页面 webContents')
    const pageUrl = webContents.getURL()
    assert(pageUrl.includes('/start?'), `起始页 URL 不符：${pageUrl}`)
    const scrolling = (await webContents.executeJavaScript(
      `(() => {
        const se = document.scrollingElement;
        return { scrollHeight: se ? se.scrollHeight : 0, clientHeight: se ? se.clientHeight : 0 };
      })()`,
      true,
    )) as { scrollHeight: number; clientHeight: number }
    assert(
      scrolling.scrollHeight <= scrolling.clientHeight + 1,
      `起始页出现常驻纵向滚动条：scrollHeight=${scrolling.scrollHeight} clientHeight=${scrolling.clientHeight}`,
    )
    await invokeOk('tab_close', { tabId: opened.tabId })
  })

  // 20. 标签固定 / 静音（状态进入快照与持久化）
  await record('tabs.pin-mute', async () => {
    const active = snapshot().window.tabs.find((tab) => tab.active)
    assert(active !== undefined, '没有激活标签')
    await invokeOk('tab_togglePin', { tabId: active.tabId })
    await invokeOk('tab_toggleMute', { tabId: active.tabId })
    const applied = await waitFor(() => {
      const tab = snapshot().window.tabs.find((item) => item.tabId === active.tabId)
      return tab?.pinned === true && tab?.muted === true
    })
    assert(applied, '固定 / 静音状态未进入快照')
  })
}

/**
 * open-url 与收藏审计闸门、页内查找隔离、DevTools 停靠/独立窗/借出生命周期、零 CDP 控制台与网络跨站隔离及 MCP 会话/标签/page_evaluate 守卫自测。
 */
import { createServer } from 'node:http'
import { handleOpenUrl, type MenuRuntime } from '../../../main/app-menu'
import { FIXTURE_HOME_TITLE, FIXTURE_SECOND_TITLE } from './fixture-server'
import { assert, E2E_PROTOCOL_VERSION, parseMcpTool, waitFor } from './helpers'
import type { Phase1SelfTestContext } from './types'

export async function runDevtoolsDebugAndMcpSuite(ctx: Phase1SelfTestContext): Promise<void> {
  const { deps, fixture, record, invoke, invokeOk, exec, execOverlay, snapshot, connectMcpClient } = ctx

  await record('gate.context-menu-bookmark-and-open-url', async () => {
    const sessionId = snapshot().window.activeSessionId
    const active = snapshot().window.tabs.find((tab) => tab.tabId === snapshot().window.activeTabId)
    assert(typeof sessionId === 'string' && active !== undefined, '缺少当前页')
    const revisionBefore = snapshot().window.bookmarksRevision
    const bookmarkIntentsBefore = deps.auditLog
      .readAll()
      .filter((line) => line.capability === 'bookmark_add' && line.phase === 'intent').length
    const bookmarkResultsBefore = deps.auditLog
      .readAll()
      .filter((line) => line.capability === 'bookmark_add' && line.phase === 'result').length
    await invokeOk('bookmark_add', {
      sessionId,
      title: active.title === '' ? active.url : active.title,
      url: active.url.startsWith('http') ? active.url : `${fixture.url}/`,
    })
    assert(snapshot().window.bookmarksRevision === revisionBefore + 1, 'bookmarkRevision 未递增')
    const bookmarkLines = deps.auditLog.readAll().filter((line) => line.capability === 'bookmark_add')
    assert(
      bookmarkLines.filter((line) => line.phase === 'intent').length === bookmarkIntentsBefore + 1,
      '收藏当前页缺少 intent 审计',
    )
    assert(
      bookmarkLines.filter((line) => line.phase === 'result').length === bookmarkResultsBefore + 1,
      '收藏当前页缺少 result 审计',
    )

    const navIntentsBefore = deps.auditLog
      .readAll()
      .filter((line) => line.capability === 'nav_go' && line.phase === 'intent').length
    const navResultsBefore = deps.auditLog
      .readAll()
      .filter((line) => line.capability === 'nav_go' && line.phase === 'result').length
    handleOpenUrl(
      {
        getRuntime: (): MenuRuntime => ({
          windowManager: deps.harness.windowManager,
          sessionHost: deps.harness.sessionHost,
          controlGate: deps.controlGate,
        }),
      },
      `${fixture.url}/second`,
    )
    const navigated = await waitFor(() =>
      snapshot().window.tabs.some((tab) => tab.title.includes(FIXTURE_SECOND_TITLE)),
    )
    assert(navigated, 'open-url / nav_go 未导航到第二页')
    const navLines = deps.auditLog.readAll().filter((line) => line.capability === 'nav_go')
    assert(
      navLines.filter((line) => line.phase === 'intent').length === navIntentsBefore + 1,
      'open-url 缺少 nav_go intent 审计',
    )
    assert(
      navLines.filter((line) => line.phase === 'result').length === navResultsBefore + 1,
      'open-url 缺少 nav_go result 审计',
    )
    await invokeOk('nav_go', { input: `${fixture.url}/` })
    await waitFor(() => snapshot().window.tabs.some((tab) => tab.title.includes(FIXTURE_HOME_TITLE)))
  })

  await record('find.page-findInPage-isolates-human-bar', async () => {
    const sessionId = snapshot().window.activeSessionId
    const tabId = snapshot().window.activeTabId
    assert(typeof sessionId === 'string' && typeof tabId === 'string', '缺少当前标签')
    await invokeOk('nav_go', { input: `${fixture.url}/find-isolate` })
    const loaded = await waitFor(() =>
      snapshot().window.tabs.some((tab) => tab.tabId === tabId && tab.title.includes('查找隔离页')),
    )
    assert(loaded, '查找隔离页未加载')
    const vpHeightBeforeFind = (await exec(
      `Math.round(document.querySelector('.shell-page-viewport')?.getBoundingClientRect().height ?? 0)`,
    )) as number
    await invokeOk('find_start', { query: 'foo' })
    const humanFindReady = await waitFor(
      () =>
        snapshot().window.find.open === true &&
        snapshot().window.find.query === 'foo' &&
        snapshot().window.find.matches > 0 &&
        snapshot().window.surfaces.some((surface) => surface.content.key === 'find'),
    )
    assert(humanFindReady, `Layer 4 悬浮查找未打开 foo：${JSON.stringify(snapshot().window.find)}`)
    const vpHeightDuringFind = (await exec(
      `Math.round(document.querySelector('.shell-page-viewport')?.getBoundingClientRect().height ?? 0)`,
    )) as number
    assert(
      vpHeightBeforeFind === vpHeightDuringFind,
      `打开悬浮查找不应引起视口抖动：before=${vpHeightBeforeFind} during=${vpHeightDuringFind}`,
    )
    const findOverlayRendered = await waitFor(async () =>
      Boolean(await execOverlay(`Boolean(document.querySelector('[data-testid="find-floating"]'))`)),
    )
    assert(findOverlayRendered, 'Layer 4 FindFloating 未渲染在 overlay 平面')
    const humanFind = { ...snapshot().window.find }
    const pairing = deps.control.pairing.create({
      displayName: 'Find Isolate Harness',
      harnessKind: 'generic',
    })
    deps.control.grants.createFromTemplate({
      clientId: pairing.pairing.clientId,
      template: 'readonly',
      sessions: [sessionId],
      origins: 'all',
    })
    const mcp = await connectMcpClient(pairing.token)
    await mcp.request('initialize', {
      protocolVersion: E2E_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'find-isolate' },
    })
    const found = parseMcpTool(
      await mcp.request('tools/call', {
        name: 'page_findInPage',
        arguments: { tabId, query: 'bar' },
      }),
    )
    assert(found.isError === false && found.payload.ok, `page_findInPage 失败：${JSON.stringify(found.payload)}`)
    const matches = (found.payload.data as { matches?: number } | undefined)?.matches ?? 0
    assert(matches === 3, `page_findInPage 应命中 3 处 bar，实际 ${matches}`)
    const after = snapshot().window.find
    assert(after.open === humanFind.open, '人类查找条 open 被污染')
    assert(after.query === humanFind.query, `人类查找条 query 被改成 ${after.query}`)
    assert(after.matches === humanFind.matches, `人类查找条 matches 被改成 ${after.matches}`)
    assert(
      after.activeMatchOrdinal === humanFind.activeMatchOrdinal,
      `人类查找条 activeMatchOrdinal 被改成 ${after.activeMatchOrdinal}`,
    )
    mcp.close()
    await invokeOk('find_stop', {})
    await invokeOk('nav_go', { input: `${fixture.url}/` })
    await waitFor(() => snapshot().window.tabs.some((tab) => tab.title.includes(FIXTURE_HOME_TITLE)))
  })

  await record('devtools.docked-detach-and-lend-lifecycle', async () => {
    const sessionId = snapshot().window.activeSessionId
    const tabId = snapshot().window.activeTabId
    assert(typeof sessionId === 'string' && typeof tabId === 'string', '缺少当前身份或标签')
    const pageWc = deps.harness.sessionHost.sessionRuntime.webContentsFor(tabId)

    // 1) 右侧停靠打开
    const openedRight = await invokeOk<{ open: boolean; dock: string; sizePx: number }>('devtools_toggle', {
      action: 'open',
      dock: 'right',
    })
    assert(
      openedRight.open === true && openedRight.dock === 'right',
      `右侧停靠打开失败：${JSON.stringify(openedRight)}`,
    )
    const rightReady = await waitFor(
      () =>
        snapshot().window.devTools?.open === true &&
        snapshot().window.devTools?.dock === 'right' &&
        (snapshot().window.devTools?.appliedSizePx ?? 0) > 0,
    )
    assert(rightReady, `右侧停靠投影未生效：${JSON.stringify(snapshot().window.devTools)}`)

    // 2) right → bottom 原地重排 + 拖拽 resize
    const movedBottom = await invokeOk<{ open: boolean; dock: string }>('devtools_toggle', {
      action: 'set-dock',
      dock: 'bottom',
    })
    assert(movedBottom.open === true && movedBottom.dock === 'bottom', '切底部停靠后应保持打开')
    await invokeOk('devtools_toggle', { action: 'resize', sizePx: 260 })
    assert(snapshot().window.devTools?.sizePx === 260, `resize 未生效：${JSON.stringify(snapshot().window.devTools)}`)

    // 3) Electron 45 停靠态下 isDevToolsOpened() 返回 false 时 toggle 仍必须能彻底关闭
    const toggledClose = await invokeOk<{ open: boolean; tabId: string | null }>('devtools_toggle', {})
    assert(
      toggledClose.open === false && toggledClose.tabId === null,
      `停靠态 toggle 应关闭：${JSON.stringify(toggledClose)}`,
    )
    assert((snapshot().window.devTools?.appliedSizePx ?? 0) === 0, '关闭停靠后 appliedSizePx 应归零')

    // 4) 停靠 → 独立窗（验证销毁旧 devtoolsView 后 Electron 真能弹出独立窗）
    await invokeOk('devtools_toggle', { action: 'open', dock: 'right' })
    await invokeOk('devtools_toggle', { action: 'set-dock', dock: 'detach' })
    const detachedOpened = await waitFor(() => pageWc.isDevToolsOpened() === true, 4_000)
    assert(detachedOpened, '停靠切独立窗后未能弹出独立 DevTools（旧 devtoolsView 未解绑）')
    await invokeOk('devtools_toggle', { action: 'close' })
    const detachedClosed = await waitFor(() => pageWc.isDevToolsOpened() === false, 3_000)
    assert(detachedClosed, '独立 DevTools 未关闭')

    // 5) 停靠态下借出标签：approveLend 自动温和关闭 DevTools 且不撞 CDP，借出期拒绝重开
    await invokeOk('devtools_toggle', { action: 'open', dock: 'right' })
    const pairing = deps.control.pairing.create({
      displayName: 'DevTools Lend Harness',
      harnessKind: 'generic',
    })
    deps.control.grants.createFromTemplate({
      clientId: pairing.pairing.clientId,
      template: 'readonly',
      sessions: [sessionId],
      origins: 'all',
    })
    const mcp = await connectMcpClient(pairing.token)
    try {
      await mcp.request('initialize', {
        protocolVersion: E2E_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'devtools-lend' },
      })
      const lendReq = parseMcpTool(
        await mcp.request('tools/call', {
          name: 'tab_requestLend',
          arguments: { tabId, reason: 'devtools-lend-check' },
        }),
      )
      assert(lendReq.isError === false && lendReq.payload.ok, `requestLend 失败：${JSON.stringify(lendReq.payload)}`)
      await invokeOk('tab_approveLend', { tabId })
      assert(snapshot().window.devTools?.open === false, '借出后停靠 DevTools 应已自动关闭')
      const denied = await invoke('devtools_toggle', { action: 'open' })
      assert(
        denied.ok === false && denied.error.code === 'GRANT_DENIED',
        `借出期开 DevTools 应被拒：${JSON.stringify(denied)}`,
      )
      await invokeOk('tab_reclaim', { tabId })
    } finally {
      mcp.close()
      await invokeOk('devtools_toggle', { action: 'set-dock', dock: 'right', sizePx: 420 })
    }
  })

  await record('debug.page-console-network-zero-cdp-and-origin-isolation', async () => {
    const sessionId = snapshot().window.activeSessionId
    const tabId = snapshot().window.activeTabId
    assert(typeof sessionId === 'string' && typeof tabId === 'string', '缺少当前身份或标签')
    const pairing = deps.control.pairing.create({
      displayName: 'Debug Obs Harness',
      harnessKind: 'generic',
    })
    deps.control.grants.createFromTemplate({
      clientId: pairing.pairing.clientId,
      template: 'readonly',
      sessions: [sessionId],
      origins: 'all',
    })
    const mcp = await connectMcpClient(pairing.token)
    const origin2Server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(
        '<!doctype html><html><head><meta charset="utf-8"><title>跨站清空验证页</title></head><body>OK</body></html>',
      )
    })
    await new Promise<void>((resolve) => origin2Server.listen(0, '127.0.0.1', () => resolve()))
    const addr2 = origin2Server.address()
    const origin2Url = typeof addr2 === 'object' && addr2 !== null ? `http://127.0.0.1:${addr2.port}` : `${fixture.url}`
    try {
      await mcp.request('initialize', {
        protocolVersion: E2E_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'debug-obs' },
      })
      await invokeOk('nav_go', { input: `${fixture.url}/debug-obs` })
      const loaded = await waitFor(
        () => snapshot().window.tabs.some((tab) => tab.tabId === tabId && tab.title.includes('调试观测页-完成')),
        5_000,
      )
      assert(loaded, '调试观测页未完成加载与请求')
      assert(
        deps.harness.sessionHost.tabGuard.isCdpAttached(tabId) === false,
        '未借出人标签在观测 console/network 前后均不得附着 CDP（I12）',
      )

      const consoleRes = parseMcpTool(
        await mcp.request('tools/call', {
          name: 'page_console',
          arguments: { tabId, levels: ['error', 'warning'] },
        }),
      )
      assert(
        consoleRes.isError === false && consoleRes.payload.ok,
        `page_console 失败：${JSON.stringify(consoleRes.payload)}`,
      )
      const consoleData = consoleRes.payload.data as {
        untrusted?: boolean
        entries?: Array<{ level: string; message: string }>
      }
      assert(consoleData.untrusted === true, 'page_console 缺少 untrusted 信封')
      const combinedConsole = (consoleData.entries ?? []).map((e) => e.message).join('\n')
      assert(combinedConsole.includes('E2E_CONSOLE_ERR'), `未捕获控制台错误：${combinedConsole}`)
      assert(!combinedConsole.includes('super_secret_password_99'), 'JSON 密码未脱敏')
      assert(!combinedConsole.includes('tok_secret_88'), 'JSON 驼峰 accessToken 未脱敏')
      assert(!combinedConsole.includes('secret_bearer_token_77'), 'Bearer 令牌未脱敏')

      const netRes = parseMcpTool(
        await mcp.request('tools/call', {
          name: 'page_network',
          arguments: { tabId, status: 'failed' },
        }),
      )
      assert(netRes.isError === false && netRes.payload.ok, `page_network 失败：${JSON.stringify(netRes.payload)}`)
      const netData = netRes.payload.data as {
        untrusted?: boolean
        entries?: Array<{ url: string; statusCode: number | null; failed: boolean }>
      }
      assert(netData.untrusted === true, 'page_network 缺少 untrusted 信封')
      const apiEntry = (netData.entries ?? []).find((e) => e.url.includes('/debug-api'))
      assert(
        apiEntry !== undefined && apiEntry.statusCode === 500 && apiEntry.failed === true,
        `未捕获 500 请求：${JSON.stringify(netData)}`,
      )
      assert(
        apiEntry.url.includes('page=1') && !apiEntry.url.includes('secret_query_66'),
        `驼峰查询参未脱敏：${apiEntry.url}`,
      )
      assert(
        deps.harness.sessionHost.tabGuard.isCdpAttached(tabId) === false,
        '调用 page_console/page_network 后不得附着 CDP（I12）',
      )

      // 跨域导航到不同 origin：上一站点的日志与请求必须彻底隔离清零
      await invokeOk('nav_go', { input: `${origin2Url}/other` })
      const switched = await waitFor(
        () => snapshot().window.tabs.some((tab) => tab.tabId === tabId && tab.title.includes('跨站清空验证页')),
        5_000,
      )
      assert(switched, '跨站清空验证页未加载')
      const afterConsole = parseMcpTool(await mcp.request('tools/call', { name: 'page_console', arguments: { tabId } }))
      const afterConsoleText = ((afterConsole.payload.data as { entries?: Array<{ message: string }> })?.entries ?? [])
        .map((e) => e.message)
        .join('\n')
      assert(!afterConsoleText.includes('E2E_CONSOLE_ERR'), `跨域跳转后泄漏旧站 console：${afterConsoleText}`)
      const afterNet = parseMcpTool(
        await mcp.request('tools/call', { name: 'page_network', arguments: { tabId, status: 'all' } }),
      )
      const afterNetUrls = ((afterNet.payload.data as { entries?: Array<{ url: string }> })?.entries ?? [])
        .map((e) => e.url)
        .join('\n')
      assert(!afterNetUrls.includes('/debug-api'), `跨域跳转后泄漏旧站 network：${afterNetUrls}`)
    } finally {
      mcp.close()
      await new Promise<void>((resolve) => origin2Server.close(() => resolve()))
      await invokeOk('nav_go', { input: `${fixture.url}/` })
      await waitFor(() => snapshot().window.tabs.some((tab) => tab.title.includes(FIXTURE_HOME_TITLE)))
    }
  })

  await record('session.create-mcp-does-not-steal-focus', async () => {
    const activeBefore = snapshot().window.activeSessionId
    assert(typeof activeBefore === 'string', '缺少当前身份')
    const pairing = deps.control.pairing.create({
      displayName: 'Create Session Harness',
      harnessKind: 'generic',
    })
    deps.control.grants.createFromCard({
      clientId: pairing.pairing.clientId,
      capability: 'session_create',
      tier: 'system',
      mode: 'day',
    })
    const mcp = await connectMcpClient(pairing.token)
    await mcp.request('initialize', {
      protocolVersion: E2E_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'create-session' },
    })
    const created = parseMcpTool(
      await mcp.request('tools/call', {
        name: 'session_create',
        arguments: { name: 'MCP身份-不抢焦点' },
      }),
    )
    assert(
      created.isError === false && created.payload.ok,
      `MCP session_create 失败：${JSON.stringify(created.payload)}`,
    )
    assert(snapshot().window.activeSessionId === activeBefore, 'MCP session_create 不应切换人类窗口身份')
    mcp.close()
    const humanCreated = await invokeOk<{ sessionId: string }>('session_create', {
      name: '人建身份-应切换',
    })
    const switched = await waitFor(() => snapshot().window.activeSessionId === humanCreated.sessionId)
    assert(switched, '人类 session_create 应切到新身份')
    await invokeOk('session_switch', { sessionId: activeBefore })
    assert(snapshot().window.activeSessionId === activeBefore, '应切回原身份')
  })

  await record('tab.list-lend-and-background-activate', async () => {
    const sessionId = snapshot().window.activeSessionId
    const humanTabId = snapshot().window.activeTabId
    assert(typeof sessionId === 'string' && typeof humanTabId === 'string', '缺少当前身份 / 人标签')
    const pairing = deps.control.pairing.create({
      displayName: 'Tab List Harness',
      harnessKind: 'generic',
    })
    deps.control.grants.createFromTemplate({
      clientId: pairing.pairing.clientId,
      template: 'autobrowse',
      sessions: [sessionId],
      origins: 'all',
    })
    deps.control.grants.createFromTemplate({
      clientId: pairing.pairing.clientId,
      template: 'readonly',
      sessions: [sessionId],
      origins: 'all',
    })
    const mcp = await connectMcpClient(pairing.token)
    await mcp.request('initialize', {
      protocolVersion: E2E_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'tab-list' },
    })
    const opened = parseMcpTool(
      await mcp.request('tools/call', {
        name: 'tab_open',
        arguments: { sessionId, url: `${fixture.url}/second`, render: 'background' },
      }),
    )
    assert(opened.isError === false && opened.payload.ok, `开后台标签失败：${JSON.stringify(opened.payload)}`)
    const backgroundTabId = (opened.payload.data as { tabId?: string } | undefined)?.tabId
    assert(typeof backgroundTabId === 'string', '后台标签缺少 tabId')
    const activated = parseMcpTool(
      await mcp.request('tools/call', {
        name: 'tab_activate',
        arguments: { tabId: backgroundTabId },
      }),
    )
    assert(activated.isError === true || activated.payload.ok === false, '后台标签 tab_activate 应失败')
    assert(
      activated.payload.error?.code === 'INVALID_INPUT',
      `后台 activate 错误码应为 INVALID_INPUT，实际 ${JSON.stringify(activated.payload)}`,
    )
    const lend = parseMcpTool(
      await mcp.request('tools/call', {
        name: 'tab_requestLend',
        arguments: { tabId: humanTabId, reason: 'list-lend' },
      }),
    )
    assert(lend.isError === false && lend.payload.ok, '借用申请失败')
    await invokeOk('tab_approveLend', { tabId: humanTabId })
    const lent = await waitFor(
      () => snapshot().window.tabs.find((tab) => tab.tabId === humanTabId)?.lendStatus === 'active',
    )
    assert(lent, '借出未生效')
    const listed = parseMcpTool(await mcp.request('tools/call', { name: 'tab_list', arguments: { sessionId } }))
    assert(listed.isError === false && listed.payload.ok, `tab_list 失败：${JSON.stringify(listed.payload)}`)
    const tabs =
      (listed.payload.data as { tabs?: Array<{ tabId: string; lendStatus?: string }> } | undefined)?.tabs ?? []
    const humanListed = tabs.find((tab) => tab.tabId === humanTabId)
    assert(
      humanListed?.lendStatus === 'active',
      `tab_list 人的借出标签应含 lendStatus=active，实际 ${JSON.stringify(humanListed)}`,
    )
    await invokeOk('tab_reclaim', { tabId: humanTabId })
    await waitFor(() => snapshot().window.tabs.find((tab) => tab.tabId === humanTabId)?.lendStatus === undefined)
    const closed = parseMcpTool(
      await mcp.request('tools/call', { name: 'tab_close', arguments: { tabId: backgroundTabId } }),
    )
    assert(closed.isError === false && closed.payload.ok, '关闭后台标签失败')
    mcp.close()
  })

  // Phase 2：page_evaluate 默认锁死 / 绑定会话永久锁死
  await record('mcp.page-evaluate-locked', async () => {
    const sessionId = snapshot().window.activeSessionId
    assert(typeof sessionId === 'string', '缺少活跃会话')
    const pairing = deps.control.pairing.create({
      displayName: 'Evaluate Harness',
      harnessKind: 'generic',
    })
    deps.control.grants.createFromTemplate({
      clientId: pairing.pairing.clientId,
      template: 'autobrowse',
      sessions: [sessionId],
      origins: 'all',
    })
    const mcp = await connectMcpClient(pairing.token)
    await mcp.request('initialize', {
      protocolVersion: E2E_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'evaluate' },
    })
    const opened = parseMcpTool(
      await mcp.request('tools/call', {
        name: 'tab_open',
        arguments: { sessionId, url: `${fixture.url}/second`, render: 'background' },
      }),
    )
    assert(opened.isError === false && opened.payload.ok, `evaluate 后台开标签失败：${JSON.stringify(opened.payload)}`)
    const tabId = (opened.payload.data as { tabId?: string } | undefined)?.tabId
    assert(typeof tabId === 'string', 'evaluate 用例缺少自有标签')
    const denied = parseMcpTool(
      await mcp.request('tools/call', {
        name: 'page_evaluate',
        arguments: { tabId, expression: '1+1' },
      }),
    )
    assert(denied.isError === true || denied.payload.ok === false, 'page_evaluate 默认应拒绝')
    const code = denied.payload.error?.code
    assert(code === 'GRANT_DENIED', `默认拒绝码应为 GRANT_DENIED，实际 ${JSON.stringify(denied.payload)}`)
    const bound = await invokeOk<{ sessionId: string }>('session_create', { name: '绑定会话-evaluate' })
    await invokeOk('session_switch', { sessionId })
    deps.sessions.markEntityBound(bound.sessionId)
    const humanDenied = await invoke('session_setAllowEvaluate', { sessionId: bound.sessionId, allow: true })
    assert(!humanDenied.ok, '绑定会话不应允许开启 page_evaluate')
    mcp.close()
  })
}

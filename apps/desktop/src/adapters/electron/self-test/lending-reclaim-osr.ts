/**
 * 两阶段审计链、MCP 接入闭环、标签借出/物理输入收回、断连宽限重连、OSR 后台标签与接管、受控 UI 策略、needs-human 与 24fps 镜像自测。
 */
import { FIXTURE_HOME_TITLE, FIXTURE_SECOND_TITLE } from './fixture-server'
import { assert, E2E_PROTOCOL_VERSION, HEADLESS, sleep, waitFor } from './helpers'
import type { Phase1SelfTestContext } from './types'

export async function runLendingReclaimOsrSuite(ctx: Phase1SelfTestContext): Promise<void> {
  const {
    deps,
    fixture,
    record,
    focusWindowForReclaim,
    invoke,
    invokeOk,
    exec,
    execOverlay,
    snapshot,
    connectMcpClient,
    pageWebContents,
  } = ctx

  // 27. 两阶段审计：经真实 IPC 调用 -> intent/result 成对落盘且哈希链可验证
  await record('audit.two-phase-chain', async () => {
    const sessionId = snapshot().window.activeSessionId
    assert(typeof sessionId === 'string', '没有活跃身份')
    const before = deps.auditLog.readAll().length
    // 从壳层 renderer 走真实 preload → IPC → 能力 → 审计（不是 main 内直接 invoke）
    await exec(
      `window.ginko.invoke('session_update', ${JSON.stringify({
        sessionId,
        patch: { accountHint: '审计链路测试' },
      })})`,
    )
    const grown = await waitFor(() => deps.auditLog.readAll().length >= before + 2)
    assert(grown, 'IPC 调用未产生两阶段审计行')
    const verification = deps.auditLog.verifyChain()
    assert(verification.ok, `审计哈希链断裂于序号 ${String(verification.brokenAtSeq)}`)
    const lines = deps.auditLog.readAll()
    assert(
      lines.some((line) => line.phase === 'intent' && line.capability === 'session_update'),
      '缺少 session_update 的 intent 行',
    )
    assert(
      lines.some((line) => line.phase === 'result'),
      '缺少 result 行（两阶段未闭合）',
    )
    assert(
      lines.every((line, index) => line.auditSeq === index + 1),
      'auditSeq 不连续',
    )
    // 敏感明文绝不进入审计文本
    assert(!JSON.stringify(lines).includes('hunter2'), '审计中出现了密码金丝雀值')
  })

  // 28. MCP 环路：harness 经本机 socket 接入 -> tools/list -> 只读调用 -> 越界出卡 -> 人批准 -> 重调执行
  await record('mcp.harness-loop', async () => {
    const sessionId = snapshot().window.activeSessionId
    const tabId = snapshot().window.activeTabId
    assert(typeof sessionId === 'string' && typeof tabId === 'string', '缺少活跃会话 / 标签')
    const created = deps.control.pairing.create({
      displayName: 'E2E Harness',
      harnessKind: 'generic',
    })
    const clientId = created.pairing.clientId
    deps.control.grants.createFromTemplate({
      clientId,
      template: 'readonly',
      sessions: [sessionId],
      // 夹具跑在 http://localhost:<port>（开发态）；生产 origin 模式只允许 https 与 localhost，
      // 这里由「人」显式选择 all 以覆盖本地夹具站点
      origins: 'all',
    })

    const mcp = await connectMcpClient(created.token)
    const request = mcp.request

    const init = await request('initialize', {
      protocolVersion: E2E_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'e2e' },
    })
    const initResult = init['result'] as { protocolVersion: string }
    assert(initResult.protocolVersion === E2E_PROTOCOL_VERSION, 'initialize 协议版本不符')

    const toolsResponse = await request('tools/list', {})
    const toolsResult = toolsResponse['result'] as {
      tools: Array<{ name: string; inputSchema: unknown }>
    }
    const names = toolsResult.tools.map((tool) => tool.name)
    assert(names.includes('page_snapshot'), 'tools/list 缺少 page_snapshot')
    assert(names.includes('page_read'), 'tools/list 缺少 page_read')
    assert(!names.includes('session_delete'), 'human-only 能力不应出现在 MCP 工具面')
    assert(!names.includes('layout_reportViewport'), '纯视图动作不应出现在 MCP 工具面')

    // 只读调用：readonly Grant 覆盖当前会话 + 站点 -> 放行
    const snapshotResponse = await request('tools/call', {
      name: 'page_snapshot',
      arguments: { tabId },
    })
    const snapshotResult = snapshotResponse['result'] as {
      content: Array<{ text: string }>
      isError: boolean
    }
    const snapshotPayload = JSON.parse(snapshotResult.content[0]?.text ?? '{}') as {
      ok: boolean
      data?: { nodes: unknown[] }
    }
    assert(snapshotResult.isError === false && snapshotPayload.ok, '只读调用未放行')
    assert((snapshotPayload.data?.nodes.length ?? 0) > 0, '快照无节点')

    // 越界 act 调用 -> 生成确认卡（轮询降级）
    const deniedResponse = await request('tools/call', {
      name: 'tab_open',
      arguments: { sessionId, url: `${fixture.url}/second` },
    })
    const deniedResult = deniedResponse['result'] as {
      content: Array<{ text: string }>
      isError: boolean
    }
    assert(deniedResult.isError === true, '越界 act 调用应被拦截')
    const deniedPayload = JSON.parse(deniedResult.content[0]?.text ?? '{}') as {
      ok: boolean
      error?: { code: string; details?: { confirmationId?: string } }
    }
    assert(
      deniedPayload.error?.code === 'CONFIRMATION_REQUIRED',
      `期望 CONFIRMATION_REQUIRED，实际 ${String(deniedPayload.error?.code)}`,
    )
    const confirmationId = deniedPayload.error?.details?.confirmationId
    assert(typeof confirmationId === 'string', '确认卡缺少 confirmationId')

    // 全局收件箱出现该卡；通过壳层真实 UI 批准「仅这次」（人机交互路径）
    const pendingConfirmations = deps.control.confirmations.listPending()
    assert(
      pendingConfirmations.some((record) => record.id === confirmationId),
      '确认卡未进入全局收件箱',
    )
    const inboxShown = await waitFor(async () =>
      Boolean(
        snapshot().window.inboxCount >= 1 &&
        (await exec(`Boolean(document.querySelector('[data-testid="inbox-button"]'))`)),
      ),
    )
    assert(inboxShown, '快照与壳层按需安全条未反映待批卡')
    await exec(`document.querySelector('[data-testid="inbox-button"]')?.click()`)
    const panelShown = await waitFor(async () =>
      Boolean(await execOverlay(`Boolean(document.querySelector('[data-testid="inbox-panel"]'))`)),
    )
    assert(panelShown, 'Layer 4 非模态收件箱悬浮面板未打开')
    const approveButtonShown = await waitFor(async () =>
      Boolean(await execOverlay(`Boolean(document.querySelector('[data-testid="approve-once"]'))`)),
    )
    assert(approveButtonShown, '收件箱确认卡批准按钮未渲染')
    await execOverlay(`document.querySelector('[data-testid="approve-once"]')?.click()`)
    const approved = await waitFor(() => deps.control.confirmations.get(confirmationId)?.status === 'approved_once')
    assert(approved, 'UI 批准后确认卡状态未变为 approved_once')
    await execOverlay(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))`)
    await sleep(150)
    const confirmationTrace =
      deps.control.confirmations.traceIdOf(confirmationId) ??
      deps.auditLog.readAll().find((line) => line.capability === 'tab_open' && line.clientId === clientId)?.traceId
    assert(typeof confirmationTrace === 'string' && confirmationTrace.length > 0, '确认卡缺少根 traceId')

    // 轮询重调：携带 confirmationId + 完全一致参数 -> 执行唯一一次
    const executedResponse = await request('tools/call', {
      name: 'tab_open',
      arguments: { sessionId, url: `${fixture.url}/second`, confirmationId },
    })
    const executedResult = executedResponse['result'] as {
      content: Array<{ text: string }>
      isError: boolean
    }
    const executedPayload = JSON.parse(executedResult.content[0]?.text ?? '{}') as {
      ok: boolean
      data?: { tabId: string }
    }
    assert(executedResult.isError === false && executedPayload.ok, '批准后的重调未执行')
    const newTabId = executedPayload.data?.tabId
    assert(typeof newTabId === 'string', '执行结果缺少 tabId')
    await waitFor(() => snapshot().window.tabs.some((tab) => tab.title.includes(FIXTURE_SECOND_TITLE)))
    const related = deps.auditLog.readAll().filter((line) => line.traceId === confirmationTrace)
    const relatedCaps = new Set(related.map((line) => line.capability))
    assert(relatedCaps.has('tab_open'), '越界生卡审计未共享 traceId')
    assert(
      related.some((line) => line.capability === 'confirmation_approve' || line.capability === 'tab_open'),
      '批准 / 重调审计未共享同一 traceId',
    )
    assert(related.length >= 3, `跨轮次审计应至少 3 行同 traceId，实际 ${related.length}`)
    await invokeOk('tab_close', { tabId: newTabId })

    // harness 调用写入审计链（clientId 为该配对）
    const auditLines = deps.auditLog.readAll()
    assert(
      auditLines.some((line) => line.clientId === clientId),
      'harness 调用未写入审计',
    )
    assert(deps.auditLog.verifyChain().ok, 'harness 调用后审计链断裂')
    mcp.close()
  })

  // 29. 借出闭环：harness 申借 -> 收件箱批准 -> 拦截层 + CDP -> 可信点击 -> 人物理输入收回 -> LEASE_LOST
  await record('lend.harness-loop', async () => {
    // CDP 受信点击依赖真实窗口焦点与输入管线，无头环境无法触发。
    if (HEADLESS) return
    const windowId = deps.harness.windowManager.focusedWindowId()
    assert(windowId !== null, '没有活动窗口')
    const activeTabId = snapshot().window.activeTabId
    const sessionId = snapshot().window.activeSessionId
    assert(typeof activeTabId === 'string' && typeof sessionId === 'string', '缺少活跃标签 / 身份')
    const created = deps.control.pairing.create({
      displayName: 'Lend Harness',
      harnessKind: 'generic',
    })
    const clientId = created.pairing.clientId
    // 只读模板：包含 tab_requestLend / page_snapshot，但**不含 page_act**；
    // 借出期间的 act 必须由 act.lent 自动授权
    deps.control.grants.createFromTemplate({
      clientId,
      template: 'readonly',
      sessions: [sessionId],
      origins: 'all',
    })
    const mcp = await connectMcpClient(created.token)
    await mcp.request('initialize', {
      protocolVersion: E2E_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'lend-e2e' },
    })

    // 1) 客户端申请借用 -> 待批准
    const lendResponse = await mcp.request('tools/call', {
      name: 'tab_requestLend',
      arguments: { tabId: activeTabId, reason: 'E2E 借用测试' },
    })
    const lendResult = lendResponse['result'] as { content: Array<{ text: string }>; isError: boolean }
    const lendPayload = JSON.parse(lendResult.content[0]?.text ?? '{}') as {
      ok: boolean
      data?: { status: string }
    }
    assert(lendResult.isError === false && lendPayload.ok, '借用申请调用失败')
    assert(lendPayload.data?.status === 'requested', '借用状态应为 requested')
    await waitFor(async () =>
      Boolean(
        snapshot().window.inboxCount >= 1 &&
        (await exec(`Boolean(document.querySelector('[data-testid="inbox-button"]'))`)),
      ),
    )

    // 2) 人在 Layer 4 非模态全局收件箱批准（真实 UI 点击；即使不关收件箱，底层网页 bounds 仍非零可用）
    await exec(`document.querySelector('[data-testid="inbox-button"]')?.click()`)
    const panelShown = await waitFor(async () =>
      Boolean(await execOverlay(`Boolean(document.querySelector('[data-testid="inbox-panel"]'))`)),
    )
    assert(panelShown, '收件箱面板未打开')
    const requestShown = await waitFor(async () =>
      Boolean(await execOverlay(`Boolean(document.querySelector('[data-testid="lend-request"]'))`)),
    )
    assert(requestShown, '收件箱未显示借用申请')
    await execOverlay(`document.querySelector('[data-testid="approve-lend"]')?.click()`)
    const lentActive = await waitFor(() => {
      const tab = snapshot().window.tabs.find((item) => item.tabId === activeTabId)
      return tab?.lendStatus === 'active'
    })
    assert(lentActive, '批准后借出未生效')
    assert(deps.harness.isCdpAttached(activeTabId), '借出标签未附加 CDP')
    assert(deps.harness.windowManager.shieldWebContentsFor(windowId) !== null, '借出标签未挂载透明拦截层')
    await execOverlay(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))`)
    await waitFor(async () => Boolean(await execOverlay(`!document.querySelector('[data-testid="inbox-panel"]')`)))

    // 3) 借出中：page_snapshot 找按钮 -> page_act 可信点击（act.lent 自动授权）
    const snapshotResponse = await mcp.request('tools/call', {
      name: 'page_snapshot',
      arguments: { tabId: activeTabId },
    })
    const snapshotResult = snapshotResponse['result'] as {
      content: Array<{ text: string }>
      isError: boolean
    }
    const snapshotPayload = JSON.parse(snapshotResult.content[0]?.text ?? '{}') as {
      ok: boolean
      data?: { nodes: Array<{ ref: string; tag: string; role: string }> }
    }
    assert(snapshotPayload.ok, '借出中读取快照失败')
    const buttonNode = snapshotPayload.data?.nodes.find((node) => node.tag === 'button' || node.role === 'button')
    assert(buttonNode !== undefined, '快照中找不到按钮节点')
    const actResponse = await mcp.request('tools/call', {
      name: 'page_act',
      arguments: { tabId: activeTabId, kind: 'click', ref: buttonNode.ref },
    })
    const actResult = actResponse['result'] as { content: Array<{ text: string }>; isError: boolean }
    const actPayload = JSON.parse(actResult.content[0]?.text ?? '{}') as { ok: boolean }
    assert(actResult.isError === false && actPayload.ok, '借出中的可信点击失败')
    const page = pageWebContents()
    assert(page !== null, '找不到页面 webContents')
    const clicked = await waitFor(async () => {
      const count = (await page.executeJavaScript(
        `document.getElementById('click-count')?.textContent ?? '0'`,
      )) as string
      return count === '1'
    })
    assert(clicked, 'CDP 可信点击未生效（计数器未递增）')

    // 4) 人的物理输入：拦截层 pointerdown -> 两段式收回（先模拟已聚焦且过了激活宽限）
    const shieldWebContents = deps.harness.windowManager.shieldWebContentsFor(windowId)
    assert(shieldWebContents !== null, '找不到拦截层 webContents')
    await focusWindowForReclaim(windowId)
    await shieldWebContents.executeJavaScript(
      `document.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: 10, clientY: 10 }))`,
    )
    const reclaimed = await waitFor(() => {
      const tab = snapshot().window.tabs.find((item) => item.tabId === activeTabId)
      return tab?.lendStatus === undefined
    })
    assert(reclaimed, '人在拦截层按下后未收回')
    const detached = await waitFor(() => !deps.harness.isCdpAttached(activeTabId))
    assert(detached, '收回后 CDP 未 detach')
    assert(deps.harness.windowManager.shieldWebContentsFor(windowId) === null, '收回后拦截层未摘除')
    const auditLines = deps.auditLog.readAll()
    assert(
      auditLines.some((line) => line.capability === 'tab_reclaim' && line.phase === 'intent'),
      '收回未写审计 intent',
    )
    assert(
      auditLines.some((line) => line.capability === 'tab_reclaim' && line.phase === 'result'),
      '收回未写审计 result',
    )

    // 5) 收回后同一个客户端再 act -> NOT_LENT（借出授权已消灭）
    //    先补一条含 act 的 Grant，以绕过策略层、直达「未借出」语义
    deps.control.grants.createFromTemplate({
      clientId,
      template: 'autobrowse',
      sessions: [sessionId],
      origins: 'all',
    })
    const deniedResponse = await mcp.request('tools/call', {
      name: 'page_act',
      arguments: { tabId: activeTabId, kind: 'click', ref: buttonNode.ref },
    })
    const deniedResult = deniedResponse['result'] as {
      content: Array<{ text: string }>
      isError: boolean
    }
    const deniedPayload = JSON.parse(deniedResult.content[0]?.text ?? '{}') as {
      ok: boolean
      error?: { code: string }
    }
    assert(deniedResult.isError === true, '收回后未借出的标签输入应被拒绝')
    assert(deniedPayload.error?.code === 'NOT_LENT', `期望 NOT_LENT，实际 ${String(deniedPayload.error?.code)}`)
    mcp.close()
  })

  // 30. 客户端标签（③ OSR 后台 / Agent 标签组 / 接管 / 页面截图遮罩）
  await record('client-tabs.mcp', async () => {
    const sessionId = snapshot().window.activeSessionId
    assert(typeof sessionId === 'string', '没有活跃身份')
    let homeTab = snapshot().window.tabs.find((tab) => tab.url.includes('localhost'))
    if (homeTab === undefined) {
      await invokeOk('nav_go', { input: `${fixture.url}/` })
      await waitFor(() => snapshot().window.tabs.some((tab) => tab.title.includes(FIXTURE_HOME_TITLE)))
      homeTab = snapshot().window.tabs.find((tab) => tab.url.includes('localhost'))
    }
    assert(homeTab !== undefined, '找不到夹具页人的标签')
    if (homeTab.active !== true) await invokeOk('tab_activate', { tabId: homeTab.tabId })
    const created = deps.control.pairing.create({
      displayName: 'OSR Harness',
      harnessKind: 'generic',
    })
    deps.control.grants.createFromTemplate({
      clientId: created.pairing.clientId,
      template: 'autobrowse',
      sessions: [sessionId],
      origins: 'all',
    })
    deps.control.grants.createFromTemplate({
      clientId: created.pairing.clientId,
      template: 'readonly',
      sessions: [sessionId],
      origins: 'all',
    })
    const mcp = await connectMcpClient(created.token)
    await mcp.request('initialize', {
      protocolVersion: E2E_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'osr-e2e' },
    })

    // 1) 客户端开后台 OSR 标签
    const openResponse = await mcp.request('tools/call', {
      name: 'tab_open',
      arguments: { sessionId, url: `${fixture.url}/second`, render: 'background' },
    })
    const openResult = openResponse['result'] as { content: Array<{ text: string }>; isError: boolean }
    const openPayload = JSON.parse(openResult.content[0]?.text ?? '{}') as {
      ok: boolean
      data?: { tabId: string }
    }
    assert(openResult.isError === false && openPayload.ok, '客户端后台开标签失败')
    const clientTabId = openPayload.data?.tabId
    assert(typeof clientTabId === 'string', '后台标签缺少 tabId')
    const appeared = await waitFor(() =>
      snapshot().window.agentTabs.some((tab) => tab.tabId === clientTabId && tab.render === 'background'),
    )
    assert(appeared, 'Agent 标签组未出现后台标签')
    const titled = await waitFor(() =>
      snapshot().window.agentTabs.some((tab) => tab.tabId === clientTabId && tab.title.includes(FIXTURE_SECOND_TITLE)),
    )
    assert(titled, 'OSR 后台标签未加载出页面标题')
    assert(
      snapshot().window.agentTabs.some((tab) => tab.clientName === 'OSR Harness'),
      'Agent 标签组缺少客户端显示名',
    )
    // 0056 Cut 2：不再渲染布局行 AgentTabRow，改由地址栏 [Agent N] 虚线胶囊打开 Layer 4 popover:agent-tabs（0 视口抖动）
    const capsuleShown = await waitFor(async () =>
      Boolean(
        await exec(
          `Boolean(!document.querySelector('[data-testid="agent-tab-row"]') && document.querySelector('[data-testid="agent-tabs-button"]'))`,
        ),
      ),
    )
    assert(capsuleShown, '地址栏未显示 [Agent N] 胶囊或仍残留布局行 AgentTabRow')
    const vpBeforePopover = (await exec(
      `Math.round(document.querySelector('.shell-page-viewport')?.getBoundingClientRect().height ?? 0)`,
    )) as number
    await exec(`document.querySelector('[data-testid="agent-tabs-button"]')?.click()`)
    const popoverShown = await waitFor(async () =>
      Boolean(
        await execOverlay(
          `Boolean(document.querySelector('[data-testid="agent-tabs-popover"]') && document.body.innerText.includes('OSR Harness') && document.querySelector('[data-testid="agent-tab-takeover"]'))`,
        ),
      ),
    )
    assert(popoverShown, 'Layer 4 AgentTabsDialog 气泡未渲染客户端标签组与显式接管按钮')
    const vpAfterPopover = (await exec(
      `Math.round(document.querySelector('.shell-page-viewport')?.getBoundingClientRect().height ?? 0)`,
    )) as number
    assert(
      vpBeforePopover === vpAfterPopover,
      `Agent 气泡开关不应引起视口高度抖动：before=${vpBeforePopover} after=${vpAfterPopover}`,
    )
    // 关闭 Agent 气泡，恢复干净状态继续后续用例
    await exec(`document.querySelector('[data-testid="agent-tabs-button"]')?.click()`)
    await waitFor(() => !snapshot().window.surfaces.some((s) => s.content.key === 'popover:agent-tabs'))

    // 1b) page_navigate：自有标签可导航；人的标签未借出必须拒绝（nav_go 已归人）
    const ownNavigate = await mcp.request('tools/call', {
      name: 'page_navigate',
      arguments: { tabId: clientTabId, url: `${fixture.url}/second?nav=1` },
    })
    const ownNavigateResult = ownNavigate['result'] as { content: Array<{ text: string }>; isError: boolean }
    assert(ownNavigateResult.isError === false, '客户端对自有标签的 page_navigate 被拒绝')
    const denyNavigate = await mcp.request('tools/call', {
      name: 'page_navigate',
      arguments: { tabId: homeTab.tabId, url: `${fixture.url}/login` },
    })
    const denyNavigateResult = denyNavigate['result'] as { content: Array<{ text: string }>; isError: boolean }
    assert(denyNavigateResult.isError === true, '客户端导航人的标签未被拒绝（NOT_LENT）')
    const denyText = denyNavigateResult.content[0]?.text ?? ''
    assert(denyText.includes('NOT_LENT'), `人的标签导航应以 NOT_LENT 拒绝，实际：${denyText}`)

    // 2) tab_list 对客户端可见自己的标签
    const listResponse = await mcp.request('tools/call', {
      name: 'tab_list',
      arguments: { sessionId },
    })
    const listResult = listResponse['result'] as { content: Array<{ text: string }> }
    const listPayload = JSON.parse(listResult.content[0]?.text ?? '{}') as {
      ok: boolean
      data?: { tabs: Array<{ tabId: string }> }
    }
    assert(listPayload.data?.tabs.some((tab) => tab.tabId === clientTabId) === true, 'tab_list 未包含客户端自有标签')

    // 3) 归属守卫（tab-model §2 / decisions/0035）：客户端不能动人标签的结构，
    //    标签条结构类工具对客户端物理不存在
    const humanTabId = snapshot().window.activeTabId
    assert(typeof humanTabId === 'string', '没有激活的人标签')
    const humanTabStillThere = snapshot().window.tabs.find((tab) => tab.tabId === humanTabId)
    assert(humanTabStillThere !== undefined, '人的标签在守卫测试前已消失')

    const pinAttempt = await mcp.request('tools/call', {
      name: 'tab_togglePin',
      arguments: { tabId: humanTabId },
    })
    const pinAttemptResult = pinAttempt['result'] as { content: Array<{ text: string }>; isError: boolean }
    const pinAttemptPayload = JSON.parse(pinAttemptResult.content[0]?.text ?? '{}') as {
      ok: boolean
      error?: { code: string }
    }
    assert(pinAttemptResult.isError === true, '固定人的标签应被拒绝')
    assert(
      pinAttemptPayload.error?.code === 'GRANT_DENIED',
      `human-only 工具应返回 GRANT_DENIED，实际 ${String(pinAttemptPayload.error?.code)}`,
    )

    const closeAttempt = await mcp.request('tools/call', {
      name: 'tab_close',
      arguments: { tabId: humanTabId },
    })
    const closeAttemptResult = closeAttempt['result'] as { content: Array<{ text: string }>; isError: boolean }
    const closeAttemptPayload = JSON.parse(closeAttemptResult.content[0]?.text ?? '{}') as {
      ok: boolean
      error?: { code: string }
    }
    assert(closeAttemptResult.isError === true, '关闭未借出的人标签应被拒绝')
    assert(
      closeAttemptPayload.error?.code === 'NOT_LENT',
      `期望 NOT_LENT，实际 ${String(closeAttemptPayload.error?.code)}`,
    )
    assert(
      snapshot().window.tabs.some((tab) => tab.tabId === humanTabId),
      '被拒绝的关闭调用仍然关掉了人的标签',
    )

    const toolListResponse = await mcp.request('tools/list', {})
    const toolListResult = toolListResponse['result'] as { tools: Array<{ name: string }> }
    for (const forbidden of [
      'tab_togglePin',
      'tab_toggleMute',
      'tab_reorder',
      'tab_closeOthers',
      'tab_activateIndex',
      'tab_cycle',
      'tab_showMenu',
      'tab_restoreRecentlyClosed',
    ]) {
      assert(
        !toolListResult.tools.some((tool) => tool.name === forbidden),
        `标签条结构工具不应出现在客户端工具面：${forbidden}`,
      )
    }

    // 4) 页面截图：默认遮罩敏感元素（人标签的密码框）；无头环境没有 display surface，跳过。
    await mcp.request('tools/call', { name: 'page_snapshot', arguments: { tabId: humanTabId } })
    if (!HEADLESS) {
      const shotResponse = await mcp.request('tools/call', {
        name: 'page_screenshot',
        arguments: { tabId: humanTabId },
      })
      const shotResult = shotResponse['result'] as {
        content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>
        isError: boolean
      }
      const shotPayload = JSON.parse(shotResult.content[0]?.text ?? '{}') as {
        ok: boolean
        data?: { base64?: string; masked: boolean; maskedCount: number; width: number }
      }
      const imageBlock = shotResult.content[1]
      assert(shotResult.isError === false && shotPayload.ok, '截图调用失败')
      assert(shotPayload.data?.base64 === undefined, '截图文本元数据不应重复内联大体积 base64')
      assert(
        imageBlock?.type === 'image' && imageBlock.mimeType === 'image/png' && (imageBlock.data?.length ?? 0) > 1_000,
        '截图未返回标准 MCP image 内容块或数据过小',
      )
      assert(shotPayload.data?.masked === true, '截图未标记遮罩')
      assert((shotPayload.data?.maskedCount ?? 0) >= 1, '截图未遮罩敏感元素矩形')
    }

    // 5) 人接管后台标签 -> 同身份新开人的标签处理该页面
    const takeover = await invokeOk<{ ok: true; newTabId: string | null }>('tab_takeOver', {
      tabId: clientTabId,
    })
    assert(takeover.newTabId !== null, '接管后台标签未生成人的处理标签')
    const humanShown = await waitFor(() => snapshot().window.tabs.some((tab) => tab.tabId === takeover.newTabId))
    assert(humanShown, '接管生成的人标签未出现')
    await invokeOk('tab_close', { tabId: takeover.newTabId ?? '' })
    mcp.close()
  })

  // 31. 借出断连：suspended 宽限与重连恢复
  await record('lend.disconnect-resume', async () => {
    const sessionId = snapshot().window.activeSessionId
    assert(typeof sessionId === 'string', '没有活跃身份')
    let homeTab = snapshot().window.tabs.find((tab) => tab.url.includes('localhost'))
    if (homeTab === undefined) {
      await invokeOk('nav_go', { input: `${fixture.url}/` })
      await waitFor(() => snapshot().window.tabs.some((tab) => tab.title.includes(FIXTURE_HOME_TITLE)))
      homeTab = snapshot().window.tabs.find((tab) => tab.url.includes('localhost'))
    }
    assert(homeTab !== undefined, '找不到夹具页人的标签')
    if (homeTab.active !== true) await invokeOk('tab_activate', { tabId: homeTab.tabId })
    const created = deps.control.pairing.create({
      displayName: 'Lend Disconnect Harness',
      harnessKind: 'generic',
    })
    deps.control.grants.createFromTemplate({
      clientId: created.pairing.clientId,
      template: 'readonly',
      sessions: [sessionId],
      origins: 'all',
    })
    const mcp1 = await connectMcpClient(created.token)
    await mcp1.request('initialize', {
      protocolVersion: E2E_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'disconnect-e2e' },
    })
    await mcp1.request('tools/call', {
      name: 'tab_requestLend',
      arguments: { tabId: homeTab.tabId, reason: '断连宽限测试' },
    })
    await invokeOk('tab_approveLend', { tabId: homeTab.tabId })
    const active = await waitFor(
      () => snapshot().window.tabs.find((tab) => tab.tabId === homeTab.tabId)?.lendStatus === 'active',
    )
    assert(active, '批准后未进入 active')
    mcp1.close()
    const suspended = await waitFor(
      () => snapshot().window.tabs.find((tab) => tab.tabId === homeTab.tabId)?.lendStatus === 'suspended',
      10_000,
    )
    assert(suspended, '断连后借出未转 suspended')
    await sleep(200)
    const mcp2 = await connectMcpClient(created.token)
    await mcp2.request('initialize', {
      protocolVersion: E2E_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'disconnect-e2e' },
    })
    const resumed = await waitFor(
      () => snapshot().window.tabs.find((tab) => tab.tabId === homeTab.tabId)?.lendStatus === 'active',
      10_000,
    )
    assert(resumed, '重连后借出未恢复 active')
    mcp2.close()
    await invokeOk('tab_reclaim', { tabId: homeTab.tabId })
    await waitFor(() => snapshot().window.tabs.find((tab) => tab.tabId === homeTab.tabId)?.lendStatus === undefined)
  })

  // 32. 退出前固定 / 静音当前标签（phase 2 校验跨重启恢复）
  await record('tabs.pin-mute-before-exit', async () => {
    const active = snapshot().window.tabs.find((tab) => tab.active)
    assert(active !== undefined, '没有激活标签')
    if (active.pinned !== true) await invokeOk('tab_togglePin', { tabId: active.tabId })
    if (active.muted !== true) await invokeOk('tab_toggleMute', { tabId: active.tabId })
    const applied = await waitFor(() => {
      const tab = snapshot().window.tabs.find((item) => item.tabId === active.tabId)
      return tab?.pinned === true && tab?.muted === true
    })
    assert(applied, '退出前固定 / 静音未生效')
  })

  // 33. 受控标签原生 UI 策略：window.open deny / 全屏拒绝 / 文件选择器转人工 / 指针锁拒绝
  //     JS 对话框（alert/confirm/prompt）自动 dismiss 已改为 `cdp-session.test.ts` 单测覆盖：
  //     真机自测里触发 alert 会在人的桌面上闪原生对话框，不值得用打扰换这条断言。
  await record('controlled-ui.policy', async () => {
    const sessionId = snapshot().window.activeSessionId
    assert(typeof sessionId === 'string', '没有活跃身份')
    const created = deps.control.pairing.create({
      displayName: 'Controlled UI Harness',
      harnessKind: 'generic',
    })
    deps.control.grants.createFromTemplate({
      clientId: created.pairing.clientId,
      template: 'autobrowse',
      sessions: [sessionId],
      origins: 'all',
    })
    const mcp = await connectMcpClient(created.token)
    await mcp.request('initialize', {
      protocolVersion: E2E_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'controlled-ui-e2e' },
    })
    const openResp = await mcp.request('tools/call', {
      name: 'tab_open',
      arguments: { sessionId, url: `${fixture.url}/dialog`, render: 'background' },
    })
    const openPayload = JSON.parse(
      (openResp['result'] as { content: Array<{ text: string }> }).content[0]?.text ?? '{}',
    ) as { ok: boolean; data?: { tabId: string } }
    const tabId = openPayload.data?.tabId
    assert(typeof tabId === 'string', '后台标签创建失败')
    await waitFor(() =>
      snapshot().window.agentTabs.some(
        (tab) => tab.tabId === tabId && tab.title.includes('E2E 原生 UI 页') && !tab.loading,
      ),
    )
    let nodes: {
      ok: boolean
      data?: { nodes: Array<{ ref: string; name: string; tag: string; role: string }> }
      error?: { code: string; message: string }
    } = { ok: false }
    await waitFor(async () => {
      const snapResp = await mcp.request('tools/call', {
        name: 'page_snapshot',
        arguments: { tabId },
      })
      const snapResultPayload = snapResp['result'] as {
        content: Array<{ text: string }>
        isError: boolean
      }
      const snapText = snapResultPayload.content[0]?.text ?? '{}'
      nodes = JSON.parse(snapText) as typeof nodes
      return Boolean(nodes.data?.nodes.some((item) => item.name.includes('打开新窗口')))
    })
    assert(Array.isArray(nodes.data?.nodes) && (nodes.data?.nodes.length ?? 0) > 0, '后台标签快照未加载出页面按钮')
    const findRef = (text: string): string => {
      const node = nodes.data?.nodes.find((item) => item.name.includes(text))
      assert(node !== undefined, `找不到按钮：${text}`)
      return node.ref
    }
    const openRef = findRef('打开新窗口')
    const fullscreenRef = findRef('请求全屏')
    const beforeWindowCount = deps.harness.windowManager.listWindowIds().length

    await mcp.request('tools/call', {
      name: 'page_act',
      arguments: { tabId, kind: 'click', ref: openRef },
    })
    const openDenied = await waitFor(() => deps.harness.auditTypes().includes('window_open_denied'))
    assert(openDenied, 'window.open 未被 deny')
    assert(
      deps.harness.windowManager.listWindowIds().length === beforeWindowCount,
      '受控标签的 window.open 不应创建 Electron 子窗口',
    )

    const geometryBefore = deps.harness.windowManager
      .windowHandleFor(deps.harness.windowManager.focusedWindowId() ?? '')
      ?.getBounds()
    await mcp.request('tools/call', {
      name: 'page_act',
      arguments: { tabId, kind: 'click', ref: fullscreenRef },
    })
    await sleep(400)
    const fullscreenActive = (await deps.harness.evaluateInTab(tabId, 'document.fullscreenElement !== null')) as boolean
    assert(fullscreenActive === false, '受控后台标签不应进入全屏')
    const geometryAfter = deps.harness.windowManager
      .windowHandleFor(deps.harness.windowManager.focusedWindowId() ?? '')
      ?.getBounds()
    assert(JSON.stringify(geometryBefore) === JSON.stringify(geometryAfter), '全屏请求不应改变窗口几何')

    // 文件选择器：CDP 拦截转「在此处理」，不弹出无人值守文件框
    const snapAgain = await mcp.request('tools/call', {
      name: 'page_snapshot',
      arguments: { tabId },
    })
    const snapAgainPayload = JSON.parse(
      (snapAgain['result'] as { content: Array<{ text: string }> }).content[0]?.text ?? '{}',
    ) as { data?: { nodes: Array<{ ref: string; name: string; tag: string }> } }
    const fileInputRef = snapAgainPayload.data?.nodes.find(
      (node) => node.tag === 'input' && node.name.includes('选择文件'),
    )
    assert(fileInputRef !== undefined, '找不到文件选择器输入框')
    await mcp.request('tools/call', {
      name: 'page_act',
      arguments: { tabId, kind: 'click', ref: fileInputRef.ref },
    })
    const fileChooserNeedsHuman = await waitFor(() =>
      deps.harness.sessionHost
        .listNeedsHuman()
        .items.some((item) => item.tabId === tabId && item.reason === 'file_chooser'),
    )
    assert(fileChooserNeedsHuman, '文件选择器未转「在此处理」')

    // 指针锁：权限默认全拒，页面不得取得 pointerLock
    const pointerLockRef = await mcp.request('tools/call', {
      name: 'page_snapshot',
      arguments: { tabId },
    })
    const pointerLockPayload = JSON.parse(
      (pointerLockRef['result'] as { content: Array<{ text: string }> }).content[0]?.text ?? '{}',
    ) as { data?: { nodes: Array<{ ref: string; name: string }> } }
    const pointerButton = pointerLockPayload.data?.nodes.find((node) => node.name.includes('请求指针锁'))
    assert(pointerButton !== undefined, '找不到指针锁按钮')
    await mcp.request('tools/call', {
      name: 'page_act',
      arguments: { tabId, kind: 'click', ref: pointerButton.ref },
    })
    await sleep(300)
    const pointerLocked = (await deps.harness.evaluateInTab(tabId, 'document.pointerLockElement !== null')) as boolean
    assert(pointerLocked === false, '受控标签不应取得指针锁')
    mcp.close()
  })

  // 34. 「在此处理」：后台标签落到登录页 -> 收件箱 -> 同身份新开人的标签
  await record('needs-human.flow', async () => {
    const sessionId = snapshot().window.activeSessionId
    assert(typeof sessionId === 'string', '没有活跃身份')
    const created = deps.control.pairing.create({
      displayName: 'Needs Human Harness',
      harnessKind: 'generic',
    })
    deps.control.grants.createFromTemplate({
      clientId: created.pairing.clientId,
      template: 'autobrowse',
      sessions: [sessionId],
      origins: 'all',
    })
    const mcp = await connectMcpClient(created.token)
    await mcp.request('initialize', {
      protocolVersion: E2E_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'needs-human-e2e' },
    })
    const openResp = await mcp.request('tools/call', {
      name: 'tab_open',
      arguments: {
        sessionId,
        url: `${fixture.url}/login?from=e2e`,
        render: 'background',
      },
    })
    const openPayload = JSON.parse(
      (openResp['result'] as { content: Array<{ text: string }> }).content[0]?.text ?? '{}',
    ) as { ok: boolean; data?: { tabId: string } }
    const tabId = openPayload.data?.tabId
    assert(typeof tabId === 'string', '后台标签创建失败')
    const listed = await waitFor(() => {
      const items = deps.harness.sessionHost.listNeedsHuman().items
      return items.some((item) => item.tabId === tabId && item.reason === 'login')
    })
    assert(listed, '登录页后台标签未进入 needsHuman 列表')
    await waitFor(async () => Boolean(await exec(`Boolean(document.querySelector('[data-testid="inbox-button"]'))`)))
    await exec(`document.querySelector('[data-testid="inbox-button"]')?.click()`)
    const itemShown = await waitFor(async () =>
      Boolean(await execOverlay(`Boolean(document.querySelector('[data-testid="needs-human-item"]'))`)),
    )
    assert(itemShown, '收件箱未显示需人工处理项')
    const handleResult = await invoke('needsHuman_handle', { tabId })
    await execOverlay(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))`)
    assert(handleResult.ok, `needsHuman_handle 调用失败：${JSON.stringify(handleResult)}`)
    const handled = await waitFor(() => snapshot().window.tabs.some((tab) => tab.url.includes('/login?from=e2e')))
    assert(
      handled,
      `「在此处理」未在同身份新开人的标签（tabs=${snapshot()
        .window.tabs.map((tab) => tab.url)
        .join(' | ')}; needs=${deps.harness.sessionHost
        .listNeedsHuman()
        .items.map((item) => `${item.tabId}:${item.url}`)
        .join(' | ')}）`,
    )
    const handledTab = snapshot().window.tabs.find((tab) => tab.url.includes('/login?from=e2e'))
    if (handledTab !== undefined) await invokeOk('tab_close', { tabId: handledTab.tabId })
    mcp.close()
  })

  // 35. 后台标签只读镜像（24fps 单槽位帧推送）
  await record('mirror.frames', async () => {
    const sessionId = snapshot().window.activeSessionId
    assert(typeof sessionId === 'string', '没有活跃身份')
    const created = deps.control.pairing.create({
      displayName: 'Mirror Harness',
      harnessKind: 'generic',
    })
    deps.control.grants.createFromTemplate({
      clientId: created.pairing.clientId,
      template: 'autobrowse',
      sessions: [sessionId],
      origins: 'all',
    })
    const mcp = await connectMcpClient(created.token)
    await mcp.request('initialize', {
      protocolVersion: E2E_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'mirror-e2e' },
    })
    const openResp = await mcp.request('tools/call', {
      name: 'tab_open',
      arguments: { sessionId, url: `${fixture.url}/mirror`, render: 'background' },
    })
    const openPayload = JSON.parse(
      (openResp['result'] as { content: Array<{ text: string }> }).content[0]?.text ?? '{}',
    ) as { ok: boolean; data?: { tabId: string } }
    const tabId = openPayload.data?.tabId
    assert(typeof tabId === 'string', '后台标签创建失败')
    await waitFor(() =>
      snapshot().window.agentTabs.some((tab) => tab.tabId === tabId && tab.title.includes('E2E 镜像页')),
    )
    const framesBefore = deps.harness.sessionHost.mirrorFrameTotal()
    try {
      await invokeOk('tab_startMirror', { tabId })
      const streaming = await waitFor(() => deps.harness.sessionHost.mirrorFrameTotal() > framesBefore, 20_000)
      assert(streaming, '开启镜像后未收到任何帧')
      assert(snapshot().window.mirroringTabId === tabId, '快照未标记正在镜像的标签')
      const overlayShown = await waitFor(async () =>
        Boolean(await exec(`Boolean(document.querySelector('[data-testid="mirror-overlay"]'))`)),
      )
      assert(overlayShown, '壳层未渲染镜像覆盖层')
      await invokeOk('tab_stopMirror', {})
      const stopped = await waitFor(() => snapshot().window.mirroringTabId === null)
      assert(stopped, '停止镜像后状态未复位')
    } finally {
      if (snapshot().window.mirroringTabId !== null) {
        await invoke('tab_stopMirror', {}).catch(() => {})
      }
      mcp.close()
    }
  })
}

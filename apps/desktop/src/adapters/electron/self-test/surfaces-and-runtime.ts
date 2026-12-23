/**
 * Layer 4 浮层与非模态收件箱几何、沙箱与惰性通知平面、焦点栈与 Esc、穿透气泡收回、激活宽限、渲染器崩溃存活、无窗后台标签与跨窗身份存活自测。
 */
import { readSandboxFlag } from '../window-host'
import { FIXTURE_SECOND_TITLE } from './fixture-server'
import { assert, E2E_PROTOCOL_VERSION, overlayWebContents, parseMcpTool, waitFor } from './helpers'
import type { Phase1SelfTestContext } from './types'

export async function runSurfacesAndRuntimeSuite(ctx: Phase1SelfTestContext): Promise<void> {
  const {
    deps,
    fixture,
    record,
    focusWindowForReclaim,
    invokeOk,
    exec,
    execOverlay,
    execNotice,
    snapshot,
    connectMcpClient,
  } = ctx

  // 46. 真 Layer 4 浮层（锚定 Popover + 右上精确几何非模态 FloatingPanel，底下网页全程不黑屏）
  await record('layout.layer4-popover-and-nonmodal', async () => {
    const windowId = deps.harness.windowManager.focusedWindowId()
    assert(windowId !== null, '没有活动窗口')
    const window = deps.harness.windowManager.windowHandleFor(windowId)
    assert(window !== null, '窗口不存在')

    // 1) 点击地址栏书签图标 -> 打开锚定 Popover，网页 Layer 1 保持非零实时可见
    await exec(`document.querySelector('[data-testid="address-bookmarks-button"]')?.click()`)
    const popoverShown = await waitFor(async () =>
      Boolean(await execOverlay(`Boolean(document.querySelector('[data-testid="bookmarks-popover"]'))`)),
    )
    assert(
      popoverShown,
      `点击地址栏书签按钮未在 Layer 4 打开书签气泡（viewMode=${JSON.stringify(snapshot().window.viewMode)}，` +
        `surfaces=${JSON.stringify(snapshot().window.surfaces.map((item) => item.content.key))}，` +
        `hasButton=${String(await exec(`Boolean(document.querySelector('[data-testid="address-bookmarks-button"]'))`))}）`,
    )
    const childrenDuringPopover = window.contentView.children ?? []
    assert(childrenDuringPopover.length >= 3, '视图树应至少含 chrome + page + overlay')
    const overlayDuringPopover = deps.harness.windowManager.surfacePlaneBoundsFor(windowId)
    assert(
      overlayDuringPopover !== null &&
        !(
          overlayDuringPopover.x <= 0 &&
          overlayDuringPopover.y <= 0 &&
          overlayDuringPopover.width >= 200 &&
          overlayDuringPopover.height >= 40
        ),
      `锚定气泡不应铺满遮挡顶部 chrome 带：${JSON.stringify(overlayDuringPopover)}`,
    )
    const pageLayer = childrenDuringPopover.find((child, idx) => {
      const b = child.getBounds()
      return idx > 0 && idx < childrenDuringPopover.length - 1 && b.width > 0 && b.height > 0 && b.y > 0
    })
    assert(pageLayer !== undefined, '打开浮层气泡期间底层网页平面被错误隐藏为 0x0')
    assert((deps.harness.windowManager.surfacePlaneBoundsFor(windowId)?.width ?? 0) > 0, '浮层平面未激活几何')

    await invokeOk('ui_closeSurface', {})
    await waitFor(() => (deps.harness.windowManager.surfacePlaneBoundsFor(windowId)?.width ?? -1) === 0)
    // 2) 打开非模态收件箱悬浮窗 -> 浮层平面精确收缩至右上卡片矩形，不覆盖整窗网页
    await invokeOk('ui_openSurface', {
      surface: { band: 'float', geometry: { kind: 'floating' }, content: { key: 'inbox' } },
    })
    const floatingShown = await waitFor(async () =>
      Boolean(await execOverlay(`Boolean(document.querySelector('[data-testid="inbox-panel"]'))`)),
    )
    assert(floatingShown, 'Layer 4 非模态收件箱悬浮窗未渲染')
    const overlayBounds = deps.harness.windowManager.surfacePlaneBoundsFor(windowId) ?? undefined
    const windowBounds = window.getBounds()
    assert(
      overlayBounds !== undefined &&
        overlayBounds.width > 0 &&
        overlayBounds.width <= 440 &&
        overlayBounds.width < windowBounds.width,
      `非模态收件箱 Layer 4 几何未精确收缩到面板卡片：${JSON.stringify(overlayBounds)}`,
    )
    assert((pageLayer?.getBounds().width ?? 0) > 0, '非模态收件箱打开期间底层网页 Layer 1 被错误隐藏')
    await invokeOk('ui_closeSurface', {})
    await waitFor(() => (deps.harness.windowManager.surfacePlaneBoundsFor(windowId)?.width ?? -1) === 0)
  })

  await record('runtime.sandbox-and-lazy-notice', async () => {
    const originalSessionId = snapshot().window.activeSessionId
    assert(typeof originalSessionId === 'string', '没有活跃身份')
    const extra = await invokeOk<{ sessionId: string }>('session_create', { name: '惰性通知窗' })
    await invokeOk('session_switch', { sessionId: originalSessionId })
    const created = await invokeOk<{ windowId: string }>('app_newWindow', { sessionId: extra.sessionId })
    assert(created.windowId !== deps.harness.windowManager.focusedWindowId(), '应新开独立窗口而不是复用当前窗')
    const flags = deps.harness.windowManager.sandboxFlagsFor(created.windowId)
    assert(flags !== null, '缺少沙箱标志')
    assert(flags.chrome === true && flags.overlay === true, `特权视图未开 sandbox：${JSON.stringify(flags)}`)
    const chromeContents = deps.harness.windowManager.shellWebContentsFor(created.windowId)
    const overlayContents = deps.harness.windowManager.overlayWebContentsFor(created.windowId)
    assert(
      chromeContents !== null &&
        overlayContents !== null &&
        readSandboxFlag(chromeContents) &&
        readSandboxFlag(overlayContents),
      'getLastWebPreferences().sandbox 不为 true',
    )
    assert(
      deps.harness.windowManager.noticeWebContentsFor(created.windowId) === null,
      '无提示窗口不应实例化 noticeView',
    )
    await deps.controlGate.execute({
      caller: { kind: 'human', windowId: created.windowId, viewKind: 'chrome' },
      capabilityId: 'notice_raise',
      rawInput: { severity: 'info', message: '惰性通知首帧' },
    })
    const createdNotice = await waitFor(
      () => deps.harness.windowManager.noticeWebContentsFor(created.windowId) !== null,
    )
    assert(createdNotice, '首次 notice_raise 后未实例化 noticeView')
    const after = deps.harness.windowManager.sandboxFlagsFor(created.windowId)
    assert(after?.notice === true, 'noticeView 未开 sandbox')
    const projection = deps.harness.windowManager.noticeProjectionFor(created.windowId)
    assert(
      projection !== null && projection.notices.some((item) => item.message === '惰性通知首帧'),
      'welcome 投影未含首条提示',
    )
    await deps.harness.closeWindow(created.windowId)
  })

  await record('runtime.focus-stack-and-esc', async () => {
    const windowId = deps.harness.windowManager.focusedWindowId()
    assert(windowId !== null, '没有活动窗口')
    const shell = deps.harness.windowManager.shellWebContentsFor(windowId)
    assert(shell !== null, '缺少 chrome webContents')
    shell.focus()
    deps.harness.windowManager.sendUiCommand(windowId, { type: 'focus-address-bar' })
    await invokeOk('ui_openSurface', { surface: { band: 'modal', content: { key: 'identity-switcher' } } })
    const stacked = await waitFor(() => {
      const stack = deps.harness.windowManager.focusStackFor(windowId)
      return Boolean(stack?.some((owner) => typeof owner === 'object'))
    })
    assert(stacked, '模态身份切换器未压入焦点栈')
    const switcherText = (await execOverlay(
      `document.querySelector('[data-testid="identity-switcher-modal"]')?.innerText ?? ''`,
    )) as string
    assert(switcherText.includes('切换身份'), `身份切换器未渲染：${switcherText}`)
    assert(switcherText.includes('默认'), `身份切换器未拿到会话列表：${switcherText}`)
    await invokeOk('ui_closeSurface', {})
    const restored = await waitFor(() => {
      const stack = deps.harness.windowManager.focusStackFor(windowId) ?? []
      return stack[stack.length - 1] === 'chrome'
    })
    assert(
      restored,
      `关闭模态后焦点应归还 chrome，实际 ${JSON.stringify(deps.harness.windowManager.focusStackFor(windowId))}`,
    )

    await exec(`document.querySelector('[data-testid="address-bookmarks-button"]')?.click()`)
    const popoverShown = await waitFor(async () =>
      Boolean(await execOverlay(`Boolean(document.querySelector('[data-testid="bookmarks-popover"]'))`)),
    )
    assert(popoverShown, '书签气泡未打开')
    const page = deps.harness.windowManager.pageWebContentsFor(windowId)
    const target = (page?.isFocused() === true ? page : shell) ?? shell
    target.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' })
    const bubbleClosed = await waitFor(async () =>
      Boolean(await execOverlay(`!document.querySelector('[data-testid="bookmarks-popover"]')`)),
    )
    assert(bubbleClosed, '向当前焦点 webContents 发送 Escape 后书签气泡未关闭')
  })

  await record('runtime.unbound-security-inbox', async () => {
    const originalSessionId = snapshot().window.activeSessionId
    assert(typeof originalSessionId === 'string', '没有活跃身份')
    const extra = await invokeOk<{ sessionId: string }>('session_create', { name: '收件箱安全决定' })
    await invokeOk('session_switch', { sessionId: originalSessionId })
    const created = await invokeOk<{ windowId: string }>('app_newWindow', { sessionId: extra.sessionId })
    const pending = await deps.controlGate.execute({
      caller: { kind: 'human', windowId: created.windowId, viewKind: 'chrome' },
      capabilityId: 'session_delete',
      rawInput: { sessionId: extra.sessionId },
    })
    assert(pending.ok, `窗口 2 删除身份失败：${JSON.stringify(pending)}`)
    const decisionId = pending.ok ? (pending.data as { decisionId?: string }).decisionId : undefined
    assert(typeof decisionId === 'string', '删除身份未返回 decisionId')
    await deps.harness.closeWindow(created.windowId)
    const counted = await waitFor(() => snapshot().window.inboxCount >= 1)
    assert(counted, '关窗后全局收件箱未计入未决安全决定')
    const listed = await invokeOk<{ decisions: Array<{ decisionId: string }> }>('decision_listPending', {})
    assert(
      listed.decisions.some((item) => item.decisionId === decisionId),
      'decision_listPending 未见该未决决定',
    )
    await invokeOk('ui_resolveDecision', { decisionId, actionId: 'cancel' })
    const remaining = await invokeOk<{ decisions: Array<{ decisionId: string }> }>('decision_listPending', {})
    assert(!remaining.decisions.some((item) => item.decisionId === decisionId), '窗口 1 解析后该决定仍在全局收件箱')
  })

  await record('runtime.notice-viewkind-denied', async () => {
    const windowId = deps.harness.windowManager.focusedWindowId()
    assert(windowId !== null, '没有活动窗口')
    const raised = await invokeOk<{ noticeId: string }>('notice_raise', {
      severity: 'info',
      message: '越权拦截夹具',
    })
    const denied = await deps.controlGate.execute({
      caller: { kind: 'human', windowId, viewKind: 'notice' },
      capabilityId: 'tab_close',
      rawInput: { tabId: snapshot().window.activeTabId },
    })
    assert(
      !denied.ok && denied.error?.code === 'GRANT_DENIED',
      `notice 越权应 GRANT_DENIED，实际 ${JSON.stringify(denied)}`,
    )
    const auditDenied = deps.auditLog
      .readAll()
      .some((line) => line.capability === 'tab_close' && line.resultCode === 'GRANT_DENIED')
    assert(auditDenied, 'notice 越权未写拒绝审计')
    const fromRenderer = (await execNotice(
      `window.ginko.invoke('tab_close', ${JSON.stringify({ tabId: snapshot().window.activeTabId })})`,
    )) as { ok?: boolean; error?: { code?: string } }
    assert(fromRenderer?.ok === false && fromRenderer.error?.code === 'GRANT_DENIED', 'notice preload 第一层未拦截')
    await invokeOk('notice_dismiss', { noticeId: raised.noticeId })
  })

  await record('runtime.notice-projection-size', async () => {
    const sessionId = snapshot().window.activeSessionId
    assert(typeof sessionId === 'string', '没有活跃身份')
    const pairing = deps.control.pairing.create({ displayName: 'Notice Size', harnessKind: 'generic' })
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
      clientInfo: { name: 'notice-size' },
    })
    for (let index = 0; index < 8; index += 1) {
      await mcp.request('tools/call', {
        name: 'tab_open',
        arguments: { sessionId, url: `${fixture.url}/second`, render: 'background' },
      })
    }
    const windowId = deps.harness.windowManager.focusedWindowId()
    assert(windowId !== null, '没有活动窗口')
    await invokeOk('notice_raise', { severity: 'info', message: '体积夹具' })
    const projection = deps.harness.windowManager.noticeProjectionFor(windowId)
    assert(projection !== null, '缺少 NoticeProjection')
    const encoded = JSON.stringify(projection)
    assert(!encoded.includes('"tabs"'), 'NoticeProjection 不得含标签数组')
    assert(!('window' in projection), 'NoticeProjection 不得含窗口快照')
    const first = encoded.length
    await mcp.request('tools/call', {
      name: 'tab_open',
      arguments: { sessionId, url: `${fixture.url}/second`, render: 'background' },
    })
    const again = JSON.stringify(deps.harness.windowManager.noticeProjectionFor(windowId))
    assert(Math.abs((again?.length ?? 0) - first) < 80, '后台标签增加后 NoticeProjection 体积应恒定')
    mcp.close()
    await deps.harness.closeAllClientTabs()
  })

  await record('runtime.catcher-reclaim-through-bubble', async () => {
    const sessionId = snapshot().window.activeSessionId
    assert(typeof sessionId === 'string', '没有活跃身份')
    const windowId = deps.harness.windowManager.focusedWindowId()
    assert(windowId !== null, '没有活动窗口')
    const activeTabId = snapshot().window.activeTabId
    assert(typeof activeTabId === 'string', '没有激活标签')
    const pairing = deps.control.pairing.create({ displayName: 'Catcher Reclaim', harnessKind: 'generic' })
    const clientId = pairing.pairing.clientId
    deps.control.grants.createFromTemplate({
      clientId,
      template: 'readonly',
      sessions: [sessionId],
      origins: 'all',
    })
    const mcp = await connectMcpClient(pairing.token)
    await mcp.request('initialize', {
      protocolVersion: E2E_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'catcher' },
    })
    await mcp.request('tools/call', {
      name: 'tab_requestLend',
      arguments: { tabId: activeTabId, reason: 'catcher' },
    })
    await invokeOk('tab_approveLend', { tabId: activeTabId })
    await waitFor(() => snapshot().window.tabs.find((tab) => tab.tabId === activeTabId)?.lendStatus === 'active')
    assert(deps.harness.windowManager.shieldWebContentsFor(windowId) !== null, '借出后应挂 shield')
    const shieldWebContents = deps.harness.windowManager.shieldWebContentsFor(windowId)
    assert(shieldWebContents !== null, '借出后应挂 shield')
    const capsuleShown = await waitFor(async () =>
      Boolean(
        await shieldWebContents.executeJavaScript(
          `Boolean(document.querySelector('[data-testid="shield-capsule"]'))`,
          true,
        ),
      ),
    )
    assert(capsuleShown, '受控页缺少 shield 顶部胶囊')
    const capsuleText = (await shieldWebContents.executeJavaScript(
      `document.querySelector('[data-testid="shield-capsule"]')?.innerText ?? ''`,
      true,
    )) as string
    assert(capsuleText.includes('正在操作此页'), `胶囊文案缺少受控短语：${capsuleText}`)
    assert(
      !(await exec(`Boolean(document.querySelector('[data-testid="lend-banner"]'))`)) as boolean,
      'LendBanner 应已删除',
    )
    const sandbox = deps.harness.windowManager.sandboxFlagsFor(windowId)
    assert(sandbox?.shield === true, 'shield 未开 sandbox')
    await exec(`document.querySelector('[data-testid="address-bookmarks-button"]')?.click()`)
    const popoverShown = await waitFor(async () =>
      Boolean(await execOverlay(`Boolean(document.querySelector('[data-testid="bookmarks-popover"]'))`)),
    )
    assert(popoverShown, '书签气泡未打开')
    const reclaimIntentsBefore = deps.auditLog
      .readAll()
      .filter((line) => line.capability === 'tab_reclaim' && line.phase === 'intent').length
    await focusWindowForReclaim(windowId)
    await execOverlay(
      `document.querySelector('[data-testid="overlay-catcher"]')?.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))`,
    )
    const bubbleClosed = await waitFor(async () =>
      Boolean(await execOverlay(`!document.querySelector('[data-testid="bookmarks-popover"]')`)),
    )
    assert(bubbleClosed, 'catcher 单击后气泡未关闭')
    const reclaimed = await waitFor(() => {
      const tab = snapshot().window.tabs.find((item) => item.tabId === activeTabId)
      return tab?.lendStatus === undefined
    })
    assert(reclaimed, 'catcher 单击后借出未收回')
    deps.control.grants.createFromTemplate({
      clientId,
      template: 'autobrowse',
      sessions: [sessionId],
      origins: 'all',
    })
    const act = await mcp.request('tools/call', {
      name: 'page_act',
      arguments: { tabId: activeTabId, kind: 'click', ref: 'n1' },
    })
    const actResult = act['result'] as { content: Array<{ text: string }>; isError?: boolean }
    const actPayload = JSON.parse(actResult.content[0]?.text ?? '{}') as { error?: { code?: string } }
    assert(
      actPayload.error?.code === 'LEASE_LOST' || actPayload.error?.code === 'NOT_LENT',
      `收回后 page_act 应失败，实际 ${JSON.stringify(actPayload)}`,
    )
    const reclaimIntents = deps.auditLog
      .readAll()
      .filter((line) => line.capability === 'tab_reclaim' && line.phase === 'intent')
    assert(reclaimIntents.length === reclaimIntentsBefore + 1, '一击收回应只记一条 tab_reclaim intent')
    mcp.close()
  })

  await record('lend.activation-grace', async () => {
    const sessionId = snapshot().window.activeSessionId
    assert(typeof sessionId === 'string', '没有活跃身份')
    const windowId = deps.harness.windowManager.focusedWindowId()
    assert(windowId !== null, '没有活动窗口')
    const activeTabId = snapshot().window.activeTabId
    assert(typeof activeTabId === 'string', '没有激活标签')
    const lendActive = (): boolean =>
      snapshot().window.tabs.find((tab) => tab.tabId === activeTabId)?.lendStatus === 'active'
    const reclaimCount = (): number =>
      deps.auditLog.readAll().filter((line) => line.capability === 'tab_reclaim' && line.phase === 'intent').length
    const pairing = deps.control.pairing.create({ displayName: 'Grace Harness', harnessKind: 'generic' })
    const clientId = pairing.pairing.clientId
    deps.control.grants.createFromTemplate({
      clientId,
      template: 'readonly',
      sessions: [sessionId],
      origins: 'all',
    })
    const mcp = await connectMcpClient(pairing.token)
    await mcp.request('initialize', {
      protocolVersion: E2E_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'grace' },
    })
    try {
      const requestLend = async (): Promise<void> => {
        await mcp.request('tools/call', {
          name: 'tab_requestLend',
          arguments: { tabId: activeTabId, reason: 'activation-grace' },
        })
        await invokeOk('tab_approveLend', { tabId: activeTabId })
        assert(await waitFor(lendActive), '借出未在超时内生效')
      }
      await requestLend()
      const shield = deps.harness.windowManager.shieldWebContentsFor(windowId)
      assert(shield !== null, '借出后缺少拦截层')
      const intentsBefore = reclaimCount()
      deps.harness.windowManager.setWindowFocusStateForTest(windowId, false)
      await shield.executeJavaScript(`document.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))`, true)
      const hintShown = await waitFor(async () =>
        Boolean(
          await shield.executeJavaScript(`Boolean(document.querySelector('[data-testid="shield-grace-hint"]'))`, true),
        ),
      )
      assert(hintShown, '窗口激活首击未显示提示')
      const hintText = (await shield.executeJavaScript(
        `document.querySelector('[data-testid="shield-grace-hint"]')?.textContent ?? ''`,
        true,
      )) as string
      assert(hintText.includes('操作中'), `提示文案不含固定短语：${hintText}`)
      assert(lendActive(), '窗口激活首击不应收回')
      assert(reclaimCount() === intentsBefore, '宽限提示不应写收回审计')
      await shield.executeJavaScript(`document.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))`, true)
      assert(await waitFor(() => !lendActive(), 5_000), '第二次点击未收回')
      assert(reclaimCount() === intentsBefore + 1, '真实收回应只记一条 tab_reclaim intent')

      // 失焦后的键盘输入不享受宽限：立即收回。
      await requestLend()
      const shield2 = deps.harness.windowManager.shieldWebContentsFor(windowId)
      assert(shield2 !== null, '二次借出后缺少拦截层')
      deps.harness.windowManager.setWindowFocusStateForTest(windowId, false)
      await shield2.executeJavaScript(
        `document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`,
        true,
      )
      assert(await waitFor(() => !lendActive(), 5_000), '失焦键盘输入应立即收回')
    } finally {
      mcp.close()
    }
  })

  await record('runtime.overlay-crash-keeps-decision', async () => {
    const created = await invokeOk<{ sessionId: string }>('session_create', { name: '崩溃存活夹具' })
    const pending = await invokeOk<{ pending?: boolean; decisionId?: string }>('session_delete', {
      sessionId: created.sessionId,
    })
    assert(pending.pending === true && typeof pending.decisionId === 'string', '未生成未决决定')
    const windowId = deps.harness.windowManager.focusedWindowId()
    assert(windowId !== null, '没有活动窗口')
    const overlay = overlayWebContents(windowId, deps.harness.windowManager)
    assert(overlay !== null, '找不到 overlay 渲染器')
    overlay.forcefullyCrashRenderer()
    const survived = await waitFor(() =>
      snapshot().window.decisions.some(
        (decision) => decision.decisionId === pending.decisionId && decision.state === 'pending',
      ),
    )
    assert(survived, 'overlay 崩溃后未决决定应仍在')
    await invokeOk('ui_resolveDecision', { decisionId: pending.decisionId, actionId: 'cancel' })
  })

  await record('runtime.pending-decision-for-exit', async () => {
    const created = await invokeOk<{ sessionId: string }>('session_create', { name: '退出过期夹具' })
    const pending = await invokeOk<{ pending?: boolean; decisionId?: string }>('session_delete', {
      sessionId: created.sessionId,
    })
    assert(pending.pending === true, '退出夹具未留下未决决定')
  })
  // Phase 2：无窗口身份 B 上后台标签全链路
  await record('runtime.windowless-background-tab', async () => {
    const sessionA = snapshot().window.activeSessionId
    assert(typeof sessionA === 'string', '缺少身份 A')
    const createdB = await invokeOk<{ sessionId: string }>('session_create', { name: '身份B-无窗' })
    const sessionB = createdB.sessionId
    await invokeOk('session_switch', { sessionId: sessionA })
    assert(snapshot().window.activeSessionId === sessionA, '应切回身份 A，让身份 B 无窗口')
    assert(
      !deps.harness.windowManager
        .listWindowIds()
        .some((id) => deps.harness.windowManager.snapshotFor(id).window.activeSessionId === sessionB),
      '身份 B 不应出现在任何窗口',
    )
    const pairing = deps.control.pairing.create({
      displayName: 'Windowless Harness',
      harnessKind: 'generic',
    })
    deps.control.grants.createFromTemplate({
      clientId: pairing.pairing.clientId,
      template: 'autobrowse',
      sessions: [sessionB],
      origins: 'all',
    })
    deps.control.grants.createFromTemplate({
      clientId: pairing.pairing.clientId,
      template: 'readonly',
      sessions: [sessionB],
      origins: 'all',
    })
    const mcp = await connectMcpClient(pairing.token)
    await mcp.request('initialize', {
      protocolVersion: E2E_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'windowless' },
    })
    const opened = parseMcpTool(
      await mcp.request('tools/call', {
        name: 'tab_open',
        arguments: { sessionId: sessionB, url: `${fixture.url}/second`, render: 'background' },
      }),
    )
    assert(opened.isError === false && opened.payload.ok, `无窗后台开标签失败：${JSON.stringify(opened.payload)}`)
    const tabId = (opened.payload.data as { tabId?: string } | undefined)?.tabId
    assert(typeof tabId === 'string', '无窗后台标签缺少 tabId')
    const waited = parseMcpTool(
      await mcp.request('tools/call', {
        name: 'page_wait',
        arguments: { tabId, until: { load: 'complete' }, timeoutMs: 8000 },
      }),
    )
    assert(waited.isError === false && waited.payload.ok, `page_wait 失败：${JSON.stringify(waited.payload)}`)
    const snap = parseMcpTool(await mcp.request('tools/call', { name: 'page_snapshot', arguments: { tabId } }))
    assert(snap.isError === false && snap.payload.ok, `page_snapshot 失败：${JSON.stringify(snap.payload)}`)
    const found = parseMcpTool(
      await mcp.request('tools/call', {
        name: 'page_findInPage',
        arguments: { tabId, query: FIXTURE_SECOND_TITLE },
      }),
    )
    assert(found.isError === false && found.payload.ok, `page_findInPage 失败：${JSON.stringify(found.payload)}`)
    const matches = (found.payload.data as { matches?: number } | undefined)?.matches ?? 0
    assert(matches > 0, `页内查找未命中夹具标题，matches=${matches}`)
    const closed = parseMcpTool(await mcp.request('tools/call', { name: 'tab_close', arguments: { tabId } }))
    assert(closed.isError === false && closed.payload.ok, '无窗后台关标签失败')
    mcp.close()
  })

  // Phase 2：跨窗切身份与关窗免误杀借出 / 后台标签
  await record('runtime.cross-window-identity-survive', async () => {
    const window1 = deps.harness.windowManager.focusedWindowId()
    assert(window1 !== null, '缺少窗口 1')
    const sessionA = snapshot().window.activeSessionId
    const humanTabId = snapshot().window.activeTabId
    assert(typeof sessionA === 'string' && typeof humanTabId === 'string', '缺少身份 A / 人标签')
    const createdB = await invokeOk<{ sessionId: string }>('session_create', { name: '身份B-切窗' })
    const sessionB = createdB.sessionId
    await invokeOk('session_switch', { sessionId: sessionA })
    const pairing = deps.control.pairing.create({
      displayName: 'Survive Harness',
      harnessKind: 'generic',
    })
    deps.control.grants.createFromTemplate({
      clientId: pairing.pairing.clientId,
      template: 'autobrowse',
      sessions: [sessionA],
      origins: 'all',
    })
    deps.control.grants.createFromTemplate({
      clientId: pairing.pairing.clientId,
      template: 'readonly',
      sessions: [sessionA],
      origins: 'all',
    })
    const mcp = await connectMcpClient(pairing.token)
    await mcp.request('initialize', {
      protocolVersion: E2E_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'survive' },
    })
    const opened = parseMcpTool(
      await mcp.request('tools/call', {
        name: 'tab_open',
        arguments: { sessionId: sessionA, url: `${fixture.url}/second`, render: 'background' },
      }),
    )
    assert(opened.isError === false && opened.payload.ok, '后台标签开启失败')
    const backgroundTabId = (opened.payload.data as { tabId?: string } | undefined)?.tabId
    assert(typeof backgroundTabId === 'string', '后台标签缺少 tabId')
    const lend = parseMcpTool(
      await mcp.request('tools/call', {
        name: 'tab_requestLend',
        arguments: { tabId: humanTabId, reason: '跨窗保活' },
      }),
    )
    assert(lend.isError === false && lend.payload.ok, '借用申请失败')
    await invokeOk('tab_approveLend', { tabId: humanTabId })
    const lent = await waitFor(
      () => snapshot().window.tabs.find((tab) => tab.tabId === humanTabId)?.lendStatus === 'active',
    )
    assert(lent, '借出未生效')
    await invokeOk('session_switch', { sessionId: sessionB })
    assert(snapshot().window.activeSessionId === sessionB, '窗口 1 应切到身份 B')
    const window2 = await invokeOk<{ windowId: string }>('app_newWindow', { sessionId: sessionA })
    assert(window2.windowId !== window1, '应新开身份 A 的第二窗口')
    await deps.harness.closeWindow(window1)
    await waitFor(() => !deps.harness.windowManager.listWindowIds().includes(window1))
    const listed = parseMcpTool(
      await mcp.request('tools/call', { name: 'tab_list', arguments: { sessionId: sessionA } }),
    )
    assert(listed.isError === false && listed.payload.ok, 'tab_list(A) 失败')
    const tabs = ((listed.payload.data as { tabs?: Array<{ tabId: string }> } | undefined)?.tabs ?? []).map(
      (tab) => tab.tabId,
    )
    assert(tabs.includes(humanTabId), '关窗后借出标签丢失')
    assert(tabs.includes(backgroundTabId), '关窗后后台标签丢失')
    await invokeOk('tab_reclaim', { tabId: humanTabId })
    await mcp.request('tools/call', { name: 'tab_close', arguments: { tabId: backgroundTabId } })
    mcp.close()
  })
}

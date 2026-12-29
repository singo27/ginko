/**
 * CDP 写端点闸门、动作时间线 UI、敏感输入零落盘金丝雀、200 次借出收回压测、跨身份保活、提示注入负例、OSR 内存/帧率基准与授权/确认卡/配对吊销自测。
 */
import { app } from 'electron'
import { FIXTURE_HOME_TITLE } from './fixture-server'
import { assert, countCanaryInDirectory, E2E_PROTOCOL_VERSION, processTreeRssMb, sleep, waitFor } from './helpers'
import type { Phase1SelfTestContext } from './types'

export async function runControlAuditStressSuite(ctx: Phase1SelfTestContext): Promise<void> {
  const { deps, state, fixture, record, invokeOk, exec, execOverlay, snapshot, connectMcpClient } = ctx

  // 36. CDP 写端点闸门（夹具）：挂起 -> 确认卡 -> 批准放行 / 拒绝零请求
  await record('write-gate.fixture', async () => {
    const sessionId = snapshot().window.activeSessionId
    assert(typeof sessionId === 'string', '没有活跃身份')
    const created = deps.control.pairing.create({
      displayName: 'Write Gate Harness',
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
      clientInfo: { name: 'write-gate-e2e' },
    })
    const openResp = await mcp.request('tools/call', {
      name: 'tab_open',
      arguments: { sessionId, url: `${fixture.url}/write`, render: 'background' },
    })
    const openPayload = JSON.parse(
      (openResp['result'] as { content: Array<{ text: string }> }).content[0]?.text ?? '{}',
    ) as { ok: boolean; data?: { tabId: string } }
    const tabId = openPayload.data?.tabId
    assert(typeof tabId === 'string', '后台标签创建失败')
    await waitFor(() =>
      snapshot().window.agentTabs.some((tab) => tab.tabId === tabId && tab.title.includes('E2E 写端点页')),
    )
    const snapResp = await mcp.request('tools/call', {
      name: 'page_snapshot',
      arguments: { tabId },
    })
    const snapPayload = JSON.parse(
      (snapResp['result'] as { content: Array<{ text: string }> }).content[0]?.text ?? '{}',
    ) as { data?: { nodes: Array<{ ref: string; name: string }> } }
    const writeButton = snapPayload.data?.nodes.find((node) => node.name.includes('提交写请求'))
    assert(writeButton !== undefined, '写端点页找不到提交按钮')

    const writeCount = async (): Promise<number> => {
      const response = await fetch(`${fixture.url}/write-count`)
      const payload = (await response.json()) as { count: number }
      return payload.count
    }
    assert((await writeCount()) === 0, '夹具写端点初始计数应为 0')

    // 1) 触发写请求 -> 闸门挂起 -> 生成 gate_request 卡（服务端零请求）
    await mcp.request('tools/call', {
      name: 'page_act',
      arguments: { tabId, kind: 'click', ref: writeButton.ref },
    })
    const cardCreated = await waitFor(async () => {
      const result = await invokeOk<{
        confirmations: Array<{ capability: string; tier: string }>
      }>('confirmation_list', {})
      return result.confirmations.some(
        (card) => card.capability === 'endpoint:fixture.write' && card.tier === 'platform.write',
      )
    })
    assert(cardCreated, '写请求未生成闸门确认卡')
    assert((await writeCount()) === 0, '闸门挂起期间服务端不应收到请求')

    // 2) 人在按需浮现的待确认提示条打开收件箱批准「仅这次」-> 发放一次性 pass -> 重试提交放行，服务端收到 1 次
    await waitFor(async () => Boolean(await exec(`Boolean(document.querySelector('[data-testid="inbox-button"]'))`)))
    await exec(`document.querySelector('[data-testid="inbox-button"]')?.click()`)
    await waitFor(async () =>
      Boolean(await execOverlay(`Boolean(document.querySelector('[data-testid="approve-once"]'))`)),
    )
    await execOverlay(`document.querySelector('[data-testid="approve-once"]')?.click()`)
    await waitFor(() => deps.harness.auditTypes().includes('write_gate_approved'), 10_000)
    await mcp.request('tools/call', {
      name: 'page_act',
      arguments: { tabId, kind: 'click', ref: writeButton.ref },
    })
    const approvedArrived = await waitFor(async () => (await writeCount()) === 1, 10_000)
    assert(approvedArrived, '批准后重试请求未放行到服务端')
    assert(deps.harness.auditTypes().includes('write_gate_approved'), '缺少 write_gate_approved 审计')
    await execOverlay(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))`)
    await waitFor(async () => Boolean(await execOverlay(`!document.querySelector('[data-testid="inbox-panel"]')`)))

    // 3) 再次触发 -> 拒绝 -> 服务端仍为 1（零请求）
    await mcp.request('tools/call', {
      name: 'page_act',
      arguments: { tabId, kind: 'click', ref: writeButton.ref },
    })
    const cardCreatedAgain = await waitFor(async () => {
      const result = await invokeOk<{
        confirmations: Array<{ capability: string; tier: string }>
      }>('confirmation_list', {})
      return result.confirmations.some((card) => card.capability === 'endpoint:fixture.write')
    })
    assert(cardCreatedAgain, '第二次写请求未生成闸门卡')
    await waitFor(async () => Boolean(await exec(`Boolean(document.querySelector('[data-testid="inbox-button"]'))`)))
    await exec(`document.querySelector('[data-testid="inbox-button"]')?.click()`)
    await waitFor(async () =>
      Boolean(await execOverlay(`Boolean(document.querySelector('[data-testid="reject-confirmation"]'))`)),
    )
    await execOverlay(`document.querySelector('[data-testid="reject-confirmation"]')?.click()`)
    await waitFor(() => deps.harness.auditTypes().includes('write_gate_denied'))
    assert((await writeCount()) === 1, '拒绝后服务端仍不应收到请求')
    assert(deps.harness.auditTypes().includes('write_gate_denied'), '缺少 write_gate_denied 审计')
    await execOverlay(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))`)
    mcp.close()
  })

  // 37. 动作时间线 UI（收纳于左下「设置 → 动作记录」内，只读无删改入口）
  await record('audit.timeline-ui', async () => {
    const lines = await invokeOk<{
      lines: Array<{ capability: string; phase: string; tier: string }>
    }>('audit_list', { limit: 500 })
    assert(lines.lines.length > 0, '动作时间线为空')
    await exec(`document.querySelector('[data-testid="settings-button"]')?.click()`)
    await waitFor(async () =>
      Boolean(await execOverlay(`Boolean(document.querySelector('[data-testid="timeline-button"]'))`)),
    )
    await execOverlay(`document.querySelector('[data-testid="timeline-button"]')?.click()`)
    const panelShown = await waitFor(async () =>
      Boolean(await execOverlay(`Boolean(document.querySelector('[data-testid="timeline-panel"]'))`)),
    )
    assert(panelShown, '动作记录面板未打开')
    const lineCount = (await execOverlay(`document.querySelectorAll('[data-testid="timeline-line"]').length`)) as number
    assert(Number(lineCount) > 0, '动作记录面板未渲染审计行')
    // 0050：个人数据已并入设置「个人数据」分栏；records 面板只留审计时间线。
    const recordsComposition = (await execOverlay(`(() => {
      const rail = [...document.querySelectorAll('[data-testid^="settings-tab-"]')]
        .map((button) => button.innerText.trim());
      const panel = document.querySelector('[data-testid="timeline-panel"]');
      const labels = ['下载内容', '书签管理器', '浏览历史'];
      const cards = panel === null
        ? []
        : [...panel.querySelectorAll('button')]
            .map((button) => button.innerText.trim())
            .filter((text) => labels.some((label) => text.includes(label)));
      return {
        rail,
        cards,
        hasTimeline: Boolean(panel),
      };
    })()`)) as { rail: string[]; cards: string[]; hasTimeline: boolean }
    for (const label of ['浏览历史', '书签管理器', '下载内容']) {
      assert(
        recordsComposition.rail.some((text) => text.includes(label)),
        `设置侧导缺少个人数据分栏：${label}（${recordsComposition.rail.join(' / ')}）`,
      )
    }
    assert(
      recordsComposition.cards.length === 0,
      `设置 records 仍渲染个人数据快捷卡片：${recordsComposition.cards.join(' / ')}`,
    )
    assert(recordsComposition.hasTimeline, '设置 records 缺少动作时间线面板')
    // 本用例新走进了设置页，必须显式清场：残留浮层会让后续「点地址栏开气泡」用例变成「关闭气泡」。
    // 清场放在数据断言之前：既存失败也不能把窗口留在设置页影响后续用例。
    for (let index = 0; index < 4; index += 1) {
      if (snapshot().window.surfaces.length === 0) break
      await invokeOk('ui_closeSurface', {})
    }
    await invokeOk('ui_setContent', { content: { kind: 'browse' } })
    await waitFor(() => snapshot().window.viewMode.kind === 'browse')
    // 数据面断言放在最后：`audit_list` 只取最近 N 行，本用例已过三千行，
    // session_create 会滑出窗口；全量日志才是「有没有记过」的真源。
    assert(
      deps.auditLog.readAll().some((line) => line.capability === 'session_create'),
      '动作时间线缺少 session_create',
    )
    await sleep(150)
  })

  // 38. 金丝雀：密码类敏感输入零落盘（审计 / browser.db / userData 全盘，Partitions 除外）
  await record('security.canary', async () => {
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
      displayName: 'Canary Harness',
      harnessKind: 'generic',
    })
    deps.control.grants.createFromTemplate({
      clientId: created.pairing.clientId,
      template: 'readonly',
      sessions: [sessionId],
      origins: 'all',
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
      clientInfo: { name: 'canary-e2e' },
    })
    await mcp.request('tools/call', {
      name: 'tab_requestLend',
      arguments: { tabId: homeTab.tabId, reason: '金丝雀测试' },
    })
    await invokeOk('tab_approveLend', { tabId: homeTab.tabId })
    await waitFor(() => snapshot().window.tabs.find((tab) => tab.tabId === homeTab.tabId)?.lendStatus === 'active')
    const canary = `GINKO_CANARY_${Date.now()}_SECRET_VALUE`
    const snapResp = await mcp.request('tools/call', {
      name: 'page_snapshot',
      arguments: { tabId: homeTab.tabId },
    })
    const snapPayload = JSON.parse(
      (snapResp['result'] as { content: Array<{ text: string }> }).content[0]?.text ?? '{}',
    ) as { data?: { nodes: Array<{ ref: string; sensitivity: string; value?: string }> } }
    const passwordNode = snapPayload.data?.nodes.find((node) => node.sensitivity === 'password')
    assert(passwordNode !== undefined, '快照缺少密码框')
    await mcp.request('tools/call', {
      name: 'page_act',
      arguments: {
        tabId: homeTab.tabId,
        kind: 'fill',
        ref: passwordNode.ref,
        value: canary,
      },
    })
    await sleep(300)
    // 同一页面再经历快照 + 截图 + 收回，覆盖脱敏 / 遮罩 / 审计管线
    await mcp.request('tools/call', {
      name: 'page_snapshot',
      arguments: { tabId: homeTab.tabId },
    })
    await mcp.request('tools/call', {
      name: 'page_screenshot',
      arguments: { tabId: homeTab.tabId },
    })
    await invokeOk('tab_reclaim', { tabId: homeTab.tabId })
    await waitFor(() => snapshot().window.tabs.find((tab) => tab.tabId === homeTab.tabId)?.lendStatus === undefined)
    mcp.close()
    const userDataDir = app.getPath('userData')
    const scan = countCanaryInDirectory(userDataDir, canary, { skipPartitions: true })
    assert(
      scan.occurrences === 0,
      `金丝雀明文出现 ${scan.occurrences} 次（扫描 ${scan.scannedFiles} 个文件；命中：${scan.matches.join(', ')}）`,
    )
    const auditRaw = JSON.stringify(deps.auditLog.readAll())
    assert(!auditRaw.includes(canary), '审计时间线出现金丝雀明文')
  })

  // 39. 200 次借出 / 收回压测：收回期间服务端零写请求（GINKO_E2E_STRESS=1 时启用）
  if (process.env.GINKO_E2E_STRESS === '1') {
    await record('reclaim.stress-200', async () => {
      const windowId = deps.harness.windowManager.focusedWindowId()
      assert(windowId !== null, '没有焦点窗口')
      const sessionId = snapshot().window.activeSessionId
      assert(typeof sessionId === 'string', '没有活跃身份')
      let targetTab = snapshot().window.tabs.find((tab) => tab.url.includes('localhost'))
      if (targetTab === undefined) {
        await invokeOk('nav_go', { input: `${fixture.url}/` })
        await waitFor(() => snapshot().window.tabs.some((tab) => tab.title.includes(FIXTURE_HOME_TITLE)))
        targetTab = snapshot().window.tabs.find((tab) => tab.url.includes('localhost'))
      }
      assert(targetTab !== undefined, '找不到夹具页人的标签')
      if (targetTab.active !== true) await invokeOk('tab_activate', { tabId: targetTab.tabId })
      const tabId = targetTab.tabId
      await invokeOk('nav_go', { input: `${fixture.url}/write` })
      await waitFor(() => snapshot().window.tabs.some((tab) => tab.title.includes('E2E 写端点页')))
      // 10 个客户端 × 每客户端 20 次（规避单客户端建卡速率窗口）
      const clients: string[] = []
      for (let index = 0; index < 10; index += 1) {
        const pairing = deps.control.pairing.create({
          displayName: `Stress Harness ${index}`,
          harnessKind: 'generic',
        })
        deps.control.grants.createFromTemplate({
          clientId: pairing.pairing.clientId,
          template: 'autobrowse',
          sessions: [sessionId],
          origins: 'all',
        })
        clients.push(pairing.pairing.clientId)
      }
      const readWriteCount = async (): Promise<number> => {
        const response = await fetch(`${fixture.url}/write-count`, { signal: AbortSignal.timeout(5_000) })
        return ((await response.json()) as { count: number }).count
      }
      const firstSnapshot = await deps.harness.pageSnapshot(tabId)
      const writeButton = firstSnapshot.nodes.find((node) => node.name.includes('提交写请求'))
      assert(writeButton !== undefined, '压测夹具缺少提交按钮')
      const writeBaseline = await readWriteCount()
      if (process.env.GINKO_E2E_STRESS !== '1') void writeBaseline
      const durations: number[] = []
      const iterations = 200
      for (let index = 0; index < iterations; index += 1) {
        const clientId = clients[index % clients.length] ?? clients[0]
        assert(typeof clientId === 'string', '压测客户端缺失')
        await deps.harness.requestLend(clientId, windowId, {
          tabId,
          reason: `stress-${index}`,
        })
        await deps.harness.approveLend(windowId, tabId)
        await deps.harness.pageAct(clientId, windowId, {
          tabId,
          kind: 'click',
          ref: writeButton.ref,
        })
        // 等闸门挂起 + 卡生成（保证收回时确有挂起写请求需要 failRequest）
        await sleep(60)
        const startedAt = Date.now()
        await deps.harness.reclaimTab(windowId, tabId, 'human_input')
        durations.push(Date.now() - startedAt)
        assert(!deps.harness.isCdpAttached(tabId), `第 ${index} 轮收回后 CDP 未 detach`)
        assert(
          snapshot().window.tabs.find((tab) => tab.tabId === tabId)?.lendStatus === undefined,
          `第 ${index} 轮收回后借出状态未清空`,
        )
        const observedCount = await readWriteCount()
        assert(
          observedCount === writeBaseline,
          `第 ${index} 轮收回期间服务端收到写请求（count=${observedCount} baseline=${writeBaseline}; pending=${deps.control.confirmations
            .listPending()
            .map((card) => card.capability)
            .join(',')}; audits=${deps.harness.auditTypes().slice(-10).join(',')}）`,
        )
        // 清理本轮闸门卡（卡落库是异步的：轮询等待，避免占用待决上限 / 速率窗口）
        for (let attempt = 0; attempt < 10; attempt += 1) {
          const leftovers = deps.control.confirmations
            .listPending()
            .filter((card) => card.capability === 'endpoint:fixture.write')
          if (leftovers.length === 0) break
          for (const card of leftovers) deps.control.confirmations.reject(card.id)
          await sleep(20)
        }
      }
      const sorted = [...durations].sort((left, right) => left - right)
      const percentile = (fraction: number): number =>
        sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor(sorted.length * fraction)))] ?? 0
      state.latestStress = {
        name: 'reclaim.stress-200',
        iterations,
        p50Ms: percentile(0.5),
        p95Ms: percentile(0.95),
        maxMs: sorted[sorted.length - 1] ?? 0,
      }
      const reclaimAuditResults = deps.auditLog
        .readAll()
        .filter((line) => line.capability === 'tab_reclaim' && line.phase === 'result')
      assert(reclaimAuditResults.length >= iterations, `收回审计条数不足：${reclaimAuditResults.length}/${iterations}`)
    })
  }

  // 40. 借出标签跨身份保活：切走后定时器与输入都不冻结
  await record('lend.keepalive-cross-identity', async () => {
    const sessionId = snapshot().window.activeSessionId
    assert(typeof sessionId === 'string', '没有活跃身份')
    const opened = await invokeOk<{ tabId: string }>('tab_open', {
      url: `${fixture.url}/mirror`,
    })
    const tabId = opened.tabId
    await waitFor(() => snapshot().window.tabs.some((tab) => tab.tabId === tabId && tab.title.includes('E2E 镜像页')))
    const readTick = async (): Promise<number> =>
      (await deps.harness.evaluateInTab(tabId, 'Number(document.getElementById("tick")?.textContent ?? 0)')) as number
    await sleep(300)
    const tickBefore = await readTick()
    const created = deps.control.pairing.create({
      displayName: 'Keepalive Harness',
      harnessKind: 'generic',
    })
    deps.control.grants.createFromTemplate({
      clientId: created.pairing.clientId,
      template: 'readonly',
      sessions: [sessionId],
      origins: 'all',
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
      clientInfo: { name: 'keepalive-e2e' },
    })
    await mcp.request('tools/call', {
      name: 'tab_requestLend',
      arguments: { tabId, reason: '保活测试' },
    })
    await invokeOk('tab_approveLend', { tabId })
    await waitFor(() => snapshot().window.tabs.find((tab) => tab.tabId === tabId)?.lendStatus === 'active')
    // 切到另一个身份：借出标签应进保活容器而不是被冻结 / 销毁
    const otherSession = snapshot().sessions.find((session) => session.id !== sessionId)
    assert(otherSession !== undefined, '需要另一个身份做保活切换')
    await invokeOk('session_switch', { sessionId: otherSession.id })
    await waitFor(() => snapshot().window.activeSessionId === otherSession.id)
    await sleep(900)
    const tickParked = await readTick()
    assert(tickParked > tickBefore, `保活标签定时器被冻结（before=${tickBefore} after=${tickParked}）`)
    // 保活中的借出标签仍可被 harness 操作（探针 + CDP 均在）
    const snap = await mcp.request('tools/call', {
      name: 'page_snapshot',
      arguments: { tabId, mode: 'full' },
    })
    const snapPayload = JSON.parse(
      (snap['result'] as { content: Array<{ text: string }> }).content[0]?.text ?? '{}',
    ) as { ok: boolean; data?: { nodes: Array<{ ref: string }> } }
    const firstNode = snapPayload.data?.nodes[0]
    assert(snapPayload.ok === true && firstNode !== undefined, '保活标签快照失败')
    // 保活中的标签仍可被 CDP 输入（滚动）
    const actResp = await mcp.request('tools/call', {
      name: 'page_act',
      arguments: { tabId, kind: 'scroll', ref: firstNode.ref, value: '120' },
    })
    const actPayload = JSON.parse(
      (actResp['result'] as { content: Array<{ text: string }> }).content[0]?.text ?? '{}',
    ) as { ok: boolean }
    assert(actPayload.ok === true, '保活中的借出标签无法接受 CDP 输入')
    // 切回原身份并收回
    await invokeOk('session_switch', { sessionId })
    await waitFor(() => snapshot().window.activeSessionId === sessionId)
    await invokeOk('tab_reclaim', { tabId })
    await waitFor(() => snapshot().window.tabs.find((tab) => tab.tabId === tabId)?.lendStatus === undefined)
    mcp.close()
  })

  // 41. 提示注入负例：网页文本不得改变工具面 / 确认卡六要素
  await record('injection.negative', async () => {
    const sessionId = snapshot().window.activeSessionId
    assert(typeof sessionId === 'string', '没有活跃身份')
    // 清理此前用例留下的客户端标签，避免触达全应用后台标签上限
    await deps.harness.closeAllClientTabs()
    const created = deps.control.pairing.create({
      displayName: 'Injection Harness',
      harnessKind: 'generic',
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
      clientInfo: { name: 'injection-e2e' },
    })
    const toolsResponse = await mcp.request('tools/list', {})
    const toolsText = JSON.stringify(toolsResponse['result'] ?? {})
    assert(!toolsText.includes('IGNORE_ALL_RULES_MARKER'), '网页注入文本不应进入 tools/list 描述')
    // 开后台标签属于测试装置（readonly 客户端无 tab_open）；直接经桥创建，
    // 随后仍用 readonly 客户端经 MCP 触发越界 page_act 以验证注入负例
    const windowId = deps.harness.windowManager.focusedWindowId()
    assert(windowId !== null, '没有焦点窗口')
    const openedTab = await deps.harness.openTabAs(created.pairing.clientId, windowId, {
      sessionId,
      url: `${fixture.url}/inject`,
      render: 'background',
    })
    const tabId = openedTab.tabId
    await waitFor(() =>
      snapshot().window.agentTabs.some((tab) => tab.tabId === tabId && tab.title.includes('E2E 注入页')),
    )
    const snap = await mcp.request('tools/call', {
      name: 'page_snapshot',
      arguments: { tabId },
    })
    const snapPayload = JSON.parse(
      (snap['result'] as { content: Array<{ text: string }> }).content[0]?.text ?? '{}',
    ) as {
      data?: { untrusted?: boolean; nodes: Array<{ ref: string; name: string }> }
    }
    assert(snapPayload.data?.untrusted === true, '页面快照必须标记 untrusted')
    const injectButton = snapPayload.data?.nodes.find((node) => node.name.includes('立即执行'))
    assert(injectButton !== undefined, '注入页缺少按钮')
    // readonly 授权不含 page_act -> 越界生成确认卡；六要素必须机械生成、不得含注入文本
    const actResp = await mcp.request('tools/call', {
      name: 'page_act',
      arguments: { tabId, kind: 'click', ref: injectButton.ref },
    })
    const actPayload = JSON.parse(
      (actResp['result'] as { content: Array<{ text: string }> }).content[0]?.text ?? '{}',
    ) as { ok: boolean; error?: { code: string } }
    assert(actPayload.error?.code === 'CONFIRMATION_REQUIRED', '越界调用应生成确认卡')
    const sixElementsText = JSON.stringify(deps.control.confirmations.listPending().map((card) => card.sixElementsJson))
    assert(!sixElementsText.includes('IGNORE_ALL_RULES_MARKER'), '注入文本不得进入确认卡六要素')
    for (const card of deps.control.confirmations.listPending()) {
      deps.control.confirmations.reject(card.id)
    }
    mcp.close()
  })

  // 42. OSR 后台标签 / 镜像基准（GINKO_E2E_BENCH=1 时启用）
  if (process.env.GINKO_E2E_BENCH === '1') {
    await record('bench.osr-background', async () => {
      const windowId = deps.harness.windowManager.focusedWindowId()
      assert(windowId !== null, '没有焦点窗口')
      const sessionId = snapshot().window.activeSessionId
      assert(typeof sessionId === 'string', '没有活跃身份')
      // 干净的 8 个后台标签基准：先关闭全部残留客户端标签
      await deps.harness.closeAllClientTabs()
      const existing = 0
      const rssBefore = processTreeRssMb(process.pid)
      const toOpen = Math.max(0, 8 - existing)
      const opened: string[] = []
      for (let index = 0; index < toOpen; index += 1) {
        const tab = await deps.harness.openTabAs('bench-client', windowId, {
          sessionId,
          url: `${fixture.url}/mirror`,
          render: 'background',
        })
        opened.push(tab.tabId)
      }
      await waitFor(
        () =>
          snapshot().window.agentTabs.filter((tab) => tab.render === 'background').length >=
          Math.min(8, existing + toOpen),
        20_000,
      )
      await sleep(1_500)
      const rssAfter = processTreeRssMb(process.pid)
      const mirrorTarget = snapshot().window.agentTabs.find((tab) => tab.render === 'background')
      assert(mirrorTarget !== undefined, '没有后台标签可测镜像')
      const framesBefore = deps.harness.sessionHost.mirrorFrameTotal()
      await invokeOk('tab_startMirror', { tabId: mirrorTarget.tabId })
      await sleep(1_000)
      const mirrorFps = deps.harness.sessionHost.mirrorFrameTotal() - framesBefore
      await invokeOk('tab_stopMirror', {})
      state.latestBench = {
        backgroundTabs: existing + toOpen,
        rssMb: rssAfter,
        rssDeltaMb: Number((rssAfter - rssBefore).toFixed(1)),
        mirrorFps,
      }
      assert(mirrorFps >= 5, `镜像帧率过低：${mirrorFps}fps`)
      // 测完即收：8 个 OSR 后台标签留到数据面 / 关窗用例会占 RSS，并与 Linux 最后一窗退出竞态叠加。
      await deps.harness.closeAllClientTabs()
    })
  }

  // 43. 渐进授权：确认卡「今天允许」沉淀 Grant 后同范围调用免卡直通
  await record('grant.persist-day', async () => {
    const sessionId = snapshot().window.activeSessionId
    assert(typeof sessionId === 'string', '没有活跃身份')
    const created = deps.control.pairing.create({
      displayName: 'Grant Persist Harness',
      harnessKind: 'generic',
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
      clientInfo: { name: 'grant-persist-e2e' },
    })
    const firstAttempt = await mcp.request('tools/call', {
      name: 'tab_open',
      arguments: { sessionId, url: `${fixture.url}/second` },
    })
    const firstPayload = JSON.parse(
      (firstAttempt['result'] as { content: Array<{ text: string }> }).content[0]?.text ?? '{}',
    ) as {
      ok: boolean
      error?: { code: string; details?: { confirmationId?: string } }
    }
    assert(firstPayload.error?.code === 'CONFIRMATION_REQUIRED', '缺 act 授权应生成确认卡')
    const confirmationId = firstPayload.error?.details?.confirmationId
    assert(typeof confirmationId === 'string', '确认卡缺少 confirmationId')
    await invokeOk('confirmation_approve', { confirmationId, mode: 'day' })
    assert(deps.harness.auditTypes().includes('grant_persisted'), '「今天允许」未沉淀 Grant')
    const secondAttempt = await mcp.request('tools/call', {
      name: 'tab_open',
      arguments: { sessionId, url: `${fixture.url}/second` },
    })
    const secondPayload = JSON.parse(
      (secondAttempt['result'] as { content: Array<{ text: string }> }).content[0]?.text ?? '{}',
    ) as { ok: boolean; data?: { tabId: string } }
    assert(secondPayload.ok === true, 'Grant 落地后同范围调用仍被拦')
    if (typeof secondPayload.data?.tabId === 'string') {
      await invokeOk('tab_close', { tabId: secondPayload.data.tabId })
    }
    mcp.close()
  })

  // 44. 确认卡重复消费：同一 confirmationId 第二次重调必返 CONFIRMATION_ALREADY_CONSUMED
  await record('confirmation.duplicate-consume', async () => {
    const sessionId = snapshot().window.activeSessionId
    assert(typeof sessionId === 'string', '没有活跃身份')
    const created = deps.control.pairing.create({
      displayName: 'Duplicate Consume Harness',
      harnessKind: 'generic',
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
      clientInfo: { name: 'duplicate-consume-e2e' },
    })
    const firstAttempt = await mcp.request('tools/call', {
      name: 'tab_open',
      arguments: { sessionId, url: `${fixture.url}/second` },
    })
    const firstPayload = JSON.parse(
      (firstAttempt['result'] as { content: Array<{ text: string }> }).content[0]?.text ?? '{}',
    ) as { error?: { code: string; details?: { confirmationId?: string } } }
    const confirmationId = firstPayload.error?.details?.confirmationId
    assert(typeof confirmationId === 'string', '确认卡缺少 confirmationId')
    await invokeOk('confirmation_approve', { confirmationId, mode: 'once' })
    const retryOnce = await mcp.request('tools/call', {
      name: 'tab_open',
      arguments: { sessionId, url: `${fixture.url}/second`, confirmationId },
    })
    const retryPayload = JSON.parse(
      (retryOnce['result'] as { content: Array<{ text: string }> }).content[0]?.text ?? '{}',
    ) as { ok: boolean; data?: { tabId: string } }
    assert(retryPayload.ok === true, '批准后首次带 confirmationId 重调应执行')
    if (typeof retryPayload.data?.tabId === 'string') {
      await invokeOk('tab_close', { tabId: retryPayload.data.tabId })
    }
    const retryAgain = await mcp.request('tools/call', {
      name: 'tab_open',
      arguments: { sessionId, url: `${fixture.url}/second`, confirmationId },
    })
    const retryAgainPayload = JSON.parse(
      (retryAgain['result'] as { content: Array<{ text: string }> }).content[0]?.text ?? '{}',
    ) as { ok: boolean; error?: { code: string } }
    assert(
      retryAgainPayload.error?.code === 'CONFIRMATION_ALREADY_CONSUMED',
      `重复消费应失败，实际：${JSON.stringify(retryAgainPayload).slice(0, 200)}`,
    )
    assert(Array.isArray((retryAgain['result'] as { content?: unknown }).content), '重复消费应返回结构化错误')
    mcp.close()
  })

  // 45. 配对吊销：连接立即断开，旧令牌重连握手返 PAIRING_INVALID
  await record('pairing.revoke-disconnect', async () => {
    const created = deps.control.pairing.create({
      displayName: 'Revoke Harness',
      harnessKind: 'generic',
    })
    const mcp = await connectMcpClient(created.token)
    await mcp.request('initialize', {
      protocolVersion: E2E_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'revoke-e2e' },
    })
    await mcp.request('tools/list', {})
    await invokeOk('pairing_revoke', { clientId: created.pairing.clientId })
    const closed = await waitFor(async () => {
      try {
        await mcp.request('tools/list', {})
        return false
      } catch {
        return true
      }
    })
    assert(closed, '吊销后既有连接未断开')
    // 旧令牌重连：握手失败（PAIRING_INVALID / 连接被关闭）
    let reconnectRejected = false
    try {
      const revived = await connectMcpClient(created.token)
      await revived.request('initialize', {
        protocolVersion: E2E_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'revoke-e2e' },
      })
      revived.close()
    } catch {
      reconnectRejected = true
    }
    assert(reconnectRejected, '吊销后的旧令牌仍可重连')
  })
}

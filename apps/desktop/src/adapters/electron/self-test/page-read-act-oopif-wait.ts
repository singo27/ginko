/**
 * 页面读控核心（稳定 ref / Shadow DOM / 遮挡拦截 / 修饰键）、未借出零 CDP 读取与金丝雀脱敏、多帧跨源 OOPIF 聚合及 SPA page_wait / networkidle 自测。
 */
import { createServer, type Server } from 'node:http'
import { assert, E2E_PROTOCOL_VERSION, HEADLESS, parseMcpTool, waitFor } from './helpers'
import type { Phase1SelfTestContext } from './types'

export async function runPageReadActOopifWaitSuite(ctx: Phase1SelfTestContext): Promise<void> {
  const { deps, fixture, record, invoke, invokeOk, snapshot, connectMcpClient } = ctx

  // 46.5 规格 0016 §5.1：稳定 ref / 跨文档 STALE_REF / cursor:pointer / Shadow DOM / label 兜底 /
  // ELEMENT_NOT_ACTIONABLE / hover / type 追加 vs fill 覆盖 / 组合键 / clickCount: 2
  await record('page.read-act-core', async () => {
    const sessionId = snapshot().window.activeSessionId
    assert(typeof sessionId === 'string', '缺少活跃身份')
    await deps.harness.closeAllClientTabs()
    const pairing = deps.control.pairing.create({ displayName: 'ReadAct Harness', harnessKind: 'generic' })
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
      clientInfo: { name: 'read-act-core' },
    })
    try {
      const opened = parseMcpTool(
        await mcp.request('tools/call', {
          name: 'tab_open',
          arguments: { sessionId, url: `${fixture.url}/read-act`, render: 'background' },
        }),
      )
      assert(opened.isError === false && opened.payload.ok, `打开 read-act 失败：${JSON.stringify(opened.payload)}`)
      const tabId = (opened.payload.data as { tabId?: string } | undefined)?.tabId
      assert(typeof tabId === 'string', 'read-act 缺少 tabId')
      await waitFor(() =>
        snapshot().window.agentTabs.some(
          (tab) => tab.tabId === tabId && tab.title.includes('E2E 读控核心页') && !tab.loading,
        ),
      )
      type SnapNode = { ref: string; tag: string; role: string; name: string }
      const takeSnap = async (mode?: 'interactive' | 'full') => {
        const resp = parseMcpTool(
          await mcp.request('tools/call', {
            name: 'page_snapshot',
            arguments: { tabId, ...(mode !== undefined ? { mode } : {}) },
          }),
        )
        assert(resp.isError === false && resp.payload.ok, `page_snapshot 失败：${JSON.stringify(resp.payload)}`)
        return resp.payload.data as { docGen: string; nodes: SnapNode[] }
      }
      const snap1 = await takeSnap()
      assert(!snap1.nodes.some((node) => node.name.includes('不可见隐藏按钮')), 'display:none 节点不应占快照配额')
      const durable1 = snap1.nodes.find((node) => node.name.includes('稳定引用按钮'))
      assert(durable1 !== undefined, '快照缺少稳定引用按钮')
      assert(durable1.ref.startsWith(`${snap1.docGen}:e`), `稳定引用应带 docGen 前缀，实际 ${durable1.ref}`)

      // 1) 同文档头部插入新节点后，原有按钮保持相同 ref
      await deps.harness.evaluateInTab(
        tabId,
        `(() => { const b = document.createElement('button'); b.type = 'button'; b.textContent = '动态前置按钮'; document.body.prepend(b); })()`,
      )
      const snap2 = await takeSnap()
      const durable2 = snap2.nodes.find((node) => node.name.includes('稳定引用按钮'))
      assert(
        durable2 !== undefined && durable2.ref === durable1.ref,
        `DOM 前置插入后 ref 漂移：${durable1.ref} -> ${durable2?.ref}`,
      )

      // 2) cursor:pointer 容器可收录并点击
      const pointerNode = snap2.nodes.find((node) => node.name.includes('卡片按钮'))
      assert(pointerNode !== undefined, 'cursor:pointer 容器未被收录')
      const pointerAct = parseMcpTool(
        await mcp.request('tools/call', {
          name: 'page_act',
          arguments: { tabId, kind: 'click', ref: pointerNode.ref },
        }),
      )
      assert(
        pointerAct.isError === false && pointerAct.payload.ok,
        `cursor:pointer 点击失败：${JSON.stringify(pointerAct.payload)}`,
      )
      const pointerCount = await deps.harness.evaluateInTab(
        tabId,
        `document.getElementById('pointer-count')?.textContent`,
      )
      assert(pointerCount === '1', `cursor:pointer 点击计数异常：${String(pointerCount)}`)

      // 3) Shadow DOM 内按钮可收录并点击
      const shadowNode = snap2.nodes.find((node) => node.name.includes('影子节点按钮'))
      assert(shadowNode !== undefined, 'Shadow DOM 按钮未被收录')
      const shadowAct = parseMcpTool(
        await mcp.request('tools/call', {
          name: 'page_act',
          arguments: { tabId, kind: 'click', ref: shadowNode.ref },
        }),
      )
      assert(
        shadowAct.isError === false && shadowAct.payload.ok,
        `Shadow DOM 点击失败：${JSON.stringify(shadowAct.payload)}`,
      )
      const shadowCount = await deps.harness.evaluateInTab(
        tabId,
        `document.getElementById('shadow-count')?.textContent`,
      )
      assert(shadowCount === '1', `Shadow DOM 点击计数异常：${String(shadowCount)}`)

      // 4) 零尺寸样式化 checkbox 通过 <label> 兜底点击切换
      const cbNode = snap2.nodes.find((node) => node.role === 'checkbox' && node.name.includes('同意条款'))
      assert(cbNode !== undefined, '样式化 checkbox 未被收录')
      const cbAct = parseMcpTool(
        await mcp.request('tools/call', {
          name: 'page_act',
          arguments: { tabId, kind: 'click', ref: cbNode.ref },
        }),
      )
      assert(cbAct.isError === false && cbAct.payload.ok, `label 兜底点击失败：${JSON.stringify(cbAct.payload)}`)
      const cbChecked = await deps.harness.evaluateInTab(
        tabId,
        `Boolean(document.getElementById('styled-cb')?.checked)`,
      )
      assert(cbChecked === true, 'label 兜底点击后 checkbox 未勾选')

      // 5) 被遮挡按钮返 ELEMENT_NOT_ACTIONABLE（retryable: true, reason: element_occluded, 含 occludedBy）
      const occludedNode = snap2.nodes.find((node) => node.name.includes('被遮挡按钮'))
      assert(occludedNode !== undefined, '被遮挡按钮未出现在快照')
      const occludedAct = parseMcpTool(
        await mcp.request('tools/call', {
          name: 'page_act',
          arguments: { tabId, kind: 'click', ref: occludedNode.ref },
        }),
      )
      const occErr = occludedAct.payload.error as
        | {
            code?: string
            retryable?: boolean
            details?: { reason?: string; occludedBy?: { tag?: string; role?: string; name?: string } }
          }
        | undefined
      assert(
        occludedAct.isError === true && occErr?.code === 'ELEMENT_NOT_ACTIONABLE',
        `遮挡按钮应返 ELEMENT_NOT_ACTIONABLE，实际 ${JSON.stringify(occludedAct.payload)}`,
      )
      assert(occErr?.retryable === true, 'ELEMENT_NOT_ACTIONABLE 应标记 retryable: true')
      assert(occErr?.details?.reason === 'element_occluded', `遮挡 reason 异常：${JSON.stringify(occErr?.details)}`)
      assert(
        occErr?.details?.occludedBy !== undefined && typeof occErr.details.occludedBy.tag === 'string',
        `遮挡详情缺少 occludedBy：${JSON.stringify(occErr?.details)}`,
      )

      // 6) hover 触发悬浮菜单显示
      const hoverNode = snap2.nodes.find((node) => node.name.includes('悬浮菜单'))
      assert(hoverNode !== undefined, '快照缺少悬浮菜单按钮')
      const hoverAct = parseMcpTool(
        await mcp.request('tools/call', {
          name: 'page_act',
          arguments: { tabId, kind: 'hover', ref: hoverNode.ref },
        }),
      )
      assert(hoverAct.isError === false && hoverAct.payload.ok, `hover 失败：${JSON.stringify(hoverAct.payload)}`)
      const hoverShown = await deps.harness.evaluateInTab(
        tabId,
        `document.getElementById('hover-menu')?.style.display === 'block'`,
      )
      assert(hoverShown === true, 'hover 未触发悬浮菜单显示')

      // 7) type 追加不覆盖 vs fill 替换并强制回读校验
      const editNode = snap2.nodes.find((node) => node.name.includes('备注输入'))
      assert(editNode !== undefined, '快照缺少备注输入框')
      const typeAct = parseMcpTool(
        await mcp.request('tools/call', {
          name: 'page_act',
          arguments: { tabId, kind: 'type', ref: editNode.ref, value: '追加' },
        }),
      )
      assert(typeAct.isError === false && typeAct.payload.ok, `type 失败：${JSON.stringify(typeAct.payload)}`)
      const afterType = await deps.harness.evaluateInTab(tabId, `document.getElementById('edit-input')?.value`)
      assert(afterType === '初始追加', `type 应追加而非覆盖，实际：${String(afterType)}`)

      const fillAct = parseMcpTool(
        await mcp.request('tools/call', {
          name: 'page_act',
          arguments: { tabId, kind: 'fill', ref: editNode.ref, value: '覆盖新值' },
        }),
      )
      assert(fillAct.isError === false && fillAct.payload.ok, `fill 失败：${JSON.stringify(fillAct.payload)}`)
      const afterFill = await deps.harness.evaluateInTab(tabId, `document.getElementById('edit-input')?.value`)
      assert(afterFill === '覆盖新值', `fill 应替换为新值，实际：${String(afterFill)}`)

      // 8) press 组合键（Control+a）
      const pressAct = parseMcpTool(
        await mcp.request('tools/call', {
          name: 'page_act',
          arguments: { tabId, kind: 'press', ref: editNode.ref, value: 'Control+a' },
        }),
      )
      assert(pressAct.isError === false && pressAct.payload.ok, `press 组合键失败：${JSON.stringify(pressAct.payload)}`)
      const keyLogRaw = (await deps.harness.evaluateInTab(
        tabId,
        `document.getElementById('key-log')?.textContent ?? ''`,
      )) as string
      const keyLog = JSON.parse(keyLogRaw || '{}') as { key?: string; ctrl?: boolean }
      assert(
        keyLog.ctrl === true && keyLog.key?.toLowerCase() === 'a',
        `press Control+a 未收到修饰键事件：${keyLogRaw}`,
      )

      // 9) clickCount: 2 触发双击
      const dblNode = snap2.nodes.find((node) => node.name.includes('双击目标'))
      assert(dblNode !== undefined, '快照缺少双击按钮')
      const dblAct = parseMcpTool(
        await mcp.request('tools/call', {
          name: 'page_act',
          arguments: { tabId, kind: 'click', ref: dblNode.ref, clickCount: 2 },
        }),
      )
      assert(dblAct.isError === false && dblAct.payload.ok, `双击失败：${JSON.stringify(dblAct.payload)}`)
      const dblCount = await deps.harness.evaluateInTab(tabId, `document.getElementById('dblclick-count')?.textContent`)
      assert(dblCount === '1', `clickCount:2 未触发 dblclick，计数：${String(dblCount)}`)

      // 10) 跨文档导航后，拿旧文档的 <oldDocGen>:e... 调 page_act 必返 STALE_REF
      const navResp = parseMcpTool(
        await mcp.request('tools/call', {
          name: 'page_navigate',
          arguments: { tabId, url: `${fixture.url}/second` },
        }),
      )
      assert(navResp.isError === false && navResp.payload.ok, `跨文档导航失败：${JSON.stringify(navResp.payload)}`)
      const snapAfterNav = await takeSnap('full')
      assert(snapAfterNav.docGen !== snap1.docGen, '导航后 docGen 应变化')
      const staleAct = parseMcpTool(
        await mcp.request('tools/call', {
          name: 'page_act',
          arguments: { tabId, kind: 'click', ref: durable1.ref },
        }),
      )
      assert(
        staleAct.isError === true && staleAct.payload.error?.code === 'STALE_REF',
        `跨文档旧 ref 应返 STALE_REF，实际 ${JSON.stringify(staleAct.payload)}`,
      )
      await mcp.request('tools/call', { name: 'tab_close', arguments: { tabId } })
    } finally {
      mcp.close()
    }
  })

  // 46.6 规格 0016 §5.1：未借出人标签上 page_read 零 CDP attach（I12）、只读审计与金丝雀零泄漏（S1/I20）
  await record('page.read-unlent-and-canary', async () => {
    const sessionId = snapshot().window.activeSessionId
    assert(typeof sessionId === 'string', '缺少活跃身份')
    const opened = await invokeOk<{ tabId: string }>('tab_open', { url: `${fixture.url}/read-act` })
    const humanTabId = opened.tabId
    await waitFor(() =>
      snapshot().window.tabs.some(
        (tab) => tab.tabId === humanTabId && tab.title.includes('E2E 读控核心页') && !tab.loading,
      ),
    )
    const pairing = deps.control.pairing.create({ displayName: 'ReadOnly Canary Harness', harnessKind: 'generic' })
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
      clientInfo: { name: 'page-read-canary' },
    })
    try {
      assert(!deps.harness.isCdpAttached(humanTabId), '未借出人标签读取前不应附着 CDP')
      const readText = parseMcpTool(
        await mcp.request('tools/call', {
          name: 'page_read',
          arguments: { tabId: humanTabId, mode: 'text' },
        }),
      )
      assert(
        readText.isError === false && readText.payload.ok,
        `page_read(text) 失败：${JSON.stringify(readText.payload)}`,
      )
      const textData = readText.payload.data as {
        untrusted: boolean
        mode: string
        content: string
        headings?: Array<{ level: number; text: string }>
      }
      assert(textData.untrusted === true, 'page_read 缺少 untrusted 信封')
      assert(textData.mode === 'text', `page_read mode 异常：${textData.mode}`)
      assert(textData.content.includes('可见正文段落'), `page_read 正文未提取可见段落：${textData.content}`)

      const readOutline = parseMcpTool(
        await mcp.request('tools/call', {
          name: 'page_read',
          arguments: { tabId: humanTabId, mode: 'outline' },
        }),
      )
      assert(
        readOutline.isError === false && readOutline.payload.ok,
        `page_read(outline) 失败：${JSON.stringify(readOutline.payload)}`,
      )
      const outlineData = readOutline.payload.data as {
        mode: string
        content: string
        headings?: Array<{ level: number; text: string }>
      }
      assert(outlineData.mode === 'outline', `page_read outline mode 异常：${outlineData.mode}`)
      assert(
        outlineData.content.includes('读控核心自测页') ||
          Boolean(outlineData.headings?.some((h) => h.text.includes('读控核心自测页'))),
        `page_read outline 未包含标题：${JSON.stringify(outlineData)}`,
      )

      assert(!deps.harness.isCdpAttached(humanTabId), '未借出人标签调 page_read 后严禁附着 CDP（I12）')
      assert(deps.harness.auditTypes().includes('page_read'), 'page_read 未写入 page_read 审计事件')
      assert(
        await waitFor(
          () => snapshot().window.tabs.find((tab) => tab.tabId === humanTabId)?.lastReadBy?.clientId === clientId,
        ),
        '未借出人标签调 page_read 后未触发 3 秒已被读取提示',
      )

      const snapUnlent = parseMcpTool(
        await mcp.request('tools/call', {
          name: 'page_snapshot',
          arguments: { tabId: humanTabId },
        }),
      )
      assert(snapUnlent.isError === false && snapUnlent.payload.ok, '未借出人标签快照失败')
      assert(!deps.harness.isCdpAttached(humanTabId), '未借出人标签调 page_snapshot 后严禁附着 CDP（I12）')

      const combined = JSON.stringify([readText.payload, readOutline.payload, snapUnlent.payload])
      for (const canary of ['CANARY_READ_PASS_9981', 'CANARY_READ_OTP_7742', 'CANARY_READ_HIDDEN_5519']) {
        assert(!combined.includes(canary), `敏感金丝雀从 page_read / page_snapshot 泄漏：${canary}`)
      }
    } finally {
      mcp.close()
      await invoke('tab_close', { tabId: humanTabId })
    }
  })

  // 46.7 规格 0017 §5.1：多帧 / iframe 聚合（同源 + 双端口跨源 OOPIF、坐标换算、子帧独立导航 STALE_REF、父遮挡拦截零误聚焦、未借出零 CDP 与金丝雀遮罩）
  await record('page.multi-frame-oopif', async () => {
    const sessionId = snapshot().window.activeSessionId
    assert(typeof sessionId === 'string', '缺少活跃身份')

    const oopifSeenPaths: string[] = []
    // 启动独立跨源 HTTP 服务（页面通过 http://localhost:<port> 加载，确保 Chromium 分配真实跨站 OOPIF）
    const oopifServer: Server = createServer((req, res) => {
      const reqUrl = new URL(req.url ?? '/', 'http://localhost')
      oopifSeenPaths.push(reqUrl.pathname)
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      if (reqUrl.pathname === '/oopif-v2') {
        res.end(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>跨源子帧第二页</title></head><body>
          <main><h1>跨源新文档</h1><p>子帧已导航到第二页</p><button id="v2-btn" type="button">新页按钮</button></main>
        </body></html>`)
        return
      }
      res.end(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>跨源子帧页</title>
        <style>body{margin:8px;font-family:sans-serif;} button,input,select,a{margin:4px 0;display:block;}</style>
      </head><body>
        <main>
          <h2>跨源子帧标题</h2>
          <p>跨源子帧正文内容用于验证多帧聚合。</p>
          <button id="oopif-btn" type="button" onclick="this.textContent='跨源已点'">跨源点击按钮</button>
          <input id="oopif-input" type="text" placeholder="跨源输入框" value="init" onfocus="document.getElementById('oopif-focus-cnt').textContent=String(Number(document.getElementById('oopif-focus-cnt').textContent||'0')+1)">
          <span id="oopif-focus-cnt">0</span>
          <select id="oopif-sel"><option value="a">选项甲</option><option value="b">选项乙</option></select>
          <input id="oopif-pwd" type="password" value="CANARY_OOPIF_PASS_4412" style="width:160px;height:28px;">
          <input id="oopif-otp" name="otp" autocomplete="one-time-code" value="CANARY_OOPIF_OTP_8831" style="width:160px;height:28px;">
          <a id="oopif-nav" href="/oopif-v2">跳到子帧第二页</a>
        </main>
      </body></html>`)
    })
    await new Promise<void>((resolveListen, rejectListen) => {
      oopifServer.once('error', rejectListen)
      oopifServer.listen(0, '127.0.0.1', () => resolveListen())
    })
    const oopifAddr = oopifServer.address()
    assert(oopifAddr !== null && typeof oopifAddr === 'object', '跨源夹具端口分配失败')
    const oopifOrigin = `http://localhost:${oopifAddr.port}`

    // 主帧服务（127.0.0.1 独立端口，内嵌同源 iframe + 跨源 OOPIF + 可点击关闭的父级弹窗遮罩）
    const hostServer: Server = createServer((req, res) => {
      const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1')
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      if (reqUrl.pathname === '/same-sub') {
        res.end(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>同源子帧</title></head><body>
          <main><p>同源子帧正文</p><button id="same-btn" type="button" onclick="this.textContent='同源已点'">同源子帧按钮</button></main>
        </body></html>`)
        return
      }
      res.end(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>E2E 多帧聚合页</title>
        <style>
          body{margin:12px;font-family:sans-serif;}
          #oopif-frame{border:6px solid #444;padding:8px;width:420px;height:420px;display:block;margin-top:8px;}
          #same-frame{border:2px solid #888;width:240px;height:80px;display:block;margin-top:8px;}
          #parent-modal{display:none;position:fixed;inset:0;z-index:50;background:rgba(0,0,0,0.4);}
        </style>
      </head><body>
        <main>
          <h1>主帧多帧测试页</h1>
          <button id="main-keep-btn" type="button" onclick="const e=document.getElementById('main-cnt');e.textContent=String(Number(e.textContent||'0')+1)">主帧常驻按钮</button>
          <span id="main-cnt">0</span>
          <button id="toggle-modal-btn" type="button" onclick="const m=document.getElementById('parent-modal');m.style.display=m.style.display==='block'?'none':'block'">切换父遮罩</button>
          <iframe id="same-frame" name="same-sub" src="/same-sub"></iframe>
          <iframe id="oopif-frame" name="oopif-sub" src="${oopifOrigin}/oopif-v1"></iframe>
        </main>
        <div id="parent-modal" role="dialog" aria-label="主帧全局弹窗" onclick="this.style.display='none'">主帧弹窗遮罩</div>
      </body></html>`)
    })
    await new Promise<void>((resolveListen, rejectListen) => {
      hostServer.once('error', rejectListen)
      hostServer.listen(0, '127.0.0.1', () => resolveListen())
    })
    const hostAddr = hostServer.address()
    assert(hostAddr !== null && typeof hostAddr === 'object', '主帧夹具端口分配失败')
    const hostPageUrl = `http://127.0.0.1:${hostAddr.port}/host`

    const pairing = deps.control.pairing.create({ displayName: 'MultiFrame Harness', harnessKind: 'generic' })
    const clientId = pairing.pairing.clientId
    deps.control.grants.createFromTemplate({
      clientId,
      template: 'autobrowse',
      sessions: [sessionId],
      origins: 'all',
    })
    const mcp = await connectMcpClient(pairing.token)
    await mcp.request('initialize', {
      protocolVersion: E2E_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'multi-frame-oopif' },
    })
    let bgTabId: string | null = null
    let humanTabId: string | null = null
    try {
      type SnapNode = {
        ref: string
        frameId?: string
        role: string
        name: string
        value?: string
        sensitivity: string
      }
      // 1) 未借出人标签：验证 page_snapshot / page_read / page_screenshot 多帧聚合 + 零 CDP（I12）+ 金丝雀零泄漏（S1/I20）
      const humanOpened = await invokeOk<{ tabId: string }>('tab_open', { url: hostPageUrl })
      humanTabId = humanOpened.tabId
      await waitFor(() =>
        snapshot().window.tabs.some(
          (tab) => tab.tabId === humanTabId && tab.title.includes('E2E 多帧聚合页') && !tab.loading,
        ),
      )
      let unlentSnapData: {
        nodes: SnapNode[]
        frames?: Array<{ frameId: string; origin: string; url: string; skippedReason?: string }>
      } | null = null
      assert(
        await waitFor(async () => {
          const r = parseMcpTool(
            await mcp.request('tools/call', { name: 'page_snapshot', arguments: { tabId: humanTabId } }),
          )
          if (r.isError || !r.payload.ok) return false
          const d = r.payload.data as typeof unlentSnapData
          if (
            d !== null &&
            d.nodes.some((n) => n.name === '同源子帧按钮') &&
            d.nodes.some((n) => n.name === '跨源点击按钮')
          ) {
            unlentSnapData = d
            return true
          }
          return false
        }, 6_000),
        '未借出标签多帧 snapshot 未收录同源与跨源子帧按钮',
      )
      assert(!deps.harness.isCdpAttached(humanTabId), '未借出人标签多帧 snapshot 后严禁挂 CDP（I12）')
      const oopifRead = parseMcpTool(
        await mcp.request('tools/call', {
          name: 'page_read',
          arguments: { tabId: humanTabId, mode: 'text' },
        }),
      )
      assert(oopifRead.isError === false && oopifRead.payload.ok, '未借出标签多帧 page_read 失败')
      const oopifReadData = oopifRead.payload.data as { content: string; frames?: Array<{ frameId: string }> }
      assert(
        oopifReadData.content.includes('跨源子帧正文内容'),
        `多帧 page_read 未包含跨源子帧正文：${oopifReadData.content}`,
      )
      assert(
        oopifReadData.content.includes('同源子帧正文'),
        `多帧 page_read 未包含同源子帧正文：${oopifReadData.content}`,
      )
      assert(!deps.harness.isCdpAttached(humanTabId), '未借出人标签多帧 page_read 后严禁挂 CDP（I12）')
      assert(
        await waitFor(
          () => snapshot().window.tabs.find((tab) => tab.tabId === humanTabId)?.lastReadBy?.clientId === clientId,
        ),
        '未借出人标签多帧读取未触发 3 秒已被读取提示',
      )
      if (!HEADLESS) {
        const shot = parseMcpTool(
          await mcp.request('tools/call', { name: 'page_screenshot', arguments: { tabId: humanTabId } }),
        )
        assert(shot.isError === false && shot.payload.ok, `多帧 page_screenshot 失败：${JSON.stringify(shot.payload)}`)
        const shotData = shot.payload.data as { masked: boolean; maskedCount: number }
        assert(
          shotData.masked && shotData.maskedCount >= 2,
          `跨源子帧敏感输入框未被截图遮罩：${JSON.stringify(shotData)}`,
        )
      }
      const leakCheck = JSON.stringify([unlentSnapData, oopifRead.payload])
      for (const canary of ['CANARY_OOPIF_PASS_4412', 'CANARY_OOPIF_OTP_8831']) {
        assert(!leakCheck.includes(canary), `跨源子帧敏感金丝雀泄漏：${canary}`)
      }

      // 2) 客户端自有后台标签：验证跨源 OOPIF 坐标换算、填表/追加/下拉、父弹窗遮挡零误聚焦、子帧独立导航 STALE_REF
      const openedBg = parseMcpTool(
        await mcp.request('tools/call', {
          name: 'tab_open',
          arguments: { sessionId, url: hostPageUrl, render: 'background' },
        }),
      )
      assert(openedBg.isError === false && openedBg.payload.ok, '打开多帧后台标签失败')
      bgTabId = (openedBg.payload.data as { tabId: string }).tabId

      let bgSnap: { nodes: SnapNode[]; frames?: Array<{ frameId: string; origin: string }> } | null = null
      assert(
        await waitFor(async () => {
          const r = parseMcpTool(
            await mcp.request('tools/call', { name: 'page_snapshot', arguments: { tabId: bgTabId } }),
          )
          if (r.isError || !r.payload.ok) return false
          const d = r.payload.data as typeof bgSnap
          if (
            d !== null &&
            d.nodes.some((n) => n.name === '跨源点击按钮') &&
            d.nodes.some((n) => n.name === '同源子帧按钮')
          ) {
            bgSnap = d
            return true
          }
          return false
        }, 6_000),
        '后台标签多帧 snapshot 未就绪',
      )
      if (HEADLESS) {
        // 无头模式下人标签无窗口 display surface，改在 OSR 后台标签验证跨源 OOPIF 敏感框截图遮罩
        const bgShot = parseMcpTool(
          await mcp.request('tools/call', { name: 'page_screenshot', arguments: { tabId: bgTabId } }),
        )
        assert(
          bgShot.isError === false && bgShot.payload.ok,
          `后台 OSR 多帧 page_screenshot 失败：${JSON.stringify(bgShot.payload)}`,
        )
        const bgShotData = bgShot.payload.data as { masked: boolean; maskedCount: number }
        assert(
          bgShotData.masked && bgShotData.maskedCount >= 2,
          `后台 OSR 跨源子帧敏感输入框未被截图遮罩：${JSON.stringify(bgShotData)}`,
        )
      }
      const nodes = bgSnap!.nodes
      const mainKeep = nodes.find((n) => n.name === '主帧常驻按钮')
      const toggleModal = nodes.find((n) => n.name === '切换父遮罩')
      const sameBtn = nodes.find((n) => n.name === '同源子帧按钮')
      const oopifBtn = nodes.find((n) => n.name === '跨源点击按钮')
      const oopifInput = nodes.find((n) => n.name === '跨源输入框')
      const oopifSel = nodes.find((n) => n.role === 'combobox' && n.frameId === oopifBtn?.frameId)
      const oopifNav = nodes.find((n) => n.name === '跳到子帧第二页')
      assert(
        mainKeep && toggleModal && sameBtn && oopifBtn && oopifInput && oopifSel && oopifNav,
        `多帧节点不完整：${JSON.stringify(nodes.map((n) => ({ ref: n.ref, frameId: n.frameId, role: n.role, name: n.name })))}`,
      )
      assert(!mainKeep.ref.startsWith('f') && mainKeep.frameId === undefined, `主帧引用格式异常：${mainKeep.ref}`)
      assert(
        /^f\d+:g[a-z0-9]+:e\d+$/.test(oopifBtn.ref) && oopifBtn.frameId !== undefined,
        `跨源子帧引用格式异常：${oopifBtn.ref}`,
      )

      const sameClick = parseMcpTool(
        await mcp.request('tools/call', {
          name: 'page_act',
          arguments: { tabId: bgTabId, kind: 'click', ref: sameBtn.ref },
        }),
      )
      assert(
        sameClick.isError === false && sameClick.payload.ok,
        `同源子帧点击失败：${JSON.stringify(sameClick.payload)}`,
      )

      const oopifClick = parseMcpTool(
        await mcp.request('tools/call', {
          name: 'page_act',
          arguments: { tabId: bgTabId, kind: 'click', ref: oopifBtn.ref },
        }),
      )
      assert(
        oopifClick.isError === false && oopifClick.payload.ok,
        `跨源 OOPIF 点击失败：${JSON.stringify(oopifClick.payload)}`,
      )

      const oopifFill = parseMcpTool(
        await mcp.request('tools/call', {
          name: 'page_act',
          arguments: { tabId: bgTabId, kind: 'fill', ref: oopifInput.ref, value: 'cross' },
        }),
      )
      assert(
        oopifFill.isError === false && oopifFill.payload.ok,
        `跨源 OOPIF fill 失败：${JSON.stringify(oopifFill.payload)}`,
      )

      const oopifType = parseMcpTool(
        await mcp.request('tools/call', {
          name: 'page_act',
          arguments: { tabId: bgTabId, kind: 'type', ref: oopifInput.ref, value: '-origin' },
        }),
      )
      assert(
        oopifType.isError === false && oopifType.payload.ok,
        `跨源 OOPIF type 失败：${JSON.stringify(oopifType.payload)}`,
      )

      const oopifSelect = parseMcpTool(
        await mcp.request('tools/call', {
          name: 'page_act',
          arguments: { tabId: bgTabId, kind: 'select', ref: oopifSel.ref, value: '选项乙' },
        }),
      )
      assert(
        oopifSelect.isError === false && oopifSelect.payload.ok,
        `跨源 OOPIF select 失败：${JSON.stringify(oopifSelect.payload)}`,
      )

      const verifyRead = parseMcpTool(
        await mcp.request('tools/call', { name: 'page_snapshot', arguments: { tabId: bgTabId, mode: 'full' } }),
      )
      assert(verifyRead.isError === false && verifyRead.payload.ok, '跨源操作后复读快照失败')
      const verifyNodes = (verifyRead.payload.data as { nodes: SnapNode[] }).nodes
      assert(
        verifyNodes.some((n) => n.name === '同源已点'),
        '同源子帧点击未生效',
      )
      assert(
        verifyNodes.some((n) => n.name === '跨源已点'),
        `跨源 OOPIF 点击未生效：${JSON.stringify(verifyNodes.filter((n) => n.frameId === oopifBtn.frameId))}`,
      )
      assert(
        verifyNodes.find((n) => n.ref === oopifInput.ref)?.value === 'cross-origin',
        `跨源 OOPIF fill+type 结果异常：${JSON.stringify(verifyNodes.find((n) => n.ref === oopifInput.ref))}`,
      )
      assert(
        verifyNodes.find((n) => n.ref === oopifSel.ref)?.value === 'b',
        `跨源 OOPIF select 结果异常：${JSON.stringify(verifyNodes.find((n) => n.ref === oopifSel.ref))}`,
      )

      // 开启主帧弹窗遮罩 -> fill 跨源 OOPIF 必返 ELEMENT_NOT_ACTIONABLE 且不增加子帧 focus 计数
      const modalOn = parseMcpTool(
        await mcp.request('tools/call', {
          name: 'page_act',
          arguments: { tabId: bgTabId, kind: 'click', ref: toggleModal.ref },
        }),
      )
      assert(modalOn.isError === false && modalOn.payload.ok, '开启父级遮罩失败')

      const beforeFocusRead = parseMcpTool(
        await mcp.request('tools/call', { name: 'page_read', arguments: { tabId: bgTabId, mode: 'text' } }),
      )
      const beforeText = (beforeFocusRead.payload.data as { content: string }).content

      const blockedAct = parseMcpTool(
        await mcp.request('tools/call', {
          name: 'page_act',
          arguments: { tabId: bgTabId, kind: 'fill', ref: oopifInput.ref, value: 'should-not-write' },
        }),
      )
      assert(
        blockedAct.payload.ok === false && blockedAct.payload.error?.code === 'ELEMENT_NOT_ACTIONABLE',
        `父遮罩盖住跨源子帧应返 ELEMENT_NOT_ACTIONABLE，实际：${JSON.stringify(blockedAct.payload)}`,
      )
      const blockedErr = blockedAct.payload.error as
        | { details?: { reason?: string; occludedBy?: { role?: string; name?: string } } }
        | undefined
      const blockedDetails = blockedErr?.details
      assert(blockedDetails?.reason === 'element_occluded', `遮挡 reason 异常：${JSON.stringify(blockedDetails)}`)
      assert(
        blockedDetails?.occludedBy?.role === 'dialog' && blockedDetails?.occludedBy?.name?.includes('主帧全局弹窗'),
        `父遮挡 occludedBy 摘要异常：${JSON.stringify(blockedDetails)}`,
      )
      const afterFocusRead = parseMcpTool(
        await mcp.request('tools/call', { name: 'page_read', arguments: { tabId: bgTabId, mode: 'text' } }),
      )
      assert(
        (afterFocusRead.payload.data as { content: string }).content === beforeText,
        '父遮罩拦截时不得触发子帧输入框聚焦（focus 计数不应变化）',
      )

      // 点击父级弹窗关闭遮罩
      const modalSnap = parseMcpTool(
        await mcp.request('tools/call', { name: 'page_snapshot', arguments: { tabId: bgTabId } }),
      )
      const modalNode = (modalSnap.payload.data as { nodes: SnapNode[] }).nodes.find((n) => n.name === '主帧全局弹窗')
      assert(modalNode !== undefined, '快照应能看到父级遮罩弹窗')
      const closeModal = parseMcpTool(
        await mcp.request('tools/call', {
          name: 'page_act',
          arguments: { tabId: bgTabId, kind: 'click', ref: modalNode.ref },
        }),
      )
      assert(closeModal.isError === false && closeModal.payload.ok, '点击关闭父弹窗失败')

      // 跨源 OOPIF 单独导航到 /oopif-v2 -> 主帧旧 ref 仍可用，旧子帧 ref 必返 STALE_REF
      const navClick = parseMcpTool(
        await mcp.request('tools/call', {
          name: 'page_act',
          arguments: { tabId: bgTabId, kind: 'click', ref: oopifNav.ref },
        }),
      )
      assert(
        navClick.isError === false && navClick.payload.ok,
        `点击跨源子帧导航链接失败：${JSON.stringify(navClick.payload)}`,
      )
      assert(
        await waitFor(async () => {
          const r = parseMcpTool(
            await mcp.request('tools/call', { name: 'page_snapshot', arguments: { tabId: bgTabId } }),
          )
          if (r.isError || !r.payload.ok) return false
          return (r.payload.data as { nodes: SnapNode[] }).nodes.some((n) => n.name === '新页按钮')
        }, 6_000),
        `跨源子帧导航到 /oopif-v2 后快照未更新（oopifServer 收到路径：${JSON.stringify(oopifSeenPaths)}）`,
      )

      const staleSubAct = parseMcpTool(
        await mcp.request('tools/call', {
          name: 'page_act',
          arguments: { tabId: bgTabId, kind: 'click', ref: oopifBtn.ref },
        }),
      )
      assert(
        staleSubAct.payload.ok === false && staleSubAct.payload.error?.code === 'STALE_REF',
        `子帧独立导航后旧子帧 ref 必返 STALE_REF，实际：${JSON.stringify(staleSubAct.payload)}`,
      )

      const mainStillWorks = parseMcpTool(
        await mcp.request('tools/call', {
          name: 'page_act',
          arguments: { tabId: bgTabId, kind: 'click', ref: mainKeep.ref },
        }),
      )
      assert(
        mainStillWorks.isError === false && mainStillWorks.payload.ok,
        `子帧导航不应使主帧旧 ref 失效：${JSON.stringify(mainStillWorks.payload)}`,
      )
    } finally {
      if (bgTabId !== null) {
        await mcp.request('tools/call', { name: 'tab_close', arguments: { tabId: bgTabId } }).catch(() => {})
      }
      mcp.close()
      if (humanTabId !== null) {
        await invoke('tab_close', { tabId: humanTabId }).catch(() => {})
      }
      await new Promise<void>((resolveClose) => hostServer.close(() => resolveClose()))
      await new Promise<void>((resolveClose) => oopifServer.close(() => resolveClose()))
    }
  })

  // 46.8 规格 0018 §5.1：page_wait 动态 SPA 等待语义、零 CDP 真实 networkidle、开放 Shadow DOM 与 WAIT_TIMEOUT
  await record('page.wait-spa-and-networkidle', async () => {
    const sessionId = snapshot().window.activeSessionId
    assert(typeof sessionId === 'string', '缺少活跃身份')

    let slowApiEndedAt = 0
    let slowApiCount = 0
    const waitServer: Server = createServer((req, res) => {
      const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (reqUrl.pathname === '/slow-api') {
        slowApiCount += 1
        setTimeout(() => {
          slowApiEndedAt = Date.now()
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify({ ok: true, orderId: '8848' }))
        }, 500)
        return
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      if (reqUrl.pathname === '/ref-gone') {
        res.end(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>E2E refGone</title></head><body>
          <main>
            <button id="dismiss-btn" type="button" onclick="setTimeout(() => { const el = document.getElementById('ephemeral-btn'); if (el) el.remove(); history.pushState({}, '', '/done/42'); }, 150)">关闭弹窗</button>
            <button id="ephemeral-btn" type="button">临时确认按钮</button>
          </main>
        </body></html>`)
        return
      }
      res.end(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>E2E SPA Wait</title></head><body>
        <main>
          <div id="loading">正在同步...</div>
          <div id="shadow-host"></div>
        </main>
        <script>
          const host = document.getElementById('shadow-host');
          const root = host.attachShadow({ mode: 'open' });
          const loader = document.createElement('div');
          loader.className = 'shadow-loader';
          loader.textContent = '影子加载中';
          root.appendChild(loader);
          fetch('/slow-api').then((r) => r.json()).then(() => {
            document.getElementById('loading').style.display = 'none';
            loader.remove();
            const done = document.createElement('p');
            done.className = 'shadow-done';
            done.textContent = '影子数据就绪';
            root.appendChild(done);
            history.pushState({}, '', '/orders/8848');
          });
        </script>
      </body></html>`)
    })
    await new Promise<void>((resolveListen, rejectListen) => {
      waitServer.once('error', rejectListen)
      waitServer.listen(0, '127.0.0.1', () => resolveListen())
    })
    const waitAddr = waitServer.address()
    assert(waitAddr !== null && typeof waitAddr === 'object', 'SPA wait 夹具端口分配失败')
    const waitOrigin = `http://127.0.0.1:${waitAddr.port}`

    const pairing = deps.control.pairing.create({ displayName: 'WaitSpa Harness', harnessKind: 'generic' })
    const clientId = pairing.pairing.clientId
    deps.control.grants.createFromTemplate({
      clientId,
      template: 'autobrowse',
      sessions: [sessionId],
      origins: 'all',
    })
    const mcp = await connectMcpClient(pairing.token)
    await mcp.request('initialize', {
      protocolVersion: E2E_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'wait-spa-e2e' },
    })
    let humanTabId: string | null = null
    let bgTabId: string | null = null
    try {
      // 1) 未借出人标签：真实 networkidle + textGone + Shadow DOM selectorGone/text + pushState url，全程零 CDP（I12）
      const humanOpened = await invokeOk<{ tabId: string }>('tab_open', { url: `${waitOrigin}/auto-fetch` })
      humanTabId = humanOpened.tabId
      const spaWait = parseMcpTool(
        await mcp.request('tools/call', {
          name: 'page_wait',
          arguments: {
            tabId: humanTabId,
            until: {
              load: 'networkidle',
              textGone: '正在同步...',
              selectorGone: '.shadow-loader',
              text: '影子数据就绪',
              url: '*/orders/*',
            },
            timeoutMs: 8_000,
          },
        }),
      )
      const waitDoneAt = Date.now()
      assert(spaWait.isError === false && spaWait.payload.ok, `SPA page_wait 失败：${JSON.stringify(spaWait.payload)}`)
      assert(slowApiCount >= 1 && slowApiEndedAt > 0, '未观测到慢接口 /slow-api 请求')
      assert(
        waitDoneAt - slowApiEndedAt >= 420,
        `networkidle 未等待慢接口结束后满静默窗（实测 ${waitDoneAt - slowApiEndedAt}ms）`,
      )
      assert(!deps.harness.isCdpAttached(humanTabId), '未借出人标签 page_wait(networkidle) 后严禁挂 CDP（I12）')

      // 2) 客户端自有后台标签：refGone + url 路由变化 + WAIT_TIMEOUT 零明文泄漏（S1/I20）
      const openedBg = parseMcpTool(
        await mcp.request('tools/call', {
          name: 'tab_open',
          arguments: { sessionId, url: `${waitOrigin}/ref-gone`, render: 'background' },
        }),
      )
      assert(openedBg.isError === false && openedBg.payload.ok, '打开 refGone 后台标签失败')
      bgTabId = (openedBg.payload.data as { tabId: string }).tabId

      type SnapNode = { ref: string; name: string }
      let dismissRef = ''
      let ephemeralRef = ''
      assert(
        await waitFor(async () => {
          const r = parseMcpTool(
            await mcp.request('tools/call', { name: 'page_snapshot', arguments: { tabId: bgTabId } }),
          )
          if (r.isError || !r.payload.ok) return false
          const nodes = (r.payload.data as { nodes: SnapNode[] }).nodes
          const d = nodes.find((n) => n.name === '关闭弹窗')
          const e = nodes.find((n) => n.name === '临时确认按钮')
          if (d && e) {
            dismissRef = d.ref
            ephemeralRef = e.ref
            return true
          }
          return false
        }, 6_000),
        'refGone 夹具快照未就绪',
      )
      const clicked = parseMcpTool(
        await mcp.request('tools/call', {
          name: 'page_act',
          arguments: { tabId: bgTabId, kind: 'click', ref: dismissRef },
        }),
      )
      assert(clicked.isError === false && clicked.payload.ok, `点击关闭弹窗失败：${JSON.stringify(clicked.payload)}`)

      const refGoneWait = parseMcpTool(
        await mcp.request('tools/call', {
          name: 'page_wait',
          arguments: {
            tabId: bgTabId,
            until: { refGone: ephemeralRef, url: '*/done/*' },
            timeoutMs: 4_000,
          },
        }),
      )
      assert(
        refGoneWait.isError === false && refGoneWait.payload.ok,
        `refGone + url page_wait 失败：${JSON.stringify(refGoneWait.payload)}`,
      )

      // 3) 无法满足的条件在短 timeout 后返回 WAIT_TIMEOUT（retryable: true）且 details 零文本/URL 泄漏
      const secretNeedle = 'CANARY_WAIT_SECRET_9911'
      const timedOut = parseMcpTool(
        await mcp.request('tools/call', {
          name: 'page_wait',
          arguments: {
            tabId: bgTabId,
            until: { text: secretNeedle, url: '*/never-match/*' },
            timeoutMs: 250,
          },
        }),
      )
      const timedOutErr = timedOut.payload.error as
        | { code?: string; retryable?: boolean; details?: { conditions?: string[] } }
        | undefined
      assert(
        timedOut.payload.ok === false && timedOutErr?.code === 'WAIT_TIMEOUT' && timedOutErr.retryable === true,
        `超时应返回 retryable WAIT_TIMEOUT，实际：${JSON.stringify(timedOut.payload)}`,
      )
      const errDump = JSON.stringify(timedOut.payload)
      assert(!errDump.includes(secretNeedle) && !errDump.includes('never-match'), `WAIT_TIMEOUT 泄漏明文：${errDump}`)
      assert(
        JSON.stringify(timedOutErr.details?.conditions) === JSON.stringify(['text', 'url']),
        `WAIT_TIMEOUT.details.conditions 不符：${errDump}`,
      )
    } finally {
      if (bgTabId !== null) {
        await mcp.request('tools/call', { name: 'tab_close', arguments: { tabId: bgTabId } }).catch(() => {})
      }
      mcp.close()
      if (humanTabId !== null) {
        await invoke('tab_close', { tabId: humanTabId }).catch(() => {})
      }
      await new Promise<void>((resolveClose) => waitServer.close(() => resolveClose()))
    }
  })
}

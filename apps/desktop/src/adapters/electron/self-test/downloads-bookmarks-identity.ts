/**
 * 下载链路与危险文件决定、个人数据设置分栏、Chrome 历史/书签导入、站点权限、双作用域书签、Layer 4 身份 UI 与墓碑删除自测。
 */
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { FIXTURE_HOME_TITLE } from './fixture-server'
import { assert, sleep, waitFor } from './helpers'
import type { Phase1SelfTestContext } from './types'

export async function runDownloadsBookmarksIdentitySuite(ctx: Phase1SelfTestContext): Promise<void> {
  const { deps, state, fixture, record, invokeOk, exec, shellInvoke, execOverlay, execNotice, snapshot } = ctx

  // 21. 下载记录（下载气泡数据源；文件落在隔离的下载目录）
  await record('downloads.record', async () => {
    const sessionId = snapshot().window.activeSessionId
    assert(typeof sessionId === 'string', '没有活跃身份')
    await invokeOk('nav_go', { input: `${fixture.url}/download` })
    const recorded = await waitFor(() => deps.store.listDownloads(sessionId).length >= 1)
    assert(recorded, '下载未写入 browser.db')
    await waitFor(() => snapshot().window.downloads.length >= 1)
    const download = deps.store.listDownloads(sessionId)[0]
    assert(download !== undefined, '下载记录为空')
    assert(download.savePath.includes('downloads'), `下载路径未隔离：${download.savePath}`)
    // 浮层是独立渲染器：下载气泡必须拿到主进程投影的最小数据切片，不能显示为空。
    await exec(`document.querySelector('[data-testid="address-downloads-button"]')?.click()`)
    const popoverShown = await waitFor(async () =>
      Boolean(await execOverlay(`Boolean(document.querySelector('[data-testid="downloads-popover"]'))`)),
    )
    assert(popoverShown, '下载气泡未打开')
    const popoverText = (await execOverlay(
      `document.querySelector('[data-testid="downloads-popover"]')?.innerText ?? ''`,
    )) as string
    assert(popoverText.includes('ginko-e2e-download.txt'), `下载气泡未列出文件：${popoverText}`)
    await execOverlay(
      `(() => { const panel = document.querySelector('[data-testid="downloads-popover"]'); panel?.querySelector('.shell-nav-btn')?.click(); return true })()`,
    )
  })

  // 21b. 新标签页首跳直接触发文件下载（如 signed .xls URL）：下载成功后临时空白标签自动关闭，焦点回到原标签
  await record('downloads.new-tab-auto-close', async () => {
    const sessionId = snapshot().window.activeSessionId
    assert(typeof sessionId === 'string', '没有活跃身份')
    await invokeOk('nav_go', { input: `${fixture.url}/` })
    await waitFor(() => {
      const active = snapshot().window.tabs.find((t) => t.active)
      return active !== undefined && active.title.includes(FIXTURE_HOME_TITLE)
    })
    const openerTabId = snapshot().window.tabs.find((t) => t.active)?.tabId
    assert(typeof openerTabId === 'string', '找不到原激活标签')
    const beforeTabCount = snapshot().window.tabs.length
    const beforeDownloads = deps.store.listDownloads(sessionId).length
    const beforeRecentlyClosed = deps.store.listSessionTabsState(sessionId, 'recently_closed').length

    const opened = (await invokeOk('tab_open', {
      sessionId,
      url: `${fixture.url}/download-xls?sign=e2e_sig_123`,
      activate: true,
    })) as { tabId: string }

    const downloaded = await waitFor(
      () =>
        deps.store.listDownloads(sessionId).length > beforeDownloads &&
        deps.store.listDownloads(sessionId).some((dl) => dl.savePath.includes('ginko-e2e-export')),
    )
    assert(downloaded, '新标签页下载未落库')

    const autoClosed = await waitFor(() => {
      const tabs = snapshot().window.tabs
      return (
        tabs.length === beforeTabCount &&
        !tabs.some((t) => t.tabId === opened.tabId) &&
        tabs.some((t) => t.tabId === openerTabId && t.active)
      )
    })
    assert(autoClosed, `新标签页下载后未自动关闭或未回到原标签：${JSON.stringify(snapshot().window.tabs)}`)
    const afterRecentlyClosed = deps.store.listSessionTabsState(sessionId, 'recently_closed').length
    assert(
      afterRecentlyClosed === beforeRecentlyClosed,
      `临时下载标签不应污染最近关闭栈：${beforeRecentlyClosed} -> ${afterRecentlyClosed}`,
    )
  })

  // 21a. 下载取消 / 重新下载：进行中的下载能从壳体收回，重试复用原 URL 的 will-download 链路
  await record('downloads.cancel-retry', async () => {
    const sessionId = snapshot().window.activeSessionId
    assert(typeof sessionId === 'string', '没有活跃身份')
    const before = deps.store.listDownloads(sessionId).length
    await invokeOk('nav_go', { input: `${fixture.url}/download-slow` })
    const progressing = await waitFor(() =>
      deps.store.listDownloads(sessionId).some((download) => download.state === 'progressing'),
    )
    assert(progressing, '慢速下载未进入 progressing')
    const active = deps.store.listDownloads(sessionId).find((download) => download.state === 'progressing')
    assert(active !== undefined, '找不到进行中的下载')
    await invokeOk('download_cancel', { downloadId: active.id })
    const cancelled = await waitFor(
      () => deps.store.listDownloads(sessionId).find((download) => download.id === active.id)?.state === 'cancelled',
    )
    assert(cancelled, '取消后下载状态未变为 cancelled')

    await invokeOk('download_retry', { downloadId: active.id })
    const retried = await waitFor(() => {
      const records = deps.store.listDownloads(sessionId)
      return records.length > before + 1 && records.some((download) => download.state === 'progressing')
    })
    assert(retried, '重新下载未产生新的进行中记录')
    const second = deps.store.listDownloads(sessionId).find((download) => download.state === 'progressing')
    assert(second !== undefined, '找不到重新下载的记录')
    await invokeOk('download_cancel', { downloadId: second.id })
    const settled = await waitFor(() =>
      deps.store.listDownloads(sessionId).every((download) => download.state !== 'progressing'),
    )
    assert(settled, '重新下载取消后仍有进行中的记录')
  })

  // 21c. 个人数据分栏：下载内容（Layer 4 设置弹窗 → 列表 → Esc 关闭）
  await record('personal.downloads-page', async () => {
    await invokeOk('ui_setViewMode', { mode: { kind: 'settings', section: 'downloads' } })
    const shown = await waitFor(async () =>
      Boolean(
        await execOverlay(
          `Boolean(document.querySelector('[data-testid="settings-dialog"]') && document.querySelector('[data-testid="settings-page"]') && document.querySelector('[data-testid="downloads-workspace"]'))`,
        ),
      ),
    )
    assert(shown, '下载内容设置弹窗未渲染')
    const pageText = (await execOverlay(
      `document.querySelector('[data-testid="downloads-workspace"]')?.innerText ?? ''`,
    )) as string
    assert(pageText.includes('ginko-e2e-download.txt'), `下载分栏未列出已下载文件：${pageText}`)
    await execOverlay(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))`)
    const closed = await waitFor(() =>
      snapshot().window.surfaces.every((surface) => surface.content.key !== 'settings'),
    )
    assert(closed, `Esc 后未关闭设置弹窗：${JSON.stringify(snapshot().window.surfaces)}`)
    const barBack = await waitFor(async () =>
      Boolean(await exec(`Boolean(document.querySelector('[data-testid="address-bookmarks-button"]'))`)),
    )
    assert(barBack, 'Esc 后壳层未回到浏览器（地址栏缺失）')
  })

  // 21d. 个人数据分栏：浏览历史（搜索框 + 关键词过滤 → Esc 关闭）
  await record('personal.history-page', async () => {
    const sessionId = snapshot().window.activeSessionId
    assert(typeof sessionId === 'string', '没有活跃身份')
    // 历史内容来自真实浏览落库：优先用夹具首页标题做关键词，缺失时退回首条标题 / URL。
    const seeded = deps.store.searchHistory({ sessionId, limit: 5 })
    assert(seeded.length > 0, '历史为空，无法自测浏览历史分栏')
    const homeEntry = seeded.find((entry) => entry.title.includes(FIXTURE_HOME_TITLE))
    const keyword = homeEntry !== undefined ? FIXTURE_HOME_TITLE : (seeded[0]?.title ?? '') || (seeded[0]?.url ?? '')
    assert(keyword !== '', '找不到可用的历史搜索关键词')
    await invokeOk('ui_setViewMode', { mode: { kind: 'settings', section: 'history' } })
    const shown = await waitFor(async () =>
      Boolean(
        await execOverlay(
          `Boolean(document.querySelector('[data-testid="settings-page"]') && document.querySelector('[data-testid="history-workspace"]') && document.querySelector('[data-testid="history-search-input"]'))`,
        ),
      ),
    )
    assert(shown, '浏览历史设置分栏或搜索框未渲染')
    await execOverlay(`(() => {
      const input = document.querySelector('[data-testid="history-search-input"]');
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(input, ${JSON.stringify(keyword)});
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`)
    // 去抖后列表应只剩命中关键词的条目（历史搜索是 url/title 子串匹配）。
    const filtered = await waitFor(async () => {
      const result = (await execOverlay(`(() => {
        const rows = [...document.querySelectorAll('[data-testid="history-row"]')].map((row) => row.innerText);
        return { count: rows.length, allMatch: rows.every((text) => text.includes(${JSON.stringify(keyword)})) };
      })()`)) as { count: number; allMatch: boolean }
      return result.count > 0 && result.allMatch
    })
    assert(filtered, `历史搜索未按关键词「${keyword}」过滤出条目`)
    await execOverlay(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))`)
    const closed = await waitFor(() =>
      snapshot().window.surfaces.every((surface) => surface.content.key !== 'settings'),
    )
    assert(closed, `Esc 后未关闭设置弹窗：${JSON.stringify(snapshot().window.surfaces)}`)
    const barBack = await waitFor(async () =>
      Boolean(await exec(`Boolean(document.querySelector('[data-testid="address-bookmarks-button"]'))`)),
    )
    assert(barBack, 'Esc 后壳层未回到浏览器（地址栏缺失）')
  })

  // 21e. 下载气泡页脚「查看全部下载」→ 设置弹窗（气泡消失 + Esc 关闭）
  await record('personal.popover-to-page', async () => {
    await exec(`document.querySelector('[data-testid="address-downloads-button"]')?.click()`)
    const popoverShown = await waitFor(async () =>
      Boolean(await execOverlay(`Boolean(document.querySelector('[data-testid="downloads-popover"]'))`)),
    )
    assert(popoverShown, '下载气泡未打开')
    await execOverlay(`document.querySelector('[data-testid="downloads-open-page"]')?.click()`)
    const pageShown = await waitFor(async () =>
      Boolean(
        await execOverlay(
          `Boolean(document.querySelector('[data-testid="settings-page"]') && document.querySelector('[data-testid="downloads-workspace"]'))`,
        ),
      ),
    )
    assert(pageShown, '点击「查看全部下载」后未打开下载内容设置分栏')
    const popoverGone = await waitFor(() =>
      snapshot().window.surfaces.every((surface) => surface.content.key !== 'popover:downloads'),
    )
    assert(popoverGone, '打开设置分栏后下载气泡未关闭')
    await execOverlay(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))`)
    const closed = await waitFor(() =>
      snapshot().window.surfaces.every((surface) => surface.content.key !== 'settings'),
    )
    assert(closed, `Esc 后未关闭设置弹窗：${JSON.stringify(snapshot().window.surfaces)}`)
    const barBack = await waitFor(async () =>
      Boolean(await exec(`Boolean(document.querySelector('[data-testid="address-bookmarks-button"]'))`)),
    )
    assert(barBack, 'Esc 后壳层未回到浏览器（地址栏缺失）')
  })

  // 21b. 危险文件下载：暂停 → 决定浮层 → 取消 / 放行两条路径都走决定通道
  await record('downloads.danger-decision', async () => {
    const sessionId = snapshot().window.activeSessionId
    assert(typeof sessionId === 'string', '没有活跃身份')
    const before = deps.store.listDownloads(sessionId).length

    // 取消：不产生下载记录，服务端请求已被暂停
    await invokeOk('nav_go', { input: `${fixture.url}/download-danger` })
    const cancelShown = await waitFor(() =>
      snapshot().window.decisions.some((decision) => decision.title === '危险文件下载'),
    )
    assert(cancelShown, '危险下载未生成决定浮层')
    const cancelDecision = snapshot().window.decisions.find((decision) => decision.title === '危险文件下载')
    assert(cancelDecision !== undefined, '决定浮层缺少 decision')
    const cancelTrace = cancelDecision.decisionId
    const downloadIntent = deps.auditLog
      .readAll()
      .filter((line) => line.capability === 'download' || line.decisionId === cancelTrace)
    await invokeOk('ui_resolveDecision', { decisionId: cancelDecision.decisionId, actionId: 'cancel' })
    await new Promise((resolve) => setTimeout(resolve, 200))
    assert(deps.store.listDownloads(sessionId).length === before, '取消危险下载后不应写入下载记录')

    // 放行：恢复下载并写入记录
    await invokeOk('nav_go', { input: `${fixture.url}/download-danger` })
    const allowShown = await waitFor(() =>
      snapshot().window.decisions.some((decision) => decision.title === '危险文件下载'),
    )
    assert(allowShown, '第二次危险下载未生成决定浮层')
    const allowDecision = snapshot().window.decisions.find((decision) => decision.title === '危险文件下载')
    assert(allowDecision !== undefined, '决定浮层缺少 decision')
    const allowTraceBefore = deps.auditLog.readAll().filter((line) => line.decisionId === allowDecision.decisionId)
    await invokeOk('ui_resolveDecision', { decisionId: allowDecision.decisionId, actionId: 'download' })
    const recorded = await waitFor(() => deps.store.listDownloads(sessionId).length === before + 1)
    assert(recorded, '放行危险下载后未写入下载记录')
    const allowLines = deps.auditLog.readAll().filter((line) => line.decisionId === allowDecision.decisionId)
    const traces = [...new Set(allowLines.map((line) => line.traceId).filter((id) => typeof id === 'string'))]
    assert(traces.length === 1, `危险下载放行链路 traceId 应唯一，实际 ${JSON.stringify(traces)}`)
    void downloadIntent
    void allowTraceBefore
  })

  // 22. Chrome 历史导入（只读副本 + WebKit 时间换算 + 去重）
  await record('migration.history-import', async () => {
    const sessionId = snapshot().window.activeSessionId
    assert(typeof sessionId === 'string', '没有活跃身份')
    const historyPath = join(deps.outputDir, 'ChromeHistory')
    const db = new DatabaseSync(historyPath)
    try {
      db.exec('CREATE TABLE urls (url TEXT, title TEXT, last_visit_time INTEGER)')
      const toChromeTime = (unixMs: number): number => (unixMs + 11_644_473_600_000) * 1000
      const insert = db.prepare('INSERT INTO urls (url, title, last_visit_time) VALUES (?, ?, ?)')
      insert.run('https://console.example.com/order/list', '订单列表', toChromeTime(1_700_000_000_000))
      insert.run('https://analytics.example.com/goods', '商品分析', toChromeTime(1_700_000_100_000))
      // 同一 URL 连续访问两次：应去重保留一条
      insert.run('https://analytics.example.com/goods', '商品分析', toChromeTime(1_700_000_200_000))
      insert.run('file:///etc/passwd', '非 http 记录', toChromeTime(1_700_000_300_000))
    } finally {
      db.close()
    }
    const result = deps.chromeImporter.importHistoryFile(sessionId, historyPath)
    assert(result.ok, `历史导入失败：${result.messages.join('；')}`)
    assert(result.imported === 2, `期望导入 2 条（去重 + 过滤非 http），实际 ${result.imported}`)
    const entries = deps.store.searchHistory({ sessionId, limit: 10 })
    assert(
      entries.some((entry) => entry.url === 'https://console.example.com/order/list'),
      '历史未写入 browser.db',
    )
    assert(!entries.some((entry) => entry.url.startsWith('file:')), '非 http(s) 记录不应入库')
  })

  // 23. Chrome 书签导入（解析层 + Store + 书签栏渲染）
  await record('migration.bookmarks-import', async () => {
    const sessionId = snapshot().window.activeSessionId
    assert(typeof sessionId === 'string', '没有活跃身份')
    const filePath = join(deps.outputDir, 'chrome-bookmarks.html')
    const validPng =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg=='
    writeFileSync(
      filePath,
      `<!DOCTYPE NETSCAPE-Bookmark-file-1><META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">
<DL><p>
  <DT><H3 PERSONAL_TOOLBAR_FOLDER="true">书签栏</H3>
  <DL><p>
  <DT><H3>后台</H3>
  <DL><p>
    <DT><A HREF="https://console.example.com/" ADD_DATE="1700000000">控制台首页</A>
    <DT><A HREF="https://analytics.example.com/" ADD_DATE="1700000001">数据看板</A>
  </DL><p>
  <DT><A HREF="https://console.example.com/" ADD_DATE="1700000002" ICON="${validPng}">控制台首页（重复）</A>
  </DL><p>
</DL><p>`,
    )
    const imported = deps.chromeImporter.importBookmarksFile(sessionId, filePath, 'html')
    assert(imported.ok, `书签导入失败：${imported.messages.join('；')}`)
    // Phase B 去重粒度改为「同一父文件夹内相同 URL」：根与「后台」下各一条，均保留。
    assert(imported.imported === 3, `期望导入 3 条（同父去重），实际 ${imported.imported}`)
    const bookmarks = deps.store.listBookmarks(sessionId)
    assert(bookmarks.length >= 3, '书签未写入 browser.db')
    await invokeOk('settings_update', { patch: { bookmarkBarVisible: true } })
    const barShown = await waitFor(async () =>
      Boolean(
        await exec(
          `Boolean(document.querySelector('[data-testid="bookmark-bar"]')?.innerText.includes('后台') && document.querySelector('[data-testid="bookmark-bar"] img.shell-site-favicon'))`,
        ),
      ),
    )
    assert(barShown, '书签栏未渲染导入的书签或站点图标')
    const tree = await invokeOk<{ nodes: Array<{ root: string; kind: string; title: string }> }>('bookmark_tree', {})
    assert(
      tree.nodes.some((node) => node.root === 'toolbar' && node.kind === 'folder' && node.title === '后台'),
      'bookmark_tree 未返回 toolbar 文件夹',
    )
    await invokeOk('settings_update', { patch: { bookmarkBarVisible: false } })
    await invokeOk('ui_setViewMode', { mode: { kind: 'settings', section: 'bookmarks' } })
    const managerShown = await waitFor(async () =>
      Boolean(
        await execOverlay(
          `Boolean(document.querySelector('[data-testid="settings-page"]') && document.querySelector('[data-testid="bookmarks-workspace"]'))`,
        ),
      ),
    )
    assert(managerShown, '书签管理器设置分栏未渲染')
    const managerText = (await execOverlay(
      `document.querySelector('[data-testid="bookmarks-workspace"]')?.innerText ?? ''`,
    )) as string
    assert(managerText.includes('后台'), '书签管理器未渲染书签树内容')
    await execOverlay(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))`)
    const closedBookmarks = await waitFor(() =>
      snapshot().window.surfaces.every((surface) => surface.content.key !== 'settings'),
    )
    assert(closedBookmarks, '书签管理器返回后未关闭设置弹窗')
    const backToBrowse = await waitFor(async () =>
      Boolean(await exec(`Boolean(document.querySelector('[data-testid="address-input"]'))`)),
    )
    assert(backToBrowse, '书签管理器返回后未回到浏览态')
  })

  // 23a. 站点设备权限：白名单可列出、可逐项撤销
  await record('permissions.list-revoke', async () => {
    const sessionId = snapshot().window.activeSessionId
    assert(typeof sessionId === 'string', '没有活跃身份')
    const origin = new URL(fixture.url).origin
    deps.harness.sessionHost.persistDevicePermission(sessionId, origin, 'camera')
    deps.harness.sessionHost.persistDevicePermission(sessionId, origin, 'microphone')
    const listed = await invokeOk<{ grants: Array<{ origin: string; permissions: string[] }> }>('permission_list', {})
    const grant = listed.grants.find((item) => item.origin === origin)
    assert(grant !== undefined, 'permission_list 未返回刚写入的授权')
    assert(
      grant.permissions.includes('camera') && grant.permissions.includes('microphone'),
      `授权项不全：${JSON.stringify(grant.permissions)}`,
    )
    // 地址栏权限入口：http(s) 页面常驻，打开后能看到刚写入的授权并可撤销
    await invokeOk('nav_go', { input: `${fixture.url}/` })
    const navigated = await waitFor(() => snapshot().window.tabs.find((tab) => tab.active)?.url === `${fixture.url}/`)
    assert(navigated, '权限面板夹具页未加载')
    const opened = await exec(
      `(() => { const button = document.querySelector('[data-testid="address-permissions-button"]'); if (button === null) return false; button.click(); return true })()`,
    )
    assert(opened === true, '地址栏缺少站点权限入口')
    const panelShown = await waitFor(async () =>
      Boolean(await execOverlay(`Boolean(document.querySelector('[data-testid="permissions-popover"]'))`)),
    )
    assert(panelShown, '站点权限面板未打开')
    const listedCamera = await waitFor(async () => {
      const text = (await execOverlay(
        `document.querySelector('[data-testid="permissions-popover"]')?.innerText ?? ''`,
      )) as string
      return text.includes('使用摄像头')
    })
    const panelText = (await execOverlay(
      `document.querySelector('[data-testid="permissions-popover"]')?.innerText ?? ''`,
    )) as string
    assert(listedCamera && panelText.includes('使用摄像头'), `权限面板未列出摄像头：${panelText}`)
    await execOverlay(
      `(() => { const panel = document.querySelector('[data-testid="permissions-popover"]'); panel?.querySelector('.shell-nav-btn')?.click(); return true })()`,
    )
    await waitFor(async () =>
      Boolean(await execOverlay(`!document.querySelector('[data-testid="permissions-popover"]')`)),
    )

    await invokeOk('permission_revoke', { origin, permission: 'camera' })
    const afterOne = await invokeOk<{ grants: Array<{ origin: string; permissions: string[] }> }>('permission_list', {})
    const remaining = afterOne.grants.find((item) => item.origin === origin)
    assert(remaining?.permissions.includes('camera') !== true, '撤销单项后仍返回 camera')
    assert(remaining?.permissions.includes('microphone') === true, '撤销单项时误删了 microphone')
    await invokeOk('permission_revoke', { origin })
    const afterAll = await invokeOk<{ grants: Array<{ origin: string }> }>('permission_list', {})
    assert(
      afterAll.grants.every((item) => item.origin !== origin),
      '全部撤销后仍返回该站点',
    )
  })

  // 23b. 书签位置空洞：删掉中间一条后仍能继续收藏（不能撞同级 position 唯一索引）
  await record('bookmarks.position-hole', async () => {
    const sessionId = snapshot().window.activeSessionId
    assert(typeof sessionId === 'string', '没有活跃身份')
    const before = deps.store
      .listBookmarkTree(sessionId)
      .filter((node) => node.root === 'toolbar' && node.parentId === '' && node.kind === 'url')
    for (const index of [0, 1, 2]) {
      await invokeOk('bookmark_add', { title: `位置空洞 ${index}`, url: `https://position.example/${index}` })
    }
    const added = deps.store
      .listBookmarkTree(sessionId)
      .filter((node) => node.parentId === '' && node.root === 'toolbar' && node.kind === 'url')
      .filter((node) => !before.some((existing) => existing.id === node.id))
    assert(added.length === 3, `期望新增 3 条书签，实际 ${added.length}`)
    const middle = added[1]
    assert(middle !== undefined, '缺少中间书签')
    await invokeOk('bookmark_remove', { bookmarkId: middle.id })
    // 删除后剩余 position 为 0,2（空洞）：再收藏必须成功且落在 MAX+1
    await invokeOk('bookmark_add', { title: '位置空洞 3', url: 'https://position.example/3' })
    const remaining = deps.store
      .listBookmarkTree(sessionId)
      .filter((node) => node.parentId === '' && node.root === 'toolbar' && node.kind === 'url')
      .filter((node) => !before.some((existing) => existing.id === node.id))
    assert(remaining.length === 3, `删除中间书签后新增失败（剩 ${remaining.length} 条）`)
    for (const node of remaining) await invokeOk('bookmark_remove', { bookmarkId: node.id })
  })

  await record('bookmarks.dual-scope', async () => {
    const originalSessionId = snapshot().window.activeSessionId
    assert(typeof originalSessionId === 'string', '没有活跃身份')
    const created = await invokeOk<{ sessionId: string }>('session_create', {
      name: '书签双作用域验证',
      color: 'azure',
    })
    const altSessionId = created.sessionId
    const addedGlobal = await invokeOk<{ bookmark: { bookmarkId: string } }>('bookmark_add', {
      scope: 'global',
      title: '全局验收链接',
      url: 'https://global-bookmark.example/',
    })
    const addedSession = await invokeOk<{ bookmark: { bookmarkId: string } }>('bookmark_add', {
      scope: 'session',
      sessionId: originalSessionId,
      title: '原身份专属链接',
      url: 'https://session-bookmark.example/',
    })
    await invokeOk('settings_update', { patch: { bookmarkBarVisible: true } })
    await invokeOk('session_switch', { sessionId: altSessionId })
    const barOk = await waitFor(async () =>
      Boolean(
        await exec(
          `(() => {
            const bar = document.querySelector('[data-testid="bookmark-bar"]');
            if (!bar) return false;
            const text = bar.innerText;
            return text.includes('全局验收链接') && !text.includes('原身份专属链接');
          })()`,
        ),
      ),
    )
    assert(barOk, '切换身份后书签栏未保留全局书签或未隔离原身份书签')
    await invokeOk('session_switch', { sessionId: originalSessionId })
    // 删除临时身份后，全局书签必须完好无损（0061 / 0020）
    const pendingDel = await shellInvoke<{ ok: true; pending?: boolean; decisionId?: string }>('session_delete', {
      sessionId: altSessionId,
    })
    if (pendingDel.pending === true && typeof pendingDel.decisionId === 'string') {
      await shellInvoke('ui_resolveDecision', { decisionId: pendingDel.decisionId, actionId: 'delete' })
      const deleted = await waitFor(() => deps.store.getSession(altSessionId) === null)
      assert(deleted, '删除临时身份超时，身份仍未移除')
    }
    const afterDeleteTree = await invokeOk<{ nodes: Array<{ bookmarkId: string }> }>('bookmark_tree', {
      scope: 'global',
    })
    assert(
      afterDeleteTree.nodes.some((node) => node.bookmarkId === addedGlobal.bookmark.bookmarkId),
      '删除其他身份后全局书签意外丢失',
    )
    // 清理测试书签与书签栏状态
    await invokeOk('bookmark_remove', { bookmarkId: addedGlobal.bookmark.bookmarkId })
    await invokeOk('bookmark_remove', { bookmarkId: addedSession.bookmark.bookmarkId })
    await invokeOk('settings_update', { patch: { bookmarkBarVisible: false } })
  })

  // 24. 身份编辑器字段（渲染在真 Layer 4 透明浮层视图内，且不隐藏 Layer 1 网页）
  await record('ui.identity-editor-fields', async () => {
    const hasMoreAction = Boolean(
      await exec(
        `Boolean(document.querySelector('[data-testid="session-more-menu"]') && document.querySelector('[data-testid="session-pin-toggle"]'))`,
      ),
    )
    assert(hasMoreAction, '侧栏会话行缺少原位固定钮或更多操作入口')
    const sessionId = snapshot().window.activeSessionId
    await invokeOk('ui_openSurface', {
      surface: {
        band: 'modal',
        content: { key: 'identity-editor', props: { mode: 'edit', sessionId } },
      },
    })
    const visible = await waitFor(async () =>
      Boolean(
        await execOverlay(
          `Boolean(document.querySelector('[data-testid="identity-proxy-mode"]') && document.querySelector('[data-testid="identity-user-agent"]'))`,
        ),
      ),
    )
    assert(visible, 'Layer 4 身份编辑器缺少代理 / UA 字段')
    await execOverlay(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))`)
    await sleep(150)
  })

  // 24b. 身份暴露面浮层（0063 第四项：渲染在真 Layer 4 浮层视图内，经 overlay 白名单调用 session_inspectExposure）
  await record('ui.identity-exposure-layer4', async () => {
    const sessionId = snapshot().window.activeSessionId
    assert(sessionId !== null, '缺少当前身份')
    await invokeOk('ui_openSurface', {
      surface: {
        band: 'modal',
        content: { key: 'identity-exposure', props: { sessionId } },
      },
    })
    const loadedInOverlay = await waitFor(async () =>
      Boolean(
        await execOverlay(
          `Boolean(document.querySelector('[data-testid="identity-exposure-panel"]') && document.querySelector('[data-testid="identity-exposure-probe"]'))`,
        ),
      ),
    )
    assert(loadedInOverlay, 'Layer 4 身份暴露面浮层未挂载或 session_inspectExposure 未返回')
    const leakedInChrome = Boolean(
      await exec(`Boolean(document.querySelector('[data-testid="identity-exposure-panel"]'))`),
    )
    assert(!leakedInChrome, '身份暴露面不应残留于 chrome 文档本地 DOM')
    await execOverlay(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))`)
    await waitFor(() => !snapshot().window.surfaces.some((item) => item.content.key === 'identity-exposure'))
  })

  // 25. 壳层交互（DOM 驱动）：左侧会话列表 + -> Layer 4 新建身份 -> 保存
  await record('ui.create-identity-flow', async () => {
    await exec(`document.querySelector('[data-testid="create-identity"]')?.click()`)
    const editorVisible = await waitFor(async () =>
      Boolean(await execOverlay(`Boolean(document.querySelector('[data-testid="identity-name-input"]'))`)),
    )
    assert(editorVisible, 'Layer 4 新建身份表单未打开')
    const typed = await execOverlay(`(() => {
      const input = document.querySelector('[data-testid="identity-name-input"]');
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(input, 'UI 测试身份');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      return input.value;
    })()`)
    assert(typed === 'UI 测试身份', `名称未写入输入框：${String(typed)}`)
    await execOverlay(`document.querySelector('[data-testid="identity-save"]')?.click()`)
    const created = await waitFor(() => snapshot().sessions.some((session) => session.name === 'UI 测试身份'), 10_000)
    assert(created, 'UI 创建的身份未进入快照')
    await execOverlay(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))`)
  })

  // 26. 两段式墓碑删除第一段：删身份 -> 写墓碑（purged_at = NULL）
  await record('session.delete-writes-tombstone', async () => {
    const target = snapshot().sessions.find((session) => session.name === 'UI 测试身份')
    assert(target !== undefined, '找不到待删除的 UI 测试身份')
    // 真实 IPC 链路：intent 先落盘，能力返回 deferred，人工解析后再写 confirmed 终态
    const pending = await shellInvoke<{ ok: true; pending?: boolean; decisionId?: string }>('session_delete', {
      sessionId: target.id,
    })
    assert(pending.pending === true, '删除身份应先生成安全决定浮层')
    assert(typeof pending.decisionId === 'string', '删除身份未返回 decisionId')
    await shellInvoke('ui_resolveDecision', { decisionId: pending.decisionId, actionId: 'delete' })
    const written = await waitFor(() => deps.store.listPendingTombstones().some((item) => item.sessionId === target.id))
    assert(written, '确认删除后未写入待清理墓碑')
    const tombstone = deps.store.listPendingTombstones().find((item) => item.sessionId === target.id)
    assert(tombstone !== undefined, '删除后未写入待清理墓碑')
    assert(tombstone.purgedAt === null, '在线阶段墓碑 purged_at 应为 NULL')

    // 审计保真：deferred → confirmed 终态，且决定参数没有被脱敏白名单丢掉
    const confirmedWritten = await waitFor(() =>
      deps.auditLog
        .readAll()
        .some(
          (line) =>
            line.phase === 'intent' &&
            line.capability === 'session_delete.confirmed' &&
            line.paramsRedacted.decisionId === pending.decisionId,
        ),
    )
    assert(confirmedWritten, '缺少 session_delete.confirmed 终态审计')
    const lines = deps.auditLog.readAll()
    const requestIntent = lines.find(
      (line) =>
        line.phase === 'intent' && line.capability === 'session_delete' && line.paramsRedacted.sessionId === target.id,
    )
    assert(requestIntent !== undefined, '缺少 session_delete 的 intent 行')
    const deferred = lines.find((line) => line.phase === 'result' && line.originAuditId === requestIntent.auditId)
    assert(
      deferred?.resultState === 'deferred',
      `session_delete 应记 deferred，实际 ${deferred?.resultState ?? '缺失'}`,
    )
    assert(deferred.decisionId === pending.decisionId, 'deferred result 未带 decisionId')
    const resolveIntent = lines.find(
      (line) =>
        line.phase === 'intent' &&
        line.capability === 'ui_resolveDecision' &&
        line.paramsRedacted.decisionId === pending.decisionId,
    )
    assert(resolveIntent !== undefined, 'ui_resolveDecision 审计缺少 decisionId/actionId')
    assert(resolveIntent.paramsRedacted.actionId === 'delete', 'ui_resolveDecision 审计缺少 actionId')
    const confirmedIntent = lines.find(
      (line) =>
        line.phase === 'intent' &&
        line.capability === 'session_delete.confirmed' &&
        line.paramsRedacted.decisionId === pending.decisionId,
    )
    assert(confirmedIntent !== undefined, '缺少 session_delete.confirmed intent')
    assert(confirmedIntent.originAuditId === requestIntent.auditId, 'confirmed 未关联原始 intent')
    assert(confirmedIntent.paramsRedacted.actionId === 'delete', 'confirmed 审计缺少 actionId')
    const confirmedResult = lines.find(
      (line) => line.phase === 'result' && line.originAuditId === confirmedIntent.auditId,
    )
    assert(confirmedResult?.resultState === 'succeeded', 'confirmed 终态未记成功')

    state.latestDeleted = { sessionId: target.id, storagePath: tombstone.storagePath }
  })

  // 46b. 通知平面：独立视图恒居最顶、可见、不隐藏网页，关闭后几何归零
  await record('layout.notice-plane-visible', async () => {
    const windowId = deps.harness.windowManager.focusedWindowId()
    assert(windowId !== null, '没有活动窗口')
    const window = deps.harness.windowManager.windowHandleFor(windowId)
    assert(window !== null, '窗口不存在')
    const raised = await invokeOk<{ noticeId: string }>('notice_raise', {
      severity: 'info',
      message: 'E2E 通知平面可见性',
      untrusted: true,
    })
    const shown = await waitFor(async () =>
      Boolean(await execNotice(`Boolean(document.querySelector('[data-testid="notice-stack"]'))`)),
    )
    assert(shown, '通知平面未渲染提示')
    const marked = await waitFor(async () => Boolean(await execNotice(`document.body.innerText.includes('不可信')`)))
    assert(marked, 'untrusted 提示未带不可信角标')
    const bounds = deps.harness.windowManager.noticePlaneBoundsFor(windowId)
    assert(bounds !== null && bounds.width > 0 && bounds.height > 0, `通知平面几何未激活：${JSON.stringify(bounds)}`)
    const children = window.contentView.children ?? []
    const top = children[children.length - 1]
    assert((top?.getBounds().width ?? 0) > 0, '通知平面不是 contentView 最顶层')
    const pageStillVisible = children.some((child) => {
      const box = child.getBounds()
      return child !== top && box.width > 0 && box.height > 0 && box.y > 0
    })
    assert(pageStillVisible, '通知显示期间网页平面被隐藏')
    await invokeOk('notice_dismiss', { noticeId: raised.noticeId })
    const collapsed = await waitFor(
      () => (deps.harness.windowManager.noticePlaneBoundsFor(windowId)?.width ?? -1) === 0,
    )
    assert(collapsed, '通知关闭后平面未归零')
  })
}

/**
 * 新标签页首跳直接触发文件下载（如 `window.open('https://example.com/abc.xls?sign=xxxxx')` / `target="_blank"`）
 * 的自动关闭回归测试：
 * 1. 前台新标签页首跳下载：自动关闭该空白临时标签、焦点回到原标签（非末尾标签）、不污染最近关闭栈；
 * 2. 后台新标签页首跳下载（Cmd/Ctrl+点击）：静默关闭，不干扰当前激活标签；
 * 3. 连续打开多个下载新标签：链式继承真实原标签，全部关闭后仍回到原标签；
 * 4. 危险扩展名新标签下载：弹确认决定并关闭背后无用空白页，不作废窗口级决定；
 * 5. 已提交网页导航的标签 / 报错页标签 / 固定标签 / 借出标签 / 客户端标签触发下载：一律不关闭；
 * 6. 会话唯一标签首跳下载：关闭后补起始页标签，避免窗口进入无激活标签死态。
 */
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DownloadItem, Session as ElectronSession, WebContents } from 'electron'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ManualClock, MemoryBrowserStore, newId } from '@ginko/browser-core'
import { createBedrockContext } from '../../src/main/bedrock/context'
import { wireWillDownloadOf } from '../../src/main/bedrock/session-host-mount'
import type { SessionPartitionHost } from '../../src/adapters/partition'
import { downloadsPlugin } from '../../src/main/plugins/downloads'

let nextFakeWebContentsId = 1000

function createFakeWebContents() {
  const id = nextFakeWebContentsId++
  let destroyed = false
  const emitter = new EventEmitter()
  return Object.assign(emitter, {
    id,
    loadURL: vi.fn(async () => undefined),
    setUserAgent: vi.fn(),
    setWindowOpenHandler: vi.fn(),
    setWebRTCIPHandlingPolicy: vi.fn(),
    setBackgroundThrottling: vi.fn(),
    setAudioMuted: vi.fn(),
    setZoomFactor: vi.fn(),
    setFrameRate: vi.fn(),
    focus: vi.fn(),
    stop: vi.fn(),
    stopFindInPage: vi.fn(),
    isDestroyed: () => destroyed,
    getURL: () => '',
    getTitle: () => '',
    navigationHistory: { canGoBack: () => false, canGoForward: () => false },
    close: vi.fn(() => {
      destroyed = true
      emitter.emit('destroyed')
    }),
  })
}

vi.mock('electron', () => ({
  app: undefined,
  shell: { openPath: vi.fn(async () => ''), showItemInFolder: vi.fn() },
  ipcMain: { on: () => {}, removeListener: () => {} },
  nativeTheme: { shouldUseDarkColors: false, themeSource: 'system', on: () => {}, off: () => {} },
  nativeImage: { createFromBitmap: () => ({}), createFromBuffer: () => ({}) },
  clipboard: { writeText: vi.fn() },
  Menu: { buildFromTemplate: vi.fn(() => ({ popup: vi.fn() })) },
  WebContentsView: class FakeWebContentsView {
    readonly webContents = createFakeWebContents()
  },
  BrowserWindow: class FakeBrowserWindow {
    readonly webContents = createFakeWebContents()
    destroy = vi.fn()
  },
}))

const tempDirs: string[] = []
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

type FakeDownload = DownloadItem & {
  setSavePath: ReturnType<typeof vi.fn>
  cancel: ReturnType<typeof vi.fn>
  pause: ReturnType<typeof vi.fn>
  resume: ReturnType<typeof vi.fn>
}

function makeFakeDownloadItem(fileName: string, url: string): FakeDownload {
  const emitter = new EventEmitter()
  const item = Object.assign(emitter, {
    getFilename: () => fileName,
    getURL: () => url,
    getURLChain: () => [url],
    getTotalBytes: () => 256,
    getReceivedBytes: () => 0,
    setSavePath: vi.fn(),
    cancel: vi.fn(),
    pause: vi.fn(),
    resume: vi.fn(),
  })
  return item as unknown as FakeDownload
}

const flushMacrotask = () => new Promise<void>((resolve) => setTimeout(resolve, 10))

async function createHarness() {
  const dir = mkdtempSync(join(tmpdir(), 'ginko-dl-tab-close-'))
  tempDirs.push(dir)
  const clock = new ManualClock(1_700_000_000_000)
  const store = new MemoryBrowserStore()
  const audits: Array<{ type: string; [key: string]: unknown }> = []

  const bedrock = createBedrockContext({
    store,
    clock,
    partitions: {} as SessionPartitionHost,
    paths: {
      userDataDir: dir,
      sessionDataDir: join(dir, 'sessions'),
      shellEntry: { type: 'url', url: 'about:blank' },
      preloadPath: join(dir, 'preload.js'),
      mcpSocketPath: join(dir, 'mcp.sock'),
      mcpBridgePath: join(dir, 'mcp.js'),
      trayIconPath: join(dir, 'tray.png'),
    },
    bootFlags: { lastRunClean: true, bookmarksTreeUpgraded: false },
    chromeImporter: {} as never,
    onAudit: (event) => audits.push(event),
  })

  const dlFiber = bedrock.ctx.plugin(downloadsPlugin)
  await dlFiber.await()

  const sessionId = newId('ses', clock.now())
  const session = bedrock.sessionHost.sessions.create(
    {
      name: '默认身份',
      storagePath: join(dir, 'sessions', 'Partitions', 'session', sessionId),
    },
    { id: sessionId },
  )
  const electronSession = new EventEmitter()
  bedrock.sessionHost.electronSessions.set(session.id, electronSession as unknown as ElectronSession)
  wireWillDownloadOf(bedrock.sessionHost, bedrock.ctx, session.id, electronSession as never)
  bedrock.ctx.emit('ginko:session/mounted', session.id, electronSession as unknown as ElectronSession)

  const runtime = bedrock.sessionHost.sessionRuntime.ensure(session.id)
  return { dir, clock, store, bedrock, audits, session, electronSession, runtime }
}

describe('打开新标签页下载文件的临时空白标签自动关闭', () => {
  it('前台新标签首跳触发下载后自动关闭、焦点归还原标签且不进入最近关闭栈', async () => {
    const h = await createHarness()
    const openerTab = h.runtime.openHumanTab(h.session.id, 'https://example.com/orders')
    ;(h.runtime.webContentsFor(openerTab.tabId) as unknown as EventEmitter).emit(
      'did-navigate',
      {},
      'https://example.com/orders',
    )
    const otherTab = h.runtime.openHumanTab(h.session.id, 'https://example.com/settings')
    ;(h.runtime.webContentsFor(otherTab.tabId) as unknown as EventEmitter).emit(
      'did-navigate',
      {},
      'https://example.com/settings',
    )
    // 回到非末尾的 openerTab 再触发新标签下载
    h.runtime.activateTab(openerTab.tabId)

    const dlUrl = 'https://example.com/abc.xls?sign=xxxxx'
    const dlTab = h.runtime.openHumanTab(h.session.id, dlUrl, { activate: true })
    expect(h.runtime.activeTabId).toBe(dlTab.tabId)

    const dlWc = h.runtime.webContentsFor(dlTab.tabId) as unknown as WebContents & { close: ReturnType<typeof vi.fn> }
    const item = makeFakeDownloadItem('abc.xls', dlUrl)
    h.electronSession.emit('will-download', {}, item, dlWc)

    // will-download 同步阶段先接管保存路径与落库，再在下一宏任务关闭空白标签
    expect(item.setSavePath).toHaveBeenCalledTimes(1)
    expect(h.store.listDownloads(h.session.id)).toHaveLength(1)

    await flushMacrotask()

    expect(h.runtime.peekEntry(dlTab.tabId)).toBeUndefined()
    expect(dlWc.close).toHaveBeenCalledTimes(1)
    expect(h.runtime.activeTabId).toBe(openerTab.tabId)
    expect(h.bedrock.sessionHost.tabs.listRecentlyClosed(h.session.id)).toHaveLength(0)
    expect(h.audits).toContainEqual(
      expect.objectContaining({ type: 'download_tab_auto_closed', sessionId: h.session.id, tabId: dlTab.tabId }),
    )
  })

  it('后台新标签（Cmd/Ctrl+点击）首跳触发下载后静默关闭，不改变当前激活标签', async () => {
    const h = await createHarness()
    const openerTab = h.runtime.openHumanTab(h.session.id, 'https://example.com/list')
    ;(h.runtime.webContentsFor(openerTab.tabId) as unknown as EventEmitter).emit(
      'did-navigate',
      {},
      'https://example.com/list',
    )

    const bgDlTab = h.runtime.openHumanTab(h.session.id, 'https://example.com/export.xlsx?sign=bg', {
      activate: false,
    })
    expect(h.runtime.activeTabId).toBe(openerTab.tabId)

    const item = makeFakeDownloadItem('export.xlsx', 'https://example.com/export.xlsx?sign=bg')
    h.electronSession.emit('will-download', {}, item, h.runtime.webContentsFor(bgDlTab.tabId))

    await flushMacrotask()

    expect(h.runtime.peekEntry(bgDlTab.tabId)).toBeUndefined()
    expect(h.runtime.activeTabId).toBe(openerTab.tabId)
    expect(h.bedrock.sessionHost.tabs.listRecentlyClosed(h.session.id)).toHaveLength(0)
  })

  it('连续打开多个下载新标签时均继承真实原标签，全部关闭后焦点仍回到原标签', async () => {
    const h = await createHarness()
    const openerTab = h.runtime.openHumanTab(h.session.id, 'https://example.com/batch')
    ;(h.runtime.webContentsFor(openerTab.tabId) as unknown as EventEmitter).emit(
      'did-navigate',
      {},
      'https://example.com/batch',
    )
    const tailTab = h.runtime.openHumanTab(h.session.id, 'https://example.com/tail')
    ;(h.runtime.webContentsFor(tailTab.tabId) as unknown as EventEmitter).emit(
      'did-navigate',
      {},
      'https://example.com/tail',
    )
    h.runtime.activateTab(openerTab.tabId)

    const dlTab1 = h.runtime.openHumanTab(h.session.id, 'https://example.com/a.xls?sign=1', { activate: true })
    const dlTab2 = h.runtime.openHumanTab(h.session.id, 'https://example.com/b.xls?sign=2', { activate: true })

    h.electronSession.emit(
      'will-download',
      {},
      makeFakeDownloadItem('a.xls', 'https://example.com/a.xls?sign=1'),
      h.runtime.webContentsFor(dlTab1.tabId),
    )
    h.electronSession.emit(
      'will-download',
      {},
      makeFakeDownloadItem('b.xls', 'https://example.com/b.xls?sign=2'),
      h.runtime.webContentsFor(dlTab2.tabId),
    )

    await flushMacrotask()

    expect(h.runtime.peekEntry(dlTab1.tabId)).toBeUndefined()
    expect(h.runtime.peekEntry(dlTab2.tabId)).toBeUndefined()
    expect(h.runtime.activeTabId).toBe(openerTab.tabId)
  })

  it('危险扩展名新标签下载：弹确认决定并关闭背后空白标签，确认决定保持待决', async () => {
    const h = await createHarness()
    const openerTab = h.runtime.openHumanTab(h.session.id, 'https://example.com/releases')
    ;(h.runtime.webContentsFor(openerTab.tabId) as unknown as EventEmitter).emit(
      'did-navigate',
      {},
      'https://example.com/releases',
    )

    const dangerTab = h.runtime.openHumanTab(h.session.id, 'https://example.com/setup.exe?sign=x', { activate: true })
    const dangerItem = makeFakeDownloadItem('setup.exe', 'https://example.com/setup.exe?sign=x')
    h.electronSession.emit('will-download', {}, dangerItem, h.runtime.webContentsFor(dangerTab.tabId))

    expect(dangerItem.pause).toHaveBeenCalledTimes(1)
    expect(h.bedrock.windowManager.decisions.listPending()).toHaveLength(1)

    await flushMacrotask()

    expect(h.runtime.peekEntry(dangerTab.tabId)).toBeUndefined()
    expect(h.runtime.activeTabId).toBe(openerTab.tabId)
    expect(h.bedrock.windowManager.decisions.listPending()).toHaveLength(1)
  })

  it('已提交网页、已展示错误页、已固定、已借出或客户端标签触发下载时均不自动关闭', async () => {
    const h = await createHarness()

    // 1. 已提交导航的普通页面同页下载
    const committedTab = h.runtime.openHumanTab(h.session.id, 'https://example.com/page')
    ;(h.runtime.webContentsFor(committedTab.tabId) as unknown as EventEmitter).emit(
      'did-navigate',
      {},
      'https://example.com/page',
    )
    h.electronSession.emit(
      'will-download',
      {},
      makeFakeDownloadItem('same-tab.xls', 'https://example.com/same-tab.xls'),
      h.runtime.webContentsFor(committedTab.tabId),
    )

    // 2. 初始导航失败已转错误页的标签
    const failedTab = h.runtime.openHumanTab(h.session.id, 'https://example.com/broken')
    ;(h.runtime.webContentsFor(failedTab.tabId) as unknown as EventEmitter).emit(
      'did-fail-load',
      {},
      -105,
      'ERR_NAME_NOT_RESOLVED',
      'https://example.com/broken',
      true,
    )
    h.electronSession.emit(
      'will-download',
      {},
      makeFakeDownloadItem('after-fail.xls', 'https://example.com/after-fail.xls'),
      h.runtime.webContentsFor(failedTab.tabId),
    )

    // 3. 固定标签
    const pinnedTab = h.runtime.openHumanTab(h.session.id, 'https://example.com/pinned.xls')
    h.runtime.togglePin(pinnedTab.tabId)
    h.electronSession.emit(
      'will-download',
      {},
      makeFakeDownloadItem('pinned.xls', 'https://example.com/pinned.xls'),
      h.runtime.webContentsFor(pinnedTab.tabId),
    )

    // 4. 客户端标签
    const clientTab = h.runtime.openClientTab(h.session.id, 'client_1', {
      url: 'https://example.com/client.xls',
      render: 'visible',
    })
    h.electronSession.emit(
      'will-download',
      {},
      makeFakeDownloadItem('client.xls', 'https://example.com/client.xls'),
      h.runtime.webContentsFor(clientTab.tabId),
    )

    await flushMacrotask()

    expect(h.runtime.peekEntry(committedTab.tabId)).toBeDefined()
    expect(h.runtime.peekEntry(failedTab.tabId)).toBeDefined()
    expect(h.runtime.peekEntry(pinnedTab.tabId)).toBeDefined()
    expect(h.runtime.peekEntry(clientTab.tabId)).toBeDefined()
  })

  it('会话唯一标签首跳下载关闭后自动补一张空白/起始页标签', async () => {
    const h = await createHarness()
    const onlyTab = h.runtime.openHumanTab(h.session.id, 'https://example.com/only.xls?sign=solo', { activate: true })

    h.electronSession.emit(
      'will-download',
      {},
      makeFakeDownloadItem('only.xls', 'https://example.com/only.xls?sign=solo'),
      h.runtime.webContentsFor(onlyTab.tabId),
    )

    await flushMacrotask()

    expect(h.runtime.peekEntry(onlyTab.tabId)).toBeUndefined()
    const remaining = h.runtime.listForSession(h.session.id)
    expect(remaining).toHaveLength(1)
    expect(remaining[0]?.tabId).not.toBe(onlyTab.tabId)
    expect(h.runtime.activeTabId).toBe(remaining[0]?.tabId)
  })
})

/**
 * Wave 2A 单测：受控标签 `will-download` 外域三档隔离（`security.md` S3）。
 * - 绑定平台包的受控标签：白名单 `origins` / `download.allowedHosts` 放行，未声明外域与跳转越界中止并审计
 *   `download_blocked_unlisted_host`，非 `http(s)` 协议中止并审计 `download_blocked_protocol`；
 * - 未借出人类 ① 标签：保持既有行为（外域放行、危险扩展名弹确认决定）；
 * - 未绑包的通用 `generic` 受控标签：仅拦非 `http(s)`，外域正常下载并保留危险扩展名确认决定。
 */
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DownloadItem, Session as ElectronSession, WebContents } from 'electron'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ManualClock, MemoryBrowserStore } from '@ginko/browser-core'
import { createBedrockContext } from '../../src/main/bedrock/context'
import { wireWillDownloadOf } from '../../src/main/bedrock/session-host-mount'
import type { SessionPartitionHost } from '../../src/adapters/partition'
import { downloadsPlugin } from '../../src/main/plugins/downloads'
import { PKG_DOWNLOAD_POLICIES_SETTING_KEY } from '../../src/main/plugins/downloads/controlled-policy'

vi.mock('electron', () => ({
  app: undefined,
  shell: { openPath: vi.fn(async () => ''), showItemInFolder: vi.fn() },
  ipcMain: { on: () => {}, removeListener: () => {} },
  nativeTheme: { shouldUseDarkColors: false, themeSource: 'system', on: () => {}, off: () => {} },
  nativeImage: { createFromBitmap: () => ({}) },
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

function makeFakeDownloadItem(fileName: string, url: string, chain?: string[]): FakeDownload {
  const emitter = new EventEmitter()
  const item = Object.assign(emitter, {
    getFilename: () => fileName,
    getURL: () => url,
    getURLChain: () => chain ?? [url],
    getTotalBytes: () => 128,
    getReceivedBytes: () => 0,
    setSavePath: vi.fn(),
    cancel: vi.fn(),
    pause: vi.fn(),
    resume: vi.fn(),
  })
  return item as unknown as FakeDownload
}

async function createDownloadsHarness() {
  const dir = mkdtempSync(join(tmpdir(), 'ginko-dl-s3-'))
  tempDirs.push(dir)
  const clock = new ManualClock(1_700_000_000_000)
  const store = new MemoryBrowserStore()
  const audits: Array<{ type: string; [key: string]: unknown }> = []
  const controlledWcIds = new Set<number>()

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

  vi.spyOn(bedrock.sessionHost, 'isControlledWebContents').mockImplementation((wcId) => controlledWcIds.has(wcId))
  const dlFiber = bedrock.ctx.plugin(downloadsPlugin)
  await dlFiber.await()

  const mountFakeSession = (sessionId: string): EventEmitter => {
    const fakeElectronSession = new EventEmitter()
    bedrock.sessionHost.electronSessions.set(sessionId, fakeElectronSession as unknown as ElectronSession)
    wireWillDownloadOf(bedrock.sessionHost, bedrock.ctx, sessionId, fakeElectronSession as never)
    bedrock.ctx.emit('ginko:session/mounted', sessionId, fakeElectronSession as unknown as ElectronSession)
    return fakeElectronSession
  }

  return { dir, clock, store, bedrock, audits, controlledWcIds, mountFakeSession }
}

describe('受控标签 will-download 外域三档隔离（security.md S3）', () => {
  it('绑定平台包的受控标签：白名单 origins/allowedHosts 放行，未声明外域、重定向越界与非 http(s) 中止并审计', async () => {
    const h = await createDownloadsHarness()
    const sesBound = h.bedrock.sessionHost.sessions.create(
      {
        name: '甲工作台绑定身份',
        platform: 'alpha',
        boundPackageId: 'alpha',
        storagePath: join(h.dir, 'sessions', 'Partitions', 'session', 'ses_bound'),
      },
      { id: 'ses_bound' },
    )
    h.store.setSetting(
      PKG_DOWNLOAD_POLICIES_SETTING_KEY,
      {
        alpha: {
          origins: ['https://compass.portal-alpha.com'],
          allowedHosts: ['cdn-export.adcloud-alpha.com'],
        },
      },
      h.clock.now(),
    )

    const electronSes = h.mountFakeSession(sesBound.id)
    const controlledWc = { id: 101 } as WebContents
    h.controlledWcIds.add(101)

    // 1. 声明主站 origin → 放行
    const primaryOk = makeFakeDownloadItem('orders.xlsx', 'https://compass.portal-alpha.com/export/orders.xlsx')
    electronSes.emit('will-download', {}, primaryOk, controlledWc)
    expect(primaryOk.cancel).not.toHaveBeenCalled()
    expect(primaryOk.setSavePath).toHaveBeenCalledTimes(1)

    // 2. 声明 CDN allowedHosts → 放行
    const cdnOk = makeFakeDownloadItem('report.csv', 'https://cdn-export.adcloud-alpha.com/obj/report.csv')
    electronSes.emit('will-download', {}, cdnOk, controlledWc)
    expect(cdnOk.cancel).not.toHaveBeenCalled()
    expect(cdnOk.setSavePath).toHaveBeenCalledTimes(1)

    // 3. 未声明外域 → 中止并审计 download_blocked_unlisted_host
    const unlisted = makeFakeDownloadItem('leak.bin', 'https://evil.example.com/steal.bin')
    electronSes.emit('will-download', {}, unlisted, controlledWc)
    expect(unlisted.cancel).toHaveBeenCalledTimes(1)
    expect(unlisted.setSavePath).not.toHaveBeenCalled()
    expect(h.audits).toContainEqual(
      expect.objectContaining({
        type: 'download_blocked_unlisted_host',
        sessionId: sesBound.id,
        host: 'evil.example.com',
      }),
    )

    // 4. 重定向链跳到未声明外域 → 中止并审计 download_blocked_unlisted_host
    const redirected = makeFakeDownloadItem('redir.xlsx', 'https://evil.example.com/final.xlsx', [
      'https://compass.portal-alpha.com/export/redirect',
      'https://evil.example.com/final.xlsx',
    ])
    electronSes.emit('will-download', {}, redirected, controlledWc)
    expect(redirected.cancel).toHaveBeenCalledTimes(1)
    expect(redirected.setSavePath).not.toHaveBeenCalled()

    // 5. 非 http/https 协议 → 中止并审计 download_blocked_protocol
    const badProto = makeFakeDownloadItem('passwd.txt', 'file:///etc/passwd')
    electronSes.emit('will-download', {}, badProto, controlledWc)
    expect(badProto.cancel).toHaveBeenCalledTimes(1)
    expect(badProto.setSavePath).not.toHaveBeenCalled()
    expect(h.audits).toContainEqual(
      expect.objectContaining({
        type: 'download_blocked_protocol',
        sessionId: sesBound.id,
        url: 'file:///etc/passwd',
      }),
    )
  })

  it('通过 pkg.entityBindings 绑定的会话即使 platform 仍为 generic 也执行平台包外域拦截', async () => {
    const h = await createDownloadsHarness()
    const sesViaBinding = h.bedrock.sessionHost.sessions.create(
      {
        name: '实体绑定会话',
        storagePath: join(h.dir, 'sessions', 'Partitions', 'session', 'ses_ent'),
      },
      { id: 'ses_ent' },
    )
    h.store.setSetting(
      'pkg.entityBindings',
      [
        {
          packageId: 'alpha',
          entityRef: 'workspace:alpha:shop_1',
          primarySessionId: sesViaBinding.id,
          sessionIds: [sesViaBinding.id],
          updatedAt: h.clock.now(),
        },
      ],
      h.clock.now(),
    )
    h.store.setSetting(
      PKG_DOWNLOAD_POLICIES_SETTING_KEY,
      { alpha: { origins: ['https://compass.portal-alpha.com'], allowedHosts: [] } },
      h.clock.now(),
    )

    const electronSes = h.mountFakeSession(sesViaBinding.id)
    const controlledWc = { id: 102 } as WebContents
    h.controlledWcIds.add(102)

    const unlisted = makeFakeDownloadItem('out.zip', 'https://unlisted.example.net/out.zip')
    electronSes.emit('will-download', {}, unlisted, controlledWc)
    expect(unlisted.cancel).toHaveBeenCalledTimes(1)
    expect(h.audits).toContainEqual(
      expect.objectContaining({ type: 'download_blocked_unlisted_host', sessionId: sesViaBinding.id }),
    )
  })

  it('未借出人类 ① 标签与未绑包的通用 generic 受控标签保持既有行为', async () => {
    const h = await createDownloadsHarness()
    const sesBound = h.bedrock.sessionHost.sessions.create(
      {
        name: '甲工作台身份（人类浏览）',
        platform: 'alpha',
        boundPackageId: 'alpha',
        storagePath: join(h.dir, 'sessions', 'Partitions', 'session', 'ses_human'),
      },
      { id: 'ses_human' },
    )
    const sesGeneric = h.bedrock.sessionHost.sessions.create(
      {
        name: '通用浏览身份',
        storagePath: join(h.dir, 'sessions', 'Partitions', 'session', 'ses_gen'),
      },
      { id: 'ses_gen' },
    )

    const humanElectronSes = h.mountFakeSession(sesBound.id)
    const genericElectronSes = h.mountFakeSession(sesGeneric.id)

    // 1. 人类未借出 ① 标签（不在 controlledWcIds 中）：即使会话绑了平台包，外域下载不拦；危险扩展名弹确认决定
    const humanWc = { id: 201 } as WebContents
    const humanPdf = makeFakeDownloadItem('guide.pdf', 'https://anywhere.example.org/guide.pdf')
    humanElectronSes.emit('will-download', {}, humanPdf, humanWc)
    expect(humanPdf.cancel).not.toHaveBeenCalled()
    expect(humanPdf.setSavePath).toHaveBeenCalledTimes(1)

    const humanExe = makeFakeDownloadItem('setup.exe', 'https://anywhere.example.org/setup.exe')
    humanElectronSes.emit('will-download', {}, humanExe, humanWc)
    expect(humanExe.pause).toHaveBeenCalledTimes(1)
    expect(humanExe.cancel).not.toHaveBeenCalled()

    // 2. 通用 generic 受控标签：http(s) 外域放行、危险扩展名弹确认、仅拦非 http(s)
    const genericControlledWc = { id: 301 } as WebContents
    h.controlledWcIds.add(301)

    const genericFile = makeFakeDownloadItem('notes.txt', 'https://any-site.example.com/notes.txt')
    genericElectronSes.emit('will-download', {}, genericFile, genericControlledWc)
    expect(genericFile.cancel).not.toHaveBeenCalled()
    expect(genericFile.setSavePath).toHaveBeenCalledTimes(1)

    const genericExe = makeFakeDownloadItem('tool.exe', 'https://any-site.example.com/tool.exe')
    genericElectronSes.emit('will-download', {}, genericExe, genericControlledWc)
    expect(genericExe.pause).toHaveBeenCalledTimes(1)
    expect(genericExe.cancel).not.toHaveBeenCalled()

    const genericData = makeFakeDownloadItem('bad.txt', 'data:text/plain,hello')
    genericElectronSes.emit('will-download', {}, genericData, genericControlledWc)
    expect(genericData.cancel).toHaveBeenCalledTimes(1)
    expect(h.audits).toContainEqual(
      expect.objectContaining({ type: 'download_blocked_protocol', sessionId: sesGeneric.id }),
    )
  })
})

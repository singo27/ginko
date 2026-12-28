/**
 * `0019-foundation-performance-seal` 底座封板性能契约与复杂度回归单测。
 *
 * 覆盖五刀关键不变量：
 * 1. 存储与审计：`SqliteBrowserStore` 预编译语句缓存命中、`app_settings`/`site_favicons` 写穿透缓存与事务回滚一致性、`AuditLog` 反向尾部读取（零全文件扫盘）与 `intent`/`result` 分级 fsync；
 * 2. 投影与合成器：单次 `broadcast()` 仅执行 1 次 `buildSnapshot()`、空态隐藏 `overlay` 静默抑制冗余 IPC、有浮层/决定卡或主题变化时立即恢复；
 * 3. OSR 镜像：`pushMirrorFrame` 同 tick 单槽最新帧合并（只编码最后一帧）与 `quality: 'better'` 双线性快速降采样；
 * 4. 探针、等待与代理：`estimateSnapshotNodeChars` 与 `JSON.stringify` 字节/字符数严格一致、`ProbeEngine` 单遍 `O(N)` 样式与 `label[for]` 索引记忆化、`observeWaitCondition` DOM 突变即刻唤醒、`NetworkActivityTracker.waitForIdle` 事件驱动唤醒、SOCKS5 loopback 预握手连接池复用与断连回退。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { createConnection, createServer, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { inflateSync } from 'node:zlib'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '../../src/main/bedrock/api'
import {
  createDefaultSessionPolicy,
  partitionKeyForSession,
  type DownloadRecord,
  type Session,
} from '@ginko/browser-core'
import { AuditLog, type AuditWriter } from '@ginko/control-plane'
import {
  estimateSnapshotNodeChars,
  type ChromeProjection,
  type NoticeProjection,
  type Outbound,
  type OverlayProjection,
  type ProbeSnapshotNode,
  type ViewKind,
  type ViewPlan,
} from '@ginko/desktop-contracts'
import type { NativeImage } from 'electron'
import { readChromeHistoryOffThread } from '../../src/adapters/chrome-history-worker'
import {
  disposeImageCodecWorker,
  maskAndEncodePngBase64OffThread,
  maskBgraBitmapInPlace,
} from '../../src/adapters/image-codec'
import { SqliteBrowserStore } from '../../src/adapters/sqlite-store'
import { createSocks5LoopbackRegistry } from '../../src/adapters/socks5-loopback'
import { ProjectionDomainCache } from '../../src/main/bedrock/projection-cache'
import { broadcast } from '../../src/main/bedrock/window-manager-broadcast'
import type { ProjectionSnapshot, WindowManagerService, WindowState } from '../../src/main/bedrock/types-host'
import { createMirrorFrameQueue } from '../../src/main/plugins/tab-lending/mirror'
import { NetworkActivityTracker } from '../../src/main/session-runtime/network-activity-tracker'
import { createProbeEngine } from '../../src/probe/probe-engine'
import { createFakeDom } from '../probe/dom-harness'

const tempDirs: string[] = []
const openServers: Array<{ server: Server; sockets: Set<Socket> }> = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeSession(id: string): Session {
  return {
    id,
    name: `身份-${id}`,
    color: 'crimson',
    platform: 'generic',
    proxy: { mode: 'system' },
    partitionKey: partitionKeyForSession(id),
    storagePath: `/tmp/ginko-test/${id}`,
    health: 'unknown',
    identityFingerprint: 'generic',
    identityEpoch: 0,
    policy: createDefaultSessionPolicy(),
    createdAt: 1_000,
    lastUsedAt: 1_000,
    pinned: false,
    position: 0,
  }
}

afterEach(async () => {
  for (const { server: srv, sockets } of openServers.splice(0)) {
    for (const sock of sockets) sock.destroy()
    await new Promise<void>((resolve) => {
      if (!srv.listening) {
        resolve()
        return
      }
      srv.close(() => resolve())
    })
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('Cut 1 · SQLite 预编译语句缓存、写穿透缓存与 AuditLog 尾部读取', () => {
  it('SqliteBrowserStore 复用预编译语句，并在事务回滚时自动失效 settings / favicons 缓存', () => {
    const dir = makeTempDir('ginko-perf-sqlite-')
    const store = new SqliteBrowserStore({ dbPath: join(dir, 'browser.db'), now: 1_000 })
    try {
      const ses = makeSession('ses_perf_1')
      store.insertSession(ses)

      const internalDb = (store as unknown as { db: { prepare: (sql: string) => unknown } }).db
      const prepareSpy = vi.spyOn(internalDb, 'prepare')

      for (let i = 0; i < 40; i += 1) {
        expect(store.getSession(ses.id)?.id).toBe(ses.id)
        expect(store.isUrlBookmarked(ses.id, 'https://shop.example.com/orders')).toBe(false)
        const dl: DownloadRecord = {
          id: 'dl_1',
          sessionId: ses.id,
          url: 'https://shop.example.com/report.csv',
          savePath: '/tmp/report.csv',
          mimeType: 'text/csv',
          totalBytes: 10_000,
          receivedBytes: i * 250,
          state: 'progressing',
          startedAt: 1_000,
          finishedAt: null,
        }
        store.upsertDownload(dl)
      }

      // 3 类热路径循环 40 次共 120 次操作，预编译不应随循环线性增长（每种 SQL 模板最多编译 1 次）
      expect(prepareSpy.mock.calls.length).toBeLessThanOrEqual(6)

      // settingsCache：调用方原地修改返回对象不应污染缓存，且缓存命中零 prepare
      store.setSetting('ui.prefs', { theme: 'dark', scale: 100 }, 2_000)
      prepareSpy.mockClear()
      const firstRead = store.getSetting<{ theme: string; scale: number }>('ui.prefs')
      expect(firstRead).toEqual({ theme: 'dark', scale: 100 })
      firstRead!.theme = 'mutated-by-caller'
      const secondRead = store.getSetting<{ theme: string; scale: number }>('ui.prefs')
      expect(secondRead).toEqual({ theme: 'dark', scale: 100 })
      expect(prepareSpy).not.toHaveBeenCalled()

      // 事务回滚时，事务内写入的 settings 与 favicons 缓存必须一并失效并回退到持久真源
      store.upsertSiteFavicon({
        sessionId: ses.id,
        origin: 'https://shop.example.com',
        dataUrl: 'data:image/png;base64,AAAA',
        updatedAt: 2_000,
      })
      expect(() =>
        store.transaction(() => {
          store.setSetting('ui.prefs', { theme: 'light', scale: 125 }, 3_000)
          store.upsertSiteFavicon({
            sessionId: ses.id,
            origin: 'https://shop.example.com',
            dataUrl: 'data:image/png;base64,BBBB',
            updatedAt: 3_000,
          })
          throw new Error('force-rollback')
        }),
      ).toThrow('force-rollback')

      expect(store.getSetting('ui.prefs')).toEqual({ theme: 'dark', scale: 100 })
      expect(store.getSiteFavicon(ses.id, 'https://shop.example.com')?.dataUrl).toBe('data:image/png;base64,AAAA')
    } finally {
      store.close()
    }
  })

  it('AuditLog 支持跨月大文件 O(limit) 反向尾部读取与 intent/result 分级 fsync', () => {
    const dir = makeTempDir('ginko-perf-audit-')
    let nowTs = Date.UTC(2026, 10, 15, 12, 0, 0) // 2026-11
    const clock = { now: () => nowTs }

    const writerLog = new AuditLog({ dir, clock })
    // 2026-11 写入 400 条（跨多个 64KB 尾部块，>160KB），2026-12 写入 20 对 intent+result（40 行），共 440 行
    for (let i = 0; i < 400; i += 1) {
      writerLog.appendEvent({
        clientId: 'mcp:agent',
        capability: 'page_snapshot',
        tier: 'read',
        sessionId: 'ses_1',
        paramsRedacted: { url: `https://example.com/catalog/page/${i}`, pad: 'x'.repeat(180) },
      })
    }
    nowTs = Date.UTC(2026, 11, 2, 8, 0, 0) // 2026-12
    for (let i = 0; i < 20; i += 1) {
      const intent = writerLog.appendIntent({
        clientId: 'mcp:agent',
        capability: 'tab.navigate',
        tier: 'act',
        sessionId: 'ses_1',
        paramsRedacted: { url: `https://example.com/dec/${i}` },
      })
      writerLog.appendResult({ originAuditId: intent.auditId, resultState: 'ok' })
    }
    writerLog.close()

    // 重新冷启动打开磁盘审计目录，验证链头恢复与跨月 + 跨 64KB 块尾部读取
    const reopened = new AuditLog({ dir, clock })
    try {
      const recent120 = reopened.readRecent(120)
      expect(recent120).toHaveLength(120)
      expect(recent120[0]!.auditSeq).toBe(321)
      expect(recent120[119]!.auditSeq).toBe(440)
      expect(reopened.verifyChain().ok).toBe(true)
    } finally {
      reopened.close()
    }

    // 验证自定义 AuditWriter 下：具备 readTailLines 时零 readFile 全量扫盘，且 intent 强同步、result 异步合并
    const syncFlags: Array<boolean | undefined> = []
    let fullReadCount = 0
    const lines: string[] = []
    const spyWriter: AuditWriter = {
      ensureDir: () => {},
      appendLine: (_path, line, opts) => {
        syncFlags.push(opts?.sync)
        lines.push(line.trim())
      },
      readFile: () => {
        fullReadCount += 1
        return `${lines.join('\n')}\n`
      },
      readTailLines: (_path, maxLines) => lines.slice(-maxLines),
      readdir: () => (lines.length > 0 ? ['audit-2026-12.jsonl'] : []),
      exists: () => lines.length > 0,
    }
    const memAudit = new AuditLog({ dir: '/virtual/audit', clock, writer: spyWriter })
    const i1 = memAudit.appendIntent({
      clientId: 'human',
      capability: 'session_create',
      tier: 'system',
    })
    memAudit.appendResult({ originAuditId: i1.auditId, resultState: 'ok' })
    expect(syncFlags).toEqual([true, false])

    // 重新构造一个挂载已有数据的实例：recoverChainHead + readRecent 均应走 readTailLines，绝不调 readFile
    const memReopened = new AuditLog({ dir: '/virtual/audit', clock, writer: spyWriter })
    expect(memReopened.readRecent(10)).toHaveLength(2)
    expect(fullReadCount).toBe(0)
  })
})

describe('Cut 2 · 单遍 broadcast() 与空态隐藏 overlay IPC 静默', () => {
  it('单次 broadcast 仅构造 1 次 Snapshot，且空态隐藏 overlay 跳过重复 IPC，浮层开启或主题切换时立即恢复', () => {
    const sent: Array<{ viewKind: ViewKind; outbound: Outbound }> = []
    let overlayVisible = false
    let surfaces: ProjectionSnapshot['window']['surfaces'] = []

    const fakePlan = (): ViewPlan => ({
      generation: 1,
      contentVisible: true,
      contentBounds: { x: 0, y: 40, width: 1200, height: 760 },
      shieldBounds: null,
      layers: [
        { slot: 'chrome', visible: true, bounds: { x: 0, y: 0, width: 1200, height: 800 } },
        { slot: 'overlay', visible: overlayVisible, bounds: { x: 0, y: 0, width: 1200, height: 800 } },
        { slot: 'notice', visible: false, bounds: { x: 0, y: 0, width: 0, height: 0 } },
      ],
      overlay: { surfaceRects: {}, backdropRect: null, hitRegions: [] },
    })

    const state = {
      sessionId: 'ses_1',
      uiScale: 1,
      host: {
        windowId: 'win_1',
        isClosed: false,
        generationOf: () => 1,
        sendOutbound: (viewKind: ViewKind, outbound: Outbound) => {
          sent.push({ viewKind, outbound })
        },
      },
    } as unknown as WindowState

    const wm = {
      effectiveTheme: 'dark',
      windows: new Map([['win_1', state]]),
      viewBindings: new Map([
        [101, { windowId: 'win_1', viewKind: 'chrome' as const, generation: 1, hello: true }],
        [102, { windowId: 'win_1', viewKind: 'overlay' as const, generation: 1, hello: true }],
        // notice 尚未 hello，验证不会无谓构造 NoticeProjection
        [103, { windowId: 'win_1', viewKind: 'notice' as const, generation: 1, hello: false }],
      ]),
      applyPlan: vi.fn(() => fakePlan()),
    } as unknown as WindowManagerService

    const buildSnapshot = vi.fn(
      (): ProjectionSnapshot =>
        ({
          sessions: [{ id: 'ses_1', color: 'crimson' }],
          window: { surfaces, decisions: [] },
        }) as unknown as ProjectionSnapshot,
    )
    const buildChromeProjection = vi.fn(() => ({ viewKind: 'chrome' }) as unknown as ChromeProjection)
    const buildOverlayProjection = vi.fn(() => ({ viewKind: 'overlay' }) as unknown as OverlayProjection)
    const buildNoticeProjection = vi.fn(() => ({ viewKind: 'notice' }) as unknown as NoticeProjection)

    const ctx = {
      projection: {
        buildSnapshot,
        buildChromeProjection,
        buildOverlayProjection,
        buildNoticeProjection,
      },
    } as unknown as Context

    // 第 1 次广播：chrome 与空态 overlay 各自收到初始干净投影，且 buildSnapshot 仅调用 1 次
    broadcast(wm, ctx, 'win_1')
    expect(buildSnapshot).toHaveBeenCalledTimes(1)
    expect(buildNoticeProjection).not.toHaveBeenCalled()
    expect(sent.map((item) => item.viewKind)).toEqual(['chrome', 'overlay'])

    // 第 2、3 次广播（例如标题加载变化）：overlay 仍隐藏且空态，必须静默跳过 overlay IPC
    sent.length = 0
    broadcast(wm, ctx, 'win_1')
    broadcast(wm, ctx, 'win_1')
    expect(buildSnapshot).toHaveBeenCalledTimes(3)
    expect(sent.map((item) => item.viewKind)).toEqual(['chrome', 'chrome'])

    // 主题切换时：即使 overlay 仍为空态，也必须放行 1 次同步新主题签名
    sent.length = 0
    ;(wm as { effectiveTheme: string }).effectiveTheme = 'light'
    broadcast(wm, ctx, 'win_1')
    expect(sent.map((item) => item.viewKind)).toEqual(['chrome', 'overlay'])

    // 浮层打开时：overlay 变为可见且有 surface，每次广播正常投递
    sent.length = 0
    overlayVisible = true
    surfaces = [{ surfaceId: 'surf_1' } as ProjectionSnapshot['window']['surfaces'][number]]
    broadcast(wm, ctx, 'win_1')
    expect(sent.map((item) => item.viewKind)).toEqual(['chrome', 'overlay'])
  })

  it('0023 P0-5：空态 notice 静默跳过重复 IPC，有通知或主题切换立即恢复', () => {
    const sent: Array<{ viewKind: ViewKind }> = []
    let noticeCount = 0
    const state = {
      sessionId: 'ses_1',
      uiScale: 1,
      host: {
        windowId: 'win_1',
        generationOf: () => 1,
        sendOutbound: (viewKind: ViewKind) => {
          sent.push({ viewKind })
        },
      },
    } as unknown as WindowState
    const wm = {
      effectiveTheme: 'dark',
      windows: new Map([['win_1', state]]),
      notices: { count: () => noticeCount },
      viewBindings: new Map([[103, { windowId: 'win_1', viewKind: 'notice' as const, generation: 1, hello: true }]]),
      applyPlan: vi.fn(() => null),
    } as unknown as WindowManagerService
    const buildNoticeProjection = vi.fn(() => ({ viewKind: 'notice' }) as unknown as NoticeProjection)
    const ctx = { projection: { buildNoticeProjection } } as unknown as Context

    broadcast(wm, ctx, 'win_1')
    broadcast(wm, ctx, 'win_1')
    broadcast(wm, ctx, 'win_1')
    expect(buildNoticeProjection).toHaveBeenCalledTimes(1)
    expect(sent).toHaveLength(1)

    ;(wm as { effectiveTheme: string }).effectiveTheme = 'light'
    broadcast(wm, ctx, 'win_1')
    expect(buildNoticeProjection).toHaveBeenCalledTimes(2)

    noticeCount = 1
    broadcast(wm, ctx, 'win_1')
    broadcast(wm, ctx, 'win_1')
    expect(buildNoticeProjection).toHaveBeenCalledTimes(4)
  })

  it('0023 P0-5：ProjectionDomainCache 未脏域跳过 SQLite 查询，写入即精确失效', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ginko-proj-cache-'))
    tempDirs.push(dir)
    const store = new SqliteBrowserStore({ dbPath: join(dir, 'browser.db'), now: 1_000 })
    store.insertSession({
      id: 'ses_1',
      name: '默认身份',
      color: 'indigo',
      platform: 'alpha',
      proxy: { mode: 'direct' },
      partitionKey: partitionKeyForSession('ses_1'),
      storagePath: '/tmp/ses_1',
      health: 'valid',
      identityFingerprint: 'alpha',
      identityEpoch: 0,
      policy: createDefaultSessionPolicy(),
      createdAt: 1_000,
      lastUsedAt: 1_000,
      pinned: false,
      position: 0,
    })

    const sessionsSpy = vi.spyOn(store, 'listSessions')
    const downloadsSpy = vi.spyOn(store, 'listDownloads')
    const bookmarkSpy = vi.spyOn(store, 'isUrlBookmarked')
    const settingSpy = vi.spyOn(store, 'getSetting')

    const cache = new ProjectionDomainCache()
    for (let i = 0; i < 10; i += 1) {
      expect(cache.listSessions(store, 0)).toHaveLength(1)
      expect(cache.listDownloads(store, 'ses_1')).toEqual([])
      expect(cache.isUrlBookmarked(store, 'ses_1', 'https://example.com')).toBe(false)
      expect(cache.getStartedPackageIds(store, () => (store.getSetting('packages.started') as string[]) ?? [])).toEqual(
        [],
      )
    }
    expect(sessionsSpy).toHaveBeenCalledTimes(1)
    expect(downloadsSpy).toHaveBeenCalledTimes(1)
    expect(bookmarkSpy).toHaveBeenCalledTimes(1)
    expect(settingSpy).toHaveBeenCalledTimes(1)

    // 写书签仅使 bookmarks 域失效，其余 3 域继续零查询命中缓存
    store.insertBookmark({
      id: 'bm_1',
      sessionId: 'ses_1',
      folder: '',
      title: 'Example',
      url: 'https://example.com',
      position: 0,
      createdAt: 1_001,
    })
    expect(cache.isUrlBookmarked(store, 'ses_1', 'https://example.com')).toBe(true)
    expect(cache.listSessions(store, 0)).toHaveLength(1)
    expect(cache.listDownloads(store, 'ses_1')).toEqual([])
    expect(bookmarkSpy).toHaveBeenCalledTimes(2)
    expect(sessionsSpy).toHaveBeenCalledTimes(1)
    expect(downloadsSpy).toHaveBeenCalledTimes(1)
    store.close()
  })

  it('0023 P1-3：Chrome 历史库离线 worker_threads 抽取过滤非 http 并正确换算 1601 微秒时间戳', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ginko-chrome-worker-'))
    tempDirs.push(dir)
    const historyPath = join(dir, 'History')
    const db = new DatabaseSync(historyPath)
    db.exec('CREATE TABLE urls (url TEXT, title TEXT, last_visit_time INTEGER)')
    const ins = db.prepare('INSERT INTO urls (url, title, last_visit_time) VALUES (?, ?, ?)')
    const chromeTime = (1_700_000_000_000n + 11_644_473_600_000n) * 1000n
    ins.run('https://example.com/a', '示例页面 A', chromeTime)
    ins.run('https://example.com/a', '重复记录', chromeTime)
    ins.run('https://example.com/zero-time', '未访问零时间', 0n)
    ins.run('chrome://settings', '内部设置', chromeTime)
    ins.run('', '空地址', chromeTime)
    db.close()

    const result = await readChromeHistoryOffThread({ historyPath, sessionId: 'ses_1', now: 9_999, limit: 20_000 })
    expect(result.entries).toHaveLength(1)
    expect(result.entries[0]).toEqual({
      sessionId: 'ses_1',
      url: 'https://example.com/a',
      title: '示例页面 A',
      visitedAt: 1_700_000_000_000,
    })
    expect(result.skippedDuplicate).toBe(1)
    expect(result.skippedNonHttp).toBe(1)
    expect(result.skippedEmpty).toBe(2)
  })
})

describe('Cut 3 · OSR 镜像同 tick 单槽合并与快速双线性降采样', () => {
  it('同一事件循环 tick 内连续推送多帧只对最新一帧执行 resize(better) + toJPEG(55)', async () => {
    const sentFrames: Outbound[] = []
    const state = {
      host: {
        windowId: 'win_1',
        isClosed: false,
        generationOf: () => 1,
        sendOutbound: (_kind: ViewKind, outbound: Outbound) => {
          sentFrames.push(outbound)
        },
      },
    } as unknown as WindowState

    const ctx = {
      core: { clock: { now: () => 12_345 } },
      windowManager: {
        windowIdShowingSession: () => 'win_1',
        windows: new Map([['win_1', state]]),
        viewBindings: new Map([[1, { windowId: 'win_1', viewKind: 'chrome' as const, generation: 1, hello: true }]]),
      },
    } as unknown as Context

    const mirrors = new Map([['win_1', 'tab_osr']])
    const makeFakeImage = (label: string) => {
      const resizeSpy = vi.fn(({ width, height }: { width: number; height: number; quality?: string }) => ({
        getSize: () => ({ width, height }),
        toJPEG: () => Buffer.from(label, 'utf8'),
      }))
      return {
        image: {
          getSize: () => ({ width: 1920, height: 1080 }),
          resize: resizeSpy,
          toJPEG: () => Buffer.from(label, 'utf8'),
        } as unknown as NativeImage,
        resizeSpy,
      }
    }

    const queue = createMirrorFrameQueue()
    const frames = [makeFakeImage('f1'), makeFakeImage('f2'), makeFakeImage('f3'), makeFakeImage('f4')]
    for (const item of frames) {
      queue.push(ctx, mirrors, 'ses_1', 'tab_osr', item.image)
    }

    await new Promise<void>((resolve) => setImmediate(resolve))

    // 前 3 帧被单槽覆盖跳过，零 resize / 零 JPEG 编码；仅第 4 帧执行 1 次 quality: 'better' 降采样
    expect(frames[0]!.resizeSpy).not.toHaveBeenCalled()
    expect(frames[1]!.resizeSpy).not.toHaveBeenCalled()
    expect(frames[2]!.resizeSpy).not.toHaveBeenCalled()
    expect(frames[3]!.resizeSpy).toHaveBeenCalledTimes(1)
    expect(frames[3]!.resizeSpy).toHaveBeenCalledWith({
      width: 960,
      height: 540,
      quality: 'better',
    })
    expect(sentFrames).toHaveLength(1)
    const outbound = sentFrames[0]!
    expect(outbound.t).toBe('latest')
    if (outbound.t === 'latest') {
      expect(outbound.frame.dataUrl).toBeUndefined()
      expect(outbound.frame.mimeType).toBe('image/jpeg')
      expect(outbound.frame.bytes).toBeInstanceOf(Uint8Array)
      expect(Buffer.from(outbound.frame.bytes!).toString('utf8')).toBe('f4')
    }
  })

  it('0023 P0-1：Uint32Array.fill 遮罩与 worker_threads 离主线程 PNG/base64 编码像素精确且主线程不阻塞', async () => {
    const width = 64
    const height = 48
    const bitmap = Buffer.alloc(width * height * 4)
    // 填充 BGRA=(10, 20, 30, 255) -> RGBA=(30, 20, 10, 255)
    for (let i = 0; i < bitmap.length; i += 4) {
      bitmap[i] = 10
      bitmap[i + 1] = 20
      bitmap[i + 2] = 30
      bitmap[i + 3] = 255
    }
    const base64 = await maskAndEncodePngBase64OffThread({
      bitmap,
      width,
      height,
      rects: [{ x: 10, y: 12, width: 20, height: 10 }],
      rectScale: 1,
    })
    const png = Buffer.from(base64, 'base64')
    // 校验 PNG 签名与 IHDR 尺寸
    expect(png.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    expect(png.subarray(12, 16).toString('ascii')).toBe('IHDR')
    expect(png.readUInt32BE(16)).toBe(width)
    expect(png.readUInt32BE(20)).toBe(height)
    // 解析 IDAT 还原 Sub 滤波像素，核对遮罩区内为纯黑 RGBA(0,0,0,255)、区外为原色 RGBA(30,20,10,255)
    const idatLen = png.readUInt32BE(33)
    expect(png.subarray(37, 41).toString('ascii')).toBe('IDAT')
    const raw = inflateSync(png.subarray(41, 41 + idatLen))
    const stride = width * 4
    const pixelAt = (px: number, py: number): [number, number, number, number] => {
      const rowStart = py * (stride + 1)
      expect(raw[rowStart]).toBe(1)
      let r = 0
      let g = 0
      let b = 0
      let a = 0
      for (let x = 0; x <= px; x += 1) {
        const off = rowStart + 1 + x * 4
        r = (r + raw[off]!) & 0xff
        g = (g + raw[off + 1]!) & 0xff
        b = (b + raw[off + 2]!) & 0xff
        a = (a + raw[off + 3]!) & 0xff
      }
      return [r, g, b, a]
    }
    expect(pixelAt(0, 0)).toEqual([30, 20, 10, 255])
    expect(pixelAt(15, 15)).toEqual([0, 0, 0, 255])
    expect(pixelAt(29, 21)).toEqual([0, 0, 0, 255])
    expect(pixelAt(30, 21)).toEqual([30, 20, 10, 255])

    // 非法长度必须 fail-closed（I20）
    expect(maskBgraBitmapInPlace(new Uint8Array(10), 64, 48, [{ x: 0, y: 0, width: 4, height: 4 }], 1)).toBe(false)
    await disposeImageCodecWorker()
  })
})

describe('Cut 4 · 零分配字符估算、O(N) 探针缓存、事件驱动等待与 SOCKS5 预握手池', () => {
  it('estimateSnapshotNodeChars 与 JSON.stringify(node).length 在全字符集与可选字段组合下严格相等', () => {
    const samples: ProbeSnapshotNode[] = [
      {
        ref: 'e1',
        tag: 'button',
        role: 'button',
        name: '立即发货 "极速" \\ 顺丰\n\t\r\u0000\u001f',
        sensitivity: 'none',
      },
      {
        ref: 'f2:e99',
        tag: 'input',
        role: 'textbox',
        name: '商品标题 🛍️ 促销价 ¥99.00',
        sensitivity: 'password',
        value: '春季新款\b限时折扣\f"爆款"',
        href: 'https://shop.example.com/item?id=1&from="promo"',
        disabled: false,
        checked: true,
        nth: 3,
        frameId: 'f2',
      },
    ]
    for (const node of samples) {
      expect(estimateSnapshotNodeChars(node)).toBe(JSON.stringify(node).length)
    }
  })

  it('ProbeEngine.collectSnapshot 在深层 DOM + 多表单控件下保持 O(N) getComputedStyle 与单次 label[for] 索引', () => {
    const { document, window } = createFakeDom()
    let container = document.body
    // 构造 20 层嵌套祖先
    for (let depth = 0; depth < 20; depth += 1) {
      const wrapper = document.el('div', { attrs: { class: `depth-${depth}` } })
      container.appendChild(wrapper)
      container = wrapper
    }
    // 挂载 50 对 <label for="field-i"> + <input id="field-i">
    for (let i = 0; i < 50; i += 1) {
      const label = document.el('label', {
        attrs: { for: `field-${i}` },
        text: `字段标签 ${i}`,
      })
      const input = document.el('input', {
        attrs: { id: `field-${i}`, type: 'text' },
        value: `val-${i}`,
      })
      container.appendChild(label)
      container.appendChild(input)
    }

    const styleSpy = vi.spyOn(window, 'getComputedStyle')
    const qsaSpy = vi.spyOn(document, 'querySelectorAll')

    const engine = createProbeEngine({
      document: document as unknown as Document,
      window: window as unknown as Window,
      docGen: 'g_perf',
    })

    const result = engine.collectSnapshot()
    const inputNodes = result.nodes.filter((node) => node.role === 'textbox')
    expect(inputNodes).toHaveLength(50)
    expect(inputNodes[0]?.name).toBe('字段标签 0')
    expect(inputNodes[49]?.name).toBe('字段标签 49')

    // 整棵 DOM 共 1(body) + 20(wrapper) + 100(label+input) = 121 个元素：
    // 记忆化后每个元素至多计算 1 次 getComputedStyle（旧版祖先链重复回溯会高达 ~2,500+ 次）
    expect(styleSpy.mock.calls.length).toBeLessThanOrEqual(125)
    // label[for] 索引每遍仅构建 1 次（旧版 50 个 input 会触发 50 次全树 querySelector）
    const labelForQueries = qsaSpy.mock.calls.filter(([sel]) => sel === 'label[for]')
    expect(labelForQueries).toHaveLength(1)

    // 验证纯 UI 布局 `*-card` 可点容器不误判为银行卡敏感节点，而真实表单 `card` 与 `credit-card` 容器保持 fail-closed 脱敏
    const uiCard = document.el('div', {
      attrs: { id: 'pointer-card' },
      style: { cursor: 'pointer' },
      text: '卡片按钮',
    })
    const creditDiv = document.el('div', {
      attrs: { id: 'credit-card-num', role: 'button' },
      text: '4111-2222-3333-4444',
    })
    const rawCardInput = document.el('input', {
      attrs: { name: 'card', type: 'text' },
      value: '6222020000',
    })
    document.body.appendChild(uiCard)
    document.body.appendChild(creditDiv)
    document.body.appendChild(rawCardInput)
    const snap2 = engine.collectSnapshot()
    expect(snap2.nodes.find((n) => n.name === '卡片按钮')?.sensitivity).toBe('none')
    expect(snap2.nodes.find((n) => n.tag === 'div' && n.sensitivity === 'payment')?.name).toBe('[REDACTED]')
    expect(snap2.nodes.find((n) => n.tag === 'input' && n.sensitivity === 'payment')?.value).toBe('[REDACTED]')
  })

  it('ProbeEngine.collectSnapshot 在未变更 DOM 上命中增量缓存并返回 unchanged / diff（0023 P1-2）', () => {
    const { document, window } = createFakeDom()
    const listeners = new Set<() => void>()
    class FakeMutationObserver {
      private readonly cb: () => void
      constructor(cb: () => void) {
        this.cb = cb
      }
      observe(): void {
        listeners.add(this.cb)
      }
      disconnect(): void {
        listeners.delete(this.cb)
      }
    }
    ;(window as unknown as { MutationObserver: unknown }).MutationObserver = FakeMutationObserver

    let computedStyleCalls = 0
    const origGetComputedStyle = window.getComputedStyle
    window.getComputedStyle = ((el: FakeElement) => {
      computedStyleCalls += 1
      return origGetComputedStyle(el)
    }) as typeof window.getComputedStyle

    const btnA = document.el('button', { text: '保存草稿' })
    const btnB = document.el('button', { text: '提交审核' })
    document.body.appendChild(btnA)
    document.body.appendChild(btnB)

    const engine = createProbeEngine({
      document: document as unknown as Document,
      window: window as unknown as Window,
      docGen: 'g_cache',
    })
    // 懒挂载：未调用 collectSnapshot 前不应提前挂 MutationObserver
    expect(listeners.size).toBe(0)

    const s1 = engine.collectSnapshot()
    expect(listeners.size).toBe(1)
    expect(s1.snapshotEpoch).toBe(1)
    expect(s1.nodes).toHaveLength(2)
    const callsAfterCold = computedStyleCalls
    expect(callsAfterCold).toBeGreaterThan(0)

    // 未变更 DOM：普通请求直接命中缓存，零新增 getComputedStyle
    const s2 = engine.collectSnapshot()
    expect(s2.snapshotEpoch).toBe(1)
    expect(s2.nodes).toHaveLength(2)
    expect(computedStyleCalls).toBe(callsAfterCold)

    // 携带匹配 sinceDocGen + sinceEpoch：返回零节点 unchanged 标记
    const s3 = engine.collectSnapshot({ sinceDocGen: 'g_cache', sinceEpoch: 1 })
    expect(s3.unchanged).toBe(true)
    expect(s3.nodes).toEqual([])
    expect(s3.snapshotEpoch).toBe(1)
    expect(computedStyleCalls).toBe(callsAfterCold)

    // docGen 不匹配：回退完整节点，不返回 unchanged
    const sMismatch = engine.collectSnapshot({ sinceDocGen: 'g_other', sinceEpoch: 1 })
    expect(sMismatch.unchanged).toBeUndefined()
    expect(sMismatch.nodes).toHaveLength(2)

    // DOM 变更触发 MutationObserver：重扫并返回 added / updated / removed 精确 diff
    btnA.textContent = '已保存草稿'
    const idxB = document.body.childNodes.indexOf(btnB)
    if (idxB >= 0) document.body.childNodes.splice(idxB, 1)
    btnB.parentNode = null
    const btnC = document.el('button', { text: '导出报表' })
    document.body.appendChild(btnC)
    for (const notify of listeners) notify()

    const s4 = engine.collectSnapshot({ sinceDocGen: 'g_cache', sinceEpoch: 1, includeDiff: true })
    expect(s4.unchanged).toBeUndefined()
    expect(s4.snapshotEpoch).toBe(2)
    expect(s4.nodes.map((n) => n.name)).toEqual(['已保存草稿', '导出报表'])
    expect(s4.diff?.updated.map((n) => n.name)).toEqual(['已保存草稿'])
    expect(s4.diff?.added.map((n) => n.name)).toEqual(['导出报表'])
    expect(s4.diff?.removed).toHaveLength(1)
    expect(computedStyleCalls).toBeGreaterThan(callsAfterCold)

    // 默认（不传 includeDiff）脏 DOM 重扫不附带冗余 diff，避免跨 IPC 重复序列化变更节点
    btnC.textContent = '导出完整报表'
    for (const notify of listeners) notify()
    const s5 = engine.collectSnapshot({ sinceDocGen: 'g_cache', sinceEpoch: 2 })
    expect(s5.unchanged).toBeUndefined()
    expect(s5.snapshotEpoch).toBe(3)
    expect(s5.diff).toBeUndefined()
    expect(s5.nodes.map((n) => n.name)).toEqual(['已保存草稿', '导出完整报表'])

    engine.disposeObserver()
    expect(listeners.size).toBe(0)
  })

  it('ProbeEngine.collectSnapshot 在开放 ShadowRoot、同步 takeRecords 变更与 disposeObserver 监听清理下严守零假命中', () => {
    const { document, window } = createFakeDom()
    let pendingRecords: unknown[] = []
    const addedEvents: string[] = []
    const removedEvents: string[] = []
    class FakeMutationObserver {
      observe(): void {}
      disconnect(): void {}
      takeRecords(): unknown[] {
        const out = pendingRecords
        pendingRecords = []
        return out
      }
    }
    ;(window as unknown as { MutationObserver: unknown }).MutationObserver = FakeMutationObserver
    ;(window as unknown as { addEventListener: (ev: string) => void }).addEventListener = (ev: string) => {
      addedEvents.push(ev)
    }
    ;(window as unknown as { removeEventListener: (ev: string) => void }).removeEventListener = (ev: string) => {
      removedEvents.push(ev)
    }

    const btn = document.el('button', { text: '初始文案' })
    document.body.appendChild(btn)
    const engine = createProbeEngine({
      document: document as unknown as Document,
      window: window as unknown as Window,
      docGen: 'g_sync',
    })
    const first = engine.collectSnapshot()
    expect(first.snapshotEpoch).toBe(1)

    // 同步 DOM 变更（微任务回调尚未执行，仅在 takeRecords 队列中）：必须立即失效，不可返回 unchanged
    btn.textContent = '同步更新文案'
    pendingRecords = [{ type: 'characterData' }]
    const afterSync = engine.collectSnapshot({ sinceDocGen: 'g_sync', sinceEpoch: 1 })
    expect(afterSync.unchanged).toBeUndefined()
    expect(afterSync.snapshotEpoch).toBe(2)
    expect(afterSync.nodes[0]?.name).toBe('同步更新文案')

    // 含非交互开放 ShadowRoot 宿主：必须禁用快照缓存，避免 Shadow 内部变更假命中
    const host = document.el('div', { attrs: { id: 'shadow-host' } })
    const shadowBtn = document.el('button', { text: 'Shadow 按钮 v1' })
    host.attachShadow({ mode: 'open' }).appendChild(shadowBtn)
    document.body.appendChild(host)
    pendingRecords = [{ type: 'childList' }]
    const withShadow1 = engine.collectSnapshot()
    expect(withShadow1.nodes.some((n) => n.name === 'Shadow 按钮 v1')).toBe(true)

    shadowBtn.textContent = 'Shadow 按钮 v2'
    const withShadow2 = engine.collectSnapshot({
      sinceDocGen: 'g_sync',
      sinceEpoch: withShadow1.snapshotEpoch,
    })
    expect(withShadow2.unchanged).toBeUndefined()
    expect(withShadow2.nodes.some((n) => n.name === 'Shadow 按钮 v2')).toBe(true)

    // disposeObserver 必须卸载全部 window 监听（零泄露）
    engine.disposeObserver()
    expect(removedEvents).toEqual(addedEvents.filter((ev) => !['paste'].includes(ev)).slice(-removedEvents.length))
    expect(removedEvents.length).toBe(5)
  })

  it('ProbeEngine.observeWaitCondition 通过 MutationObserver 在 DOM 变化后即刻唤醒返回', async () => {
    const { document, window } = createFakeDom()
    const listeners = new Set<() => void>()
    class FakeMutationObserver {
      private readonly cb: () => void
      constructor(cb: () => void) {
        this.cb = cb
      }
      observe(): void {
        listeners.add(this.cb)
      }
      disconnect(): void {
        listeners.delete(this.cb)
      }
    }
    ;(window as unknown as { MutationObserver: unknown }).MutationObserver = FakeMutationObserver

    const engine = createProbeEngine({
      document: document as unknown as Document,
      window: window as unknown as Window,
      docGen: 'g_obs',
    })

    const startedAt = Date.now()
    setTimeout(() => {
      const badge = document.el('span', { text: '批量改价已完成' })
      document.body.appendChild(badge)
      for (const notify of listeners) notify()
    }, 10)

    const outcome = await engine.observeWaitCondition({ text: '批量改价已完成' }, 240)
    const elapsed = Date.now() - startedAt
    expect(outcome.matched).toBe(true)
    expect(elapsed).toBeLessThan(150)
    expect(listeners.size).toBe(0)
  })

  it('NetworkActivityTracker.waitForIdle 在在途请求归零满 quietMs 后精确唤醒', async () => {
    let clockNow = 10_000
    let onSend: ((details: { id: number; webContentsId?: number; resourceType?: string }) => void) | null = null
    let onDone: ((details: { id: number; webContentsId?: number }) => void) | null = null
    const tracker = new NetworkActivityTracker({ clock: { now: () => clockNow } })
    tracker.attachSession({
      webRequest: {
        onSendHeaders: (fn) => {
          onSend = fn
        },
        onCompleted: (fn) => {
          onDone = fn
        },
        onErrorOccurred: () => {},
      },
    })

    onSend!({ id: 1, webContentsId: 42, resourceType: 'xhr' })
    setTimeout(() => {
      clockNow += 15
      onDone!({ id: 1, webContentsId: 42 })
    }, 15)

    const started = Date.now()
    const idlePromise = tracker.waitForIdle(42, 20, 1_000)
    // 请求完成后推进时钟满足 quietMs 窗口
    setTimeout(() => {
      clockNow += 25
    }, 20)
    const idle = await idlePromise
    const elapsed = Date.now() - started
    expect(idle).toBe(true)
    expect(elapsed).toBeLessThan(200)
  })

  it('SOCKS5 loopback preauthPoolSize 在首次请求后按需后台补池，且上游空闲断连时自动无损回退重拨', async () => {
    let authCount = 0
    const activeUpstreams = new Set<Socket>()

    const upstreamServer = createServer((socket) => {
      activeUpstreams.add(socket)
      socket.on('close', () => activeUpstreams.delete(socket))
      socket.on('error', () => socket.destroy())
      socket.on('end', () => socket.end())
      let buf = Buffer.alloc(0)
      let stage: 'greeting' | 'auth' | 'connect' | 'echo' = 'greeting'
      socket.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk])
        if (stage === 'greeting') {
          if (buf.length < 3) return
          buf = buf.subarray(3)
          socket.write(Buffer.from([0x05, 0x02]))
          stage = 'auth'
        }
        if (stage === 'auth') {
          if (buf.length < 2) return
          const ulen = buf[1]!
          if (buf.length < 3 + ulen) return
          const plen = buf[2 + ulen]!
          if (buf.length < 3 + ulen + plen) return
          buf = buf.subarray(3 + ulen + plen)
          authCount += 1
          socket.write(Buffer.from([0x01, 0x00]))
          stage = 'connect'
        }
        if (stage === 'connect') {
          if (buf.length < 5) return
          const atyp = buf[3]!
          const total = atyp === 0x03 ? 7 + buf[4]! : 10
          if (buf.length < total) return
          buf = buf.subarray(total)
          socket.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0x00, 0x50]))
          stage = 'echo'
        }
        if (stage === 'echo' && buf.length > 0) {
          const payload = buf
          buf = Buffer.alloc(0)
          socket.write(payload)
        }
      })
    })
    openServers.push({ server: upstreamServer, sockets: activeUpstreams })

    const upstreamPort = await new Promise<number>((resolve, reject) => {
      upstreamServer.once('error', reject)
      upstreamServer.listen(0, '127.0.0.1', () => {
        const addr = upstreamServer.address()
        if (addr === null || typeof addr === 'string') reject(new Error('no port'))
        else resolve(addr.port)
      })
    })

    const registry = createSocks5LoopbackRegistry({ preauthPoolSize: 2 })
    try {
      const endpoint = await registry.ensure('ses_pool', {
        host: '127.0.0.1',
        port: upstreamPort,
        username: 'u1',
        password: 'p1',
      })
      // ensure 本身零主动外联（守空闲零偷跑纪律）
      expect(authCount).toBe(0)

      const roundtripThroughLoopback = (msg: string): Promise<string> =>
        new Promise((resolve, reject) => {
          const client = createConnection({ host: endpoint.localHost, port: endpoint.localPort })
          let step: 'greet' | 'connect' | 'payload' = 'greet'
          client.once('error', reject)
          client.once('connect', () => {
            client.write(Buffer.from([0x05, 0x01, 0x00]))
          })
          client.on('data', (chunk) => {
            if (step === 'greet') {
              expect(chunk[0]).toBe(0x05)
              expect(chunk[1]).toBe(0x00)
              step = 'connect'
              const hostBuf = Buffer.from('shop.invalid', 'utf8')
              client.write(
                Buffer.concat([
                  Buffer.from([0x05, 0x01, 0x00, 0x03, hostBuf.length]),
                  hostBuf,
                  Buffer.from([0x00, 80]),
                ]),
              )
              return
            }
            if (step === 'connect') {
              expect(chunk[1]).toBe(0x00)
              step = 'payload'
              client.write(Buffer.from(msg, 'utf8'))
              return
            }
            const echoed = chunk.toString('utf8')
            client.end()
            resolve(echoed)
          })
        })

      // 首次请求触发 1 次实时握手 + 后台补满 2 条预认证连接（共 3 次 auth）
      expect(await roundtripThroughLoopback('ping-1')).toBe('ping-1')
      const deadline = Date.now() + 1_000
      while (authCount < 3 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      expect(authCount).toBe(3)

      // 第二次请求直接消费池内预认证连接（无需等待同步 auth，后台再补 1 条至 4）
      expect(await roundtripThroughLoopback('ping-2')).toBe('ping-2')

      // 模拟上游主动断开所有空闲预热连接，下一次请求必须无损回退到即时重拨而非报错
      for (const sock of activeUpstreams) sock.destroy()
      await new Promise((resolve) => setTimeout(resolve, 20))

      expect(await roundtripThroughLoopback('ping-after-drop')).toBe('ping-after-drop')
    } finally {
      await registry.closeAll()
    }
  })
})

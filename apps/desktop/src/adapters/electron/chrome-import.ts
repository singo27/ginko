/**
 * Chrome 迁移适配层：书签导入（HTML / `Bookmarks` JSON）与历史导入（只读副本）。
 *
 * 契约：`docs/decisions/01-foundation-and-architecture.md`；
 * 产品验收：`docs/product/product-design.md` S17。
 *
 * 纪律：
 * - Chrome 的数据一律按**外部不可信输入**处理：解析容错、失败可跳过、绝不阻塞应用启动；
 * - 历史只在检测到 Chrome 已退出时导入（`History` 被占用时先复制到临时目录再只读打开）；
 * - 只写入当前身份的 `history_entries` / `bookmarks`，不碰分区登录态。
 */
import { execFile, spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { app, dialog, type BrowserWindow } from 'electron'
import {
  FAVICON_MAX_ORIGINS_PER_SESSION,
  GinkoError,
  mapChromeHistoryRows,
  newId,
  parseChromeBookmarksHtml,
  parseChromeBookmarksJson,
  planBookmarkTreeImport,
} from '@ginko/browser-core'
import type { BrowserStore, Clock } from '@ginko/browser-core'
import type { ChromeImportResult } from '@ginko/contracts'
import { readChromeHistoryOffThread } from '../chrome-history-worker'
import { rasterizeFaviconDataUrl } from './favicon-raster'

export type ChromeImporterOptions = {
  store: BrowserStore
  clock: Clock
  rasterizeFavicon?: (dataUrl: string) => string | null
}

const MAX_MESSAGES = 10

/** Chrome 书签 / 历史导入器（只在 main 进程使用）。 */
export class ChromeImporter {
  private readonly store: BrowserStore
  private readonly clock: Clock
  private readonly rasterizeFavicon: (dataUrl: string) => string | null

  constructor(options: ChromeImporterOptions) {
    this.store = options.store
    this.clock = options.clock
    this.rasterizeFavicon = options.rasterizeFavicon ?? ((dataUrl) => rasterizeFaviconDataUrl(dataUrl))
  }

  /** 导入书签：弹系统文件选择框，用户取消则返回 ok:false（不抛错）。 */
  async importBookmarks(
    window: BrowserWindow | null,
    sessionId: string | null,
    mode: 'html' | 'json',
    scope: 'global' | 'session' = sessionId === null ? 'global' : 'session',
  ): Promise<ChromeImportResult> {
    const filters =
      mode === 'html'
        ? [{ name: 'Chrome 书签 HTML', extensions: ['html', 'htm'] }]
        : [{ name: 'Chrome Bookmarks（含无后缀文件）', extensions: ['json', '*'] }]
    const picked = window
      ? await dialog.showOpenDialog(window, {
          title: '选择 Chrome 导出的书签文件',
          properties: ['openFile'],
          filters,
        })
      : await dialog.showOpenDialog({ title: '选择 Chrome 导出的书签文件', properties: ['openFile'], filters })
    if (picked.canceled || picked.filePaths.length === 0) {
      return this.emptyResult('bookmarks', false, ['已取消选择文件'])
    }
    const filePath = picked.filePaths[0]
    if (filePath === undefined) return this.emptyResult('bookmarks', false, ['未选择文件'])
    return this.importBookmarksFile(sessionId, filePath, mode, scope)
  }

  /** 从指定书签文件导入（能力层之外的测试 / 拖拽导入复用；不弹对话框）。 */
  importBookmarksFile(
    sessionId: string | null,
    filePath: string,
    mode: 'html' | 'json',
    scope: 'global' | 'session' = sessionId === null ? 'global' : 'session',
  ): ChromeImportResult {
    let content: string
    try {
      content = readFileSync(filePath, 'utf8')
    } catch (error) {
      return this.emptyResult('bookmarks', false, [
        `读取文件失败：${error instanceof Error ? error.message : String(error)}`,
      ])
    }

    try {
      const now = this.clock.now()
      const parsed = mode === 'html' ? parseChromeBookmarksHtml(content) : parseChromeBookmarksJson(content)
      const target =
        scope === 'global'
          ? ({ scope: 'global' } as const)
          : ({ scope: 'session', sessionId: sessionId ?? '' } as const)
      const planned = planBookmarkTreeImport({
        parsed,
        scope,
        sessionId: scope === 'global' ? null : sessionId,
        existingNodes: this.store.listBookmarkTree(target),
        now,
        idGenerator: (ts) => newId('bm', ts),
      })
      this.store.transaction(() => {
        if (planned.nodes.length > 0) this.store.insertImportedTree(planned.nodes)
        if (scope === 'session' && sessionId !== null) {
          const existingFavicons = this.store.listSiteFavicons(sessionId)
          let faviconCount = Object.keys(existingFavicons).length
          for (const item of planned.favicons) {
            if (faviconCount >= FAVICON_MAX_ORIGINS_PER_SESSION) break
            if (existingFavicons[item.origin] !== undefined) continue
            const normalized = this.rasterizeFavicon(item.dataUrl)
            if (normalized === null) continue
            this.store.upsertSiteFavicon({
              sessionId,
              origin: item.origin,
              dataUrl: normalized,
              // 历史导入图标用基线时间戳 0，确保不挤掉用户近期实访采集的站点图标。
              updatedAt: 0,
            })
            existingFavicons[item.origin] = normalized
            faviconCount += 1
          }
        }
      })
      return {
        kind: 'bookmarks',
        ok: true,
        imported: planned.urlCount,
        duplicates: planned.duplicates,
        skipped: parsed.ignoredCount,
        messages: parsed.errors.slice(0, MAX_MESSAGES).map((error) => `解析提示：${error.message}`),
      }
    } catch (error) {
      if (error instanceof GinkoError) {
        return this.emptyResult('bookmarks', false, [`书签文件无法解析：${error.message}`])
      }
      return this.emptyResult('bookmarks', false, [
        `导入失败：${error instanceof Error ? error.message : String(error)}`,
      ])
    }
  }

  /**
   * 导入历史：仅在 Chrome 已退出时以只读副本导入，失败可跳过且**不阻塞启动**。
   * 返回 ok:false 时 `messages` 给出可解释原因（例如「请先退出 Chrome」）。
   */
  async importHistory(_window: BrowserWindow | null, sessionId: string): Promise<ChromeImportResult> {
    if (await this.isChromeRunningAsync()) {
      return this.emptyResult('history', false, [
        '检测到 Chrome 正在运行：请先退出 Chrome 再导入历史（只读副本要求库未被占用）',
      ])
    }
    const historyPath = this.findChromeHistoryPath()
    if (historyPath === null) {
      return this.emptyResult('history', false, [
        '未找到 Chrome 历史库（可在「设置 → 数据与迁移」中手动导出后使用本地文件导入）',
      ])
    }
    return this.importHistoryFileAsync(sessionId, historyPath)
  }

  /**
   * 异步导入指定 Chrome `History` 库文件（见 `docs/design/architecture.md` §3）：
   * 临时复制 + SQLite 只读抽取 + 2 万行映射全部在 `worker_threads` 执行，
   * 主线程仅分批（每批 500 条让出事件循环）幂等落库，避免导入大历史库卡顿主线程。
   */
  async importHistoryFileAsync(sessionId: string, historyPath: string): Promise<ChromeImportResult> {
    try {
      const mapped = await readChromeHistoryOffThread({
        historyPath,
        sessionId,
        now: this.clock.now(),
        limit: 20_000,
      })
      const CHUNK_SIZE = 500
      let imported = 0
      for (let start = 0; start < mapped.entries.length; start += CHUNK_SIZE) {
        const end = Math.min(start + CHUNK_SIZE, mapped.entries.length)
        this.store.transaction(() => {
          for (let i = start; i < end; i += 1) {
            if (this.store.insertHistoryEntryIfAbsent(mapped.entries[i]!) > 0) imported += 1
          }
        })
        if (end < mapped.entries.length) {
          await new Promise<void>((resolve) => setImmediate(resolve))
        }
      }
      const messages: string[] = []
      if (mapped.skippedNonHttp > 0) messages.push(`跳过 ${mapped.skippedNonHttp} 条非 http(s) 记录`)
      if (mapped.skippedDuplicate > 0) messages.push(`跳过 ${mapped.skippedDuplicate} 条重复记录`)
      if (mapped.skippedEmpty > 0) messages.push(`跳过 ${mapped.skippedEmpty} 条空地址记录`)
      return {
        kind: 'history',
        ok: true,
        imported,
        duplicates: mapped.skippedDuplicate,
        skipped: mapped.skippedNonHttp + mapped.skippedEmpty,
        messages: messages.slice(0, MAX_MESSAGES),
      }
    } catch (error) {
      return this.emptyResult('history', false, [
        `历史导入失败（已跳过，不影响使用）：${error instanceof Error ? error.message : String(error)}`,
      ])
    }
  }

  /**
   * 从指定 Chrome `History` 库文件导入（测试 / 手动指定 profile 路径复用）。
   * 仍会复制到临时目录后只读打开，绝不占用原库。
   */
  importHistoryFile(sessionId: string, historyPath: string): ChromeImportResult {
    const tempDir = mkdtempSync(join(tmpdir(), 'ginko-chrome-history-'))
    const tempDb = join(tempDir, 'History')
    try {
      copyFileSync(historyPath, tempDb)
      for (const suffix of ['-wal', '-shm']) {
        const sidecar = `${historyPath}${suffix}`
        if (existsSync(sidecar)) copyFileSync(sidecar, `${tempDb}${suffix}`)
      }
      const db = new DatabaseSync(tempDb, { readOnly: true })
      try {
        const statement = db.prepare(
          'SELECT url, title, last_visit_time FROM urls ORDER BY last_visit_time DESC LIMIT 20000',
        )
        // Chrome 的 last_visit_time 是 1601 起的微秒，超出 Number.MAX_SAFE_INTEGER：
        // 必须让 node:sqlite 按 BigInt 读出（number 路径会抛「Value is too large」）
        statement.setReadBigInts(true)
        const rows = statement.all() as Array<{
          url: string
          title: string
          last_visit_time: number | bigint
        }>
        const mapped = mapChromeHistoryRows(rows, {
          sessionId,
          now: this.clock.now(),
          limit: 20000,
        })
        let imported = 0
        // 幂等 + 原子：同一 Chrome 库重复导入不翻倍；中途失败整体回滚，不留半批。
        this.store.transaction(() => {
          for (const entry of mapped.entries) {
            if (this.store.insertHistoryEntryIfAbsent(entry) > 0) imported += 1
          }
        })
        const messages: string[] = []
        if (mapped.skippedNonHttp > 0) messages.push(`跳过 ${mapped.skippedNonHttp} 条非 http(s) 记录`)
        if (mapped.skippedDuplicate > 0) messages.push(`跳过 ${mapped.skippedDuplicate} 条重复记录`)
        if (mapped.skippedEmpty > 0) messages.push(`跳过 ${mapped.skippedEmpty} 条空地址记录`)
        return {
          kind: 'history',
          ok: true,
          imported,
          duplicates: mapped.skippedDuplicate,
          skipped: mapped.skippedNonHttp + mapped.skippedEmpty,
          messages: messages.slice(0, MAX_MESSAGES),
        }
      } finally {
        db.close()
      }
    } catch (error) {
      return this.emptyResult('history', false, [
        `历史导入失败（已跳过，不影响使用）：${error instanceof Error ? error.message : String(error)}`,
      ])
    } finally {
      rmSync(tempDir, { recursive: true, force: true })
    }
  }

  /** 异步进程表检查，避免主线程 `spawnSync` 阻塞。 */
  isChromeRunningAsync(): Promise<boolean> {
    const [cmd, args] = process.platform === 'win32' ? ['tasklist', ['/FO', 'CSV']] : ['ps', ['-ax', '-o', 'comm=']]
    return new Promise((resolve) => {
      execFile(cmd, args, { encoding: 'utf8', timeout: 3_000 }, (error, stdout) => {
        if (error !== null) {
          resolve(false)
          return
        }
        const output = stdout ?? ''
        if (process.platform === 'linux') {
          resolve(/(?:^|\/)(?:google-)?chrome(?:-stable|-beta|-unstable)?\b|\bchromium(?:-browser)?\b/im.test(output))
          return
        }
        resolve(/Google Chrome/i.test(output) || /chrome\.exe/i.test(output))
      })
    })
  }

  /** 通过进程表判断 Chrome 是否在运行（跨平台尽力而为，判定失败按「未运行」处理）。 */
  isChromeRunning(): boolean {
    try {
      const result =
        process.platform === 'win32'
          ? spawnSync('tasklist', ['/FO', 'CSV'], { encoding: 'utf8' })
          : spawnSync('ps', ['-ax', '-o', 'comm='], { encoding: 'utf8' })
      const output = result.stdout ?? ''
      if (process.platform === 'linux') {
        return /(?:^|\/)(?:google-)?chrome(?:-stable|-beta|-unstable)?\b|\bchromium(?:-browser)?\b/im.test(output)
      }
      return /Google Chrome/i.test(output) || /chrome\.exe/i.test(output)
    } catch {
      return false
    }
  }

  /** 找到 Chrome 默认 profile 的历史库路径（找不到返回 null）。 */
  findChromeHistoryPath(): string | null {
    const candidates: string[] = []
    const appData = app.getPath('appData')
    const home = app.getPath('home')
    if (process.platform === 'darwin') {
      for (const profile of ['Default', 'Profile 1', 'Profile 2', 'Profile 3']) {
        candidates.push(join(appData, 'Google', 'Chrome', profile, 'History'))
      }
    } else if (process.platform === 'win32') {
      candidates.push(join(home, 'AppData', 'Local', 'Google', 'Chrome', 'User Data', 'Default', 'History'))
    } else {
      candidates.push(join(home, '.config', 'google-chrome', 'Default', 'History'))
      candidates.push(join(home, '.config', 'chromium', 'Default', 'History'))
    }
    return candidates.find((candidate) => existsSync(candidate)) ?? null
  }

  private emptyResult(kind: ChromeImportResult['kind'], ok: boolean, messages: string[]): ChromeImportResult {
    return {
      kind,
      ok,
      imported: 0,
      duplicates: 0,
      skipped: 0,
      messages: messages.slice(0, MAX_MESSAGES),
    }
  }
}

/** 供测试 / 诊断：书签文件名（不读取内容）。 */
export function bookmarksFileName(filePath: string): string {
  return basename(filePath)
}

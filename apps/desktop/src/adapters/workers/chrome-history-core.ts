/**
 * Chrome 历史库只读扫描与时间戳换算共享核心（零 Electron / workspace 运行时依赖）。
 */
import { copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const CHROME_EPOCH_OFFSET_US = 11_644_473_600_000_000n

export type ChromeHistoryCoreEntry = {
  readonly sessionId: string
  readonly url: string
  readonly title: string
  readonly visitedAt: number
}

export type ChromeHistoryCoreResult = {
  readonly entries: ChromeHistoryCoreEntry[]
  readonly skippedNonHttp: number
  readonly skippedDuplicate: number
  readonly skippedEmpty: number
}

function chromeTimeToUnixMs(raw: unknown): number {
  if (raw === null || raw === undefined) return 0
  let us: bigint
  if (typeof raw === 'bigint') {
    us = raw
  } else if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    us = BigInt(Math.trunc(raw))
  } else {
    return 0
  }
  if (us <= CHROME_EPOCH_OFFSET_US) return 0
  const ms = Number((us - CHROME_EPOCH_OFFSET_US) / 1000n)
  return Number.isSafeInteger(ms) && ms > 0 ? ms : 0
}

function isAllowedHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

function normalizeUrlForCompare(raw: string): string {
  const trimmed = raw.trim()
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return trimmed
    return parsed.origin + parsed.pathname + parsed.search + parsed.hash
  } catch {
    return trimmed
  }
}

export function readChromeHistoryDatabase(input: {
  readonly historyPath: string
  readonly sessionId: string
  readonly limit: number
}): ChromeHistoryCoreResult {
  const tempDir = mkdtempSync(join(tmpdir(), 'ginko-chrome-history-'))
  const tempDb = join(tempDir, 'History')
  try {
    copyFileSync(input.historyPath, tempDb)
    for (const suffix of ['-wal', '-shm']) {
      const sidecar = `${input.historyPath}${suffix}`
      if (existsSync(sidecar)) copyFileSync(sidecar, `${tempDb}${suffix}`)
    }
    const db = new DatabaseSync(tempDb, { readOnly: true })
    let rows: Array<{ url?: unknown; title?: unknown; last_visit_time?: unknown }>
    try {
      const stmt = db.prepare('SELECT url, title, last_visit_time FROM urls ORDER BY last_visit_time DESC LIMIT ?')
      stmt.setReadBigInts(true)
      rows = stmt.all(input.limit) as Array<{ url?: unknown; title?: unknown; last_visit_time?: unknown }>
    } finally {
      db.close()
    }
    const candidates: ChromeHistoryCoreEntry[] = []
    let skippedNonHttp = 0
    let skippedEmpty = 0
    for (const row of rows) {
      const url = typeof row.url === 'string' ? row.url.trim() : ''
      if (url === '') {
        skippedEmpty += 1
        continue
      }
      if (!isAllowedHttpUrl(url)) {
        skippedNonHttp += 1
        continue
      }
      const visitedAt = chromeTimeToUnixMs(row.last_visit_time)
      if (visitedAt <= 0) {
        skippedEmpty += 1
        continue
      }
      const rawTitle = typeof row.title === 'string' ? row.title.trim() : ''
      candidates.push({
        sessionId: input.sessionId,
        url,
        title: rawTitle === '' ? url : rawTitle,
        visitedAt,
      })
    }
    candidates.sort((left, right) => right.visitedAt - left.visitedAt)
    const entries: ChromeHistoryCoreEntry[] = []
    let skippedDuplicate = 0
    let previousCompareKey: string | null = null
    for (const candidate of candidates) {
      const compareKey = normalizeUrlForCompare(candidate.url)
      if (compareKey === previousCompareKey) {
        skippedDuplicate += 1
        continue
      }
      previousCompareKey = compareKey
      entries.push(candidate)
      if (entries.length >= input.limit) break
    }
    return { entries, skippedNonHttp, skippedDuplicate, skippedEmpty }
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
}

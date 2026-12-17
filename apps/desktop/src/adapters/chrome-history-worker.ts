/**
 * Chrome 2 万行历史读取与转换的 `worker_threads` 卸载通道（见 `docs/design/architecture.md` §3）：
 * - 在独立工作线程内完成 Chrome `History`（含 `-wal`/`-shm`）临时复制、只读 SQLite 读取、
 *   1601 微秒时间戳换算、http(s) 过滤与相邻同 URL 折叠（语义与 `mapChromeHistoryRows` 严格一致）；
 * - 自包含 inline worker 脚本（仅依赖 Node 内建模块，兼容单文件 `dist/electron/main.cjs`）；
 * - 临时目录在 `finally` 中回收完成后再 `postMessage`，杜绝主线程 `worker.terminate()` 竞争导致临时库泄露。
 */
import { Worker } from 'node:worker_threads'
import type { HistoryEntryRecord } from '@ginko/browser-core'

export type ChromeHistoryWorkerResult = {
  readonly entries: Array<Omit<HistoryEntryRecord, 'id'>>
  readonly skippedNonHttp: number
  readonly skippedDuplicate: number
  readonly skippedEmpty: number
}

const INLINE_CHROME_HISTORY_WORKER_SOURCE = `
'use strict';
const { copyFileSync, existsSync, mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { parentPort, workerData } = require('node:worker_threads');

const CHROME_EPOCH_OFFSET_US = 11644473600000000n;

function chromeTimeToUnixMs(raw) {
  if (raw === null || raw === undefined) return 0;
  let us;
  if (typeof raw === 'bigint') {
    us = raw;
  } else if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    us = BigInt(Math.trunc(raw));
  } else {
    return 0;
  }
  if (us <= CHROME_EPOCH_OFFSET_US) return 0;
  const ms = Number((us - CHROME_EPOCH_OFFSET_US) / 1000n);
  return Number.isSafeInteger(ms) && ms > 0 ? ms : 0;
}

function isAllowedHttpUrl(raw) {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function normalizeUrlForCompare(raw) {
  const trimmed = raw.trim();
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return trimmed;
    return parsed.origin + parsed.pathname + parsed.search + parsed.hash;
  } catch {
    return trimmed;
  }
}

function run() {
  const { historyPath, sessionId, limit } = workerData;
  const tempDir = mkdtempSync(join(tmpdir(), 'ginko-chrome-history-'));
  const tempDb = join(tempDir, 'History');
  let message;
  try {
    copyFileSync(historyPath, tempDb);
    for (const suffix of ['-wal', '-shm']) {
      const sidecar = historyPath + suffix;
      if (existsSync(sidecar)) copyFileSync(sidecar, tempDb + suffix);
    }
    const db = new DatabaseSync(tempDb, { readOnly: true });
    let rows;
    try {
      const stmt = db.prepare('SELECT url, title, last_visit_time FROM urls ORDER BY last_visit_time DESC LIMIT ?');
      stmt.setReadBigInts(true);
      rows = stmt.all(limit);
    } finally {
      db.close();
    }
    const candidates = [];
    let skippedNonHttp = 0;
    let skippedEmpty = 0;
    for (const row of rows) {
      const url = typeof row.url === 'string' ? row.url.trim() : '';
      if (url === '') { skippedEmpty += 1; continue; }
      if (!isAllowedHttpUrl(url)) { skippedNonHttp += 1; continue; }
      const visitedAt = chromeTimeToUnixMs(row.last_visit_time);
      if (visitedAt <= 0) { skippedEmpty += 1; continue; }
      const rawTitle = typeof row.title === 'string' ? row.title.trim() : '';
      candidates.push({
        sessionId,
        url,
        title: rawTitle === '' ? url : rawTitle,
        visitedAt,
      });
    }
    candidates.sort((left, right) => right.visitedAt - left.visitedAt);
    const entries = [];
    let skippedDuplicate = 0;
    let previousCompareKey = null;
    for (const candidate of candidates) {
      const compareKey = normalizeUrlForCompare(candidate.url);
      if (compareKey === previousCompareKey) {
        skippedDuplicate += 1;
        continue;
      }
      previousCompareKey = compareKey;
      entries.push(candidate);
      if (entries.length >= limit) break;
    }
    message = { ok: true, result: { entries, skippedNonHttp, skippedDuplicate, skippedEmpty } };
  } catch (error) {
    message = { ok: false, error: error && error.message ? error.message : String(error) };
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
  parentPort.postMessage(message);
}
run();
`

export function readChromeHistoryOffThread(input: {
  readonly historyPath: string
  readonly sessionId: string
  readonly now: number
  readonly limit?: number
}): Promise<ChromeHistoryWorkerResult> {
  const limit = Math.max(1, Math.min(20_000, Math.floor(input.limit ?? 20_000)))
  return new Promise<ChromeHistoryWorkerResult>((resolve, reject) => {
    const worker = new Worker(INLINE_CHROME_HISTORY_WORKER_SOURCE, {
      eval: true,
      workerData: {
        historyPath: input.historyPath,
        sessionId: input.sessionId,
        now: input.now,
        limit,
      },
    })
    worker.unref()
    let settled = false
    const done = (fn: () => void) => {
      if (settled) return
      settled = true
      void worker.terminate().catch(() => undefined)
      fn()
    }
    worker.on('message', (msg: { ok?: boolean; result?: ChromeHistoryWorkerResult; error?: string }) => {
      if (msg?.ok === true && msg.result !== undefined) {
        done(() => resolve(msg.result!))
      } else {
        done(() => reject(new Error(msg?.error ?? 'chrome_history_worker_failed')))
      }
    })
    worker.on('error', (error: unknown) => {
      done(() => reject(error instanceof Error ? error : new Error(String(error))))
    })
    worker.on('exit', (code) => {
      if (!settled) done(() => reject(new Error(`chrome_history_worker_exited_${code}`)))
    })
  })
}

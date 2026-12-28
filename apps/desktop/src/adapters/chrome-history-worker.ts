/**
 * Chrome 2 万行历史读取与转换的 `worker_threads` 卸载通道（加载编译产物 `chrome-history-worker.cjs`）。
 */
import { Worker } from 'node:worker_threads'
import type { HistoryEntryRecord } from '@ginko/browser-core'
import { resolveWorkerScriptPath } from './workers/resolve-worker'

export type ChromeHistoryWorkerResult = {
  readonly entries: Array<Omit<HistoryEntryRecord, 'id'>>
  readonly skippedNonHttp: number
  readonly skippedDuplicate: number
  readonly skippedEmpty: number
}

export function readChromeHistoryOffThread(input: {
  readonly historyPath: string
  readonly sessionId: string
  readonly now: number
  readonly limit?: number
}): Promise<ChromeHistoryWorkerResult> {
  const limit = Math.max(1, Math.min(20_000, Math.floor(input.limit ?? 20_000)))
  return new Promise<ChromeHistoryWorkerResult>((resolve, reject) => {
    const workerPath = resolveWorkerScriptPath('chrome-history-worker', 'chrome-history.worker.ts')
    const worker = new Worker(workerPath, {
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

/**
 * Chrome 历史库读取 `worker_threads` 独立入口（经 Vite 编译为 `dist/electron/chrome-history-worker.cjs`）。
 */
import { parentPort, workerData } from 'node:worker_threads'
import { readChromeHistoryDatabase } from './chrome-history-core.ts'

const port = parentPort
const input = workerData as { historyPath: string; sessionId: string; limit: number }

if (port !== null) {
  try {
    const result = readChromeHistoryDatabase(input)
    port.postMessage({ ok: true, result })
  } catch (error) {
    port.postMessage({ ok: false, error: error instanceof Error ? error.message : String(error) })
  }
}

/**
 * Chrome 本地密码库解密 `worker_threads` 独立入口（经 Vite 编译为 `dist/electron/chrome-passwords-worker.cjs`）。
 */
import { parentPort, workerData } from 'node:worker_threads'
import { processChromeLoginDatabases } from './chrome-passwords-core.ts'

const port = parentPort
const input = workerData as { dbPaths: readonly string[]; platform: NodeJS.Platform }

function requestSecretFromMain(): Promise<string | null> {
  if (port === null) return Promise.resolve(null)
  return new Promise((resolve) => {
    const onMessage = (msg: { type?: string; secret?: unknown }) => {
      if (msg?.type === 'secret') {
        port.off('message', onMessage)
        resolve(typeof msg.secret === 'string' ? msg.secret : null)
      }
    }
    port.on('message', onMessage)
    port.postMessage({ type: 'need-secret' })
  })
}

async function run(): Promise<void> {
  if (port === null) return
  try {
    const result = await processChromeLoginDatabases(input.dbPaths, input.platform, requestSecretFromMain)
    port.postMessage({ type: 'result', ok: true, result })
  } catch (error) {
    port.postMessage({
      type: 'result',
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    })
  }
}

void run()

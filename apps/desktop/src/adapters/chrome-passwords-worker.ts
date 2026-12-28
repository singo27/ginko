/**
 * Chrome 本地 `Login Data` 读取与解密 `worker_threads` 卸载通道（加载编译产物 `chrome-passwords-worker.cjs`）。
 */
import { Worker } from 'node:worker_threads'
import type { ImportedPasswordEntry } from '@ginko/browser-core'
import { resolveWorkerScriptPath } from './workers/resolve-worker'

export type ChromeLoginDbWorkerResult = {
  entries: ImportedPasswordEntry[]
  skipped: number
  duplicates: number
  undecryptable: number
  v20Blocked: boolean
  messages: string[]
}

export type ChromePasswordsWorkerOptions = {
  readonly dbPaths: readonly string[]
  readonly platform: NodeJS.Platform
  readonly requestSecret: () => Promise<string | null>
  readonly onWorkerSpawned?: (threadId: number) => void
  readonly createWorker?: (scriptPath: string, options: { workerData: unknown }) => Worker
}

export function readChromeLoginDatabasesOffThread(
  options: ChromePasswordsWorkerOptions,
): Promise<ChromeLoginDbWorkerResult> {
  return new Promise<ChromeLoginDbWorkerResult>((resolve, reject) => {
    const spawnWorker = options.createWorker ?? ((scriptPath, opts) => new Worker(scriptPath, opts))
    let worker: Worker
    try {
      const workerPath = resolveWorkerScriptPath('chrome-passwords-worker', 'chrome-passwords.worker.ts')
      worker = spawnWorker(workerPath, {
        workerData: {
          dbPaths: [...options.dbPaths],
          platform: options.platform,
        },
      })
    } catch (error) {
      reject(error instanceof Error ? error : new Error(String(error)))
      return
    }
    options.onWorkerSpawned?.(worker.threadId)
    worker.unref?.()
    let settled = false
    const done = (fn: () => void) => {
      if (settled) return
      settled = true
      void worker.terminate().catch(() => undefined)
      fn()
    }
    worker.on('message', (msg: { type?: string; ok?: boolean; result?: ChromeLoginDbWorkerResult; error?: string }) => {
      if (msg?.type === 'need-secret') {
        void options
          .requestSecret()
          .then((secret) => {
            if (!settled) worker.postMessage({ type: 'secret', secret })
          })
          .catch(() => {
            if (!settled) worker.postMessage({ type: 'secret', secret: null })
          })
        return
      }
      if (msg?.type === 'result') {
        if (msg.ok === true && msg.result !== undefined) {
          done(() => resolve(msg.result!))
        } else {
          done(() => reject(new Error(msg.error ?? 'chrome_passwords_worker_failed')))
        }
      }
    })
    worker.on('error', (error: unknown) => {
      done(() => reject(error instanceof Error ? error : new Error(String(error))))
    })
    worker.on('exit', (code) => {
      if (!settled) done(() => reject(new Error(`chrome_passwords_worker_exited_${code}`)))
    })
  })
}

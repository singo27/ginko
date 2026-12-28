/**
 * 解析独立 `worker_threads` 脚本路径（单真源编译 Worker 解析器）：
 * - 已打包 `app.asar` 环境优先解析 `app.asar.unpacked/dist/electron/<bundle>.cjs`；
 * - 本地已编译 `dist/electron/main.cjs` 环境解析同目录 `<bundle>.cjs`；
 * - Vitest / 源码直跑环境（Node 24 原生 TS 擦除执行）直接解析 `src/adapters/workers/<tsFile>`。
 */
import { existsSync } from 'node:fs'
import { dirname, join, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

export function resolveWorkerScriptPath(workerBundleName: string, devWorkerTsFile: string): string {
  const filename = `${workerBundleName}.cjs`
  const currentDir =
    typeof __dirname === 'string' && __dirname !== '' ? __dirname : dirname(fileURLToPath(import.meta.url))

  const isCompiledBundle =
    (typeof __filename === 'string' && __filename.endsWith('.cjs')) ||
    currentDir.endsWith(`${sep}dist${sep}electron`) ||
    currentDir.endsWith('/dist/electron')

  if (isCompiledBundle) {
    const asarMarker = `${sep}app.asar${sep}`
    if (currentDir.includes(asarMarker)) {
      const unpacked = join(currentDir.replace(asarMarker, `${sep}app.asar.unpacked${sep}`), filename)
      if (existsSync(unpacked)) return unpacked
    }
    const sibling = join(currentDir, filename)
    if (existsSync(sibling)) return sibling
  }

  const devPath = join(currentDir, devWorkerTsFile)
  if (existsSync(devPath)) return devPath

  const distFallback = join(currentDir, '..', '..', '..', 'dist', 'electron', filename)
  if (existsSync(distFallback)) return distFallback

  throw new Error(`找不到工作线程脚本：${workerBundleName}（已查 ${devPath} 与 ${distFallback}）`)
}

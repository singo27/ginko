/**
 * 常驻 TypeScript 增量类型检查 Worker（`node:worker_threads`）：
 * 同一线程内仅加载一次 `typescript` 编译器，调用官方 `ts.performIncrementalCompilation` 顺序消费多个 `tsconfig*.json`，
 * 在 `noEmit: true` + `incremental: true` 下仅重检受影响文件并可靠落盘 `node_modules/.cache/tsbuildinfo/*.tsbuildinfo`，
 * 彻底消除多子包重复拉起独立 Node + `tsc` 子进程的 V8 冷启动开销。
 */
import { mkdirSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { parentPort, workerData } from 'node:worker_threads'

const anchorPkgJson = workerData?.anchorPkgJson
const requireTs = createRequire(anchorPkgJson)
const ts = requireTs('typescript')

function runTsCheck({ cwdAbs, tsconfigName, fallbackBuildInfoPath, cold }) {
  const startedAt = Date.now()
  const configPath = resolve(cwdAbs, tsconfigName)
  const formatHost = {
    getCanonicalFileName: (fileName) => fileName,
    getCurrentDirectory: () => cwdAbs,
    getNewLine: () => '\n',
  }

  const configFile = ts.readConfigFile(configPath, ts.sys.readFile)
  if (configFile.error) {
    return {
      ok: false,
      code: 2,
      ms: Date.now() - startedAt,
      output: ts.formatDiagnosticsWithColorAndContext([configFile.error], formatHost).trim(),
    }
  }

  const parsed = ts.parseJsonConfigFileContent(
    configFile.config,
    ts.sys,
    cwdAbs,
    { noEmit: true, incremental: true },
    configPath,
  )

  const tsBuildInfoFile = parsed.options.tsBuildInfoFile || fallbackBuildInfoPath
  parsed.options.tsBuildInfoFile = tsBuildInfoFile
  parsed.options.incremental = true
  parsed.options.noEmit = true

  mkdirSync(dirname(tsBuildInfoFile), { recursive: true })
  if (cold) {
    rmSync(tsBuildInfoFile, { force: true })
  }

  const diagnostics = []
  const exitStatus = ts.performIncrementalCompilation({
    rootNames: parsed.fileNames,
    options: parsed.options,
    configFileParsingDiagnostics: parsed.errors,
    reportDiagnostic: (diag) => {
      diagnostics.push(diag)
    },
  })

  if (exitStatus !== 0 || diagnostics.length > 0) {
    return {
      ok: false,
      code: exitStatus || 2,
      ms: Date.now() - startedAt,
      output: ts.formatDiagnosticsWithColorAndContext(diagnostics, formatHost).trim(),
    }
  }

  return {
    ok: true,
    code: 0,
    ms: Date.now() - startedAt,
    output: '',
  }
}

parentPort?.on('message', (msg) => {
  try {
    const result = runTsCheck(msg)
    parentPort?.postMessage({ reqId: msg.reqId, ...result })
  } catch (error) {
    parentPort?.postMessage({
      reqId: msg.reqId,
      ok: false,
      code: 1,
      ms: 0,
      output: error instanceof Error ? (error.stack ?? error.message) : String(error),
    })
  }
})

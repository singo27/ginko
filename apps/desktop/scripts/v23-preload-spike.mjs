#!/usr/bin/env node
/**
 * V23① 垫片 API spike（不进主线、不挂 check / m1:check）。
 *
 * 验证 Electron 45 `session.registerPreloadScript({ type: 'frame' })`：
 * 顶框 / 嵌套 iframe / Dedicated Worker 覆盖面，以及零 `window` 自定义全局。
 *
 * 用法（仓库根或本目录）：
 *   node apps/desktop/scripts/v23-preload-spike.mjs
 * 无窗：`--headless`（本脚本默认静默，不弹窗）。
 */
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { buildElectronSpawnSpec } from './electron-launch.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const selfPath = fileURLToPath(import.meta.url)
const shimPath = join(here, 'v23-preload-shim.cjs')
const MARK = 'V23-SHIM-PLATFORM'

const TOP_HTML = `<!doctype html>
<meta charset="utf-8">
<title>v23-top</title>
<script>
window.__v23Top = {
  platform: String(navigator.platform),
  isolatedFlag: window.__v23IsolatedOnly,
  preloadMeta: window.__v23PreloadMeta ?? null,
  customGlobals: Object.getOwnPropertyNames(window).filter((key) => key.startsWith('__v23') && key !== '__v23Top' && key !== '__v23Iframe' && key !== '__v23Worker')
}
</script>
<iframe id="child" src="/iframe.html"></iframe>
<iframe id="blank" src="about:blank"></iframe>
<script>
window.__v23Iframe = null
window.__v23Worker = null
window.addEventListener('message', (event) => {
  if (event.data && event.data.v23 === 'iframe') window.__v23Iframe = event.data.report
})
try {
  const blob = new Blob([
    "self.postMessage({ platform: String(navigator.platform), isolatedFlag: self.__v23IsolatedOnly, hasWindow: typeof window !== 'undefined' })"
  ], { type: 'text/javascript' })
  const worker = new Worker(URL.createObjectURL(blob))
  worker.onmessage = (event) => { window.__v23Worker = event.data }
  worker.onerror = () => { window.__v23Worker = { error: true } }
} catch (error) {
  window.__v23Worker = { error: String(error) }
}
</script>`

const IFRAME_HTML = `<!doctype html>
<meta charset="utf-8">
<title>v23-iframe</title>
<script>
parent.postMessage({
  v23: 'iframe',
  report: {
    platform: String(navigator.platform),
    isolatedFlag: window.__v23IsolatedOnly,
    preloadMeta: window.__v23PreloadMeta ?? null,
    customGlobals: Object.getOwnPropertyNames(window).filter((key) => key.startsWith('__v23'))
  }
}, '*')
</script>`

if (!process.versions.electron) {
  const require = createRequire(import.meta.url)
  const electronBinary = require('electron')
  const launch = buildElectronSpawnSpec({
    appPath: selfPath,
    headless: true,
    extraElectronFlags: ['--disable-gpu'],
    extraEnv: { GINKO_HEADLESS: '1' },
  })
  const child = spawn(electronBinary, launch.args, {
    stdio: 'inherit',
    env: launch.env,
    cwd: here,
  })
  child.on('exit', (code) => process.exit(code ?? 1))
} else {
  // 禁止顶层 await whenReady：ESM 评完之前 Electron 不会 emit ready，会死锁。
  void runPreloadSpike()
}

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server.address().port))
  })
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitFor(condition, timeoutMs = 8_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await condition()
    if (value) return value
    await sleep(80)
  }
  return null
}

function startFixtureHttp() {
  const server = createServer((request, response) => {
    const path = new URL(request.url ?? '/', 'http://127.0.0.1').pathname
    if (path === '/iframe.html') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      response.end(IFRAME_HTML)
      return
    }
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    response.end(TOP_HTML)
  })
  return server
}

function verdict(report) {
  const topOk = report?.top?.platform === MARK
  const iframeOk = report?.iframe?.platform === MARK
  const workerOk = report?.worker?.platform === MARK
  const zeroTopGlobals = Array.isArray(report?.top?.customGlobals)
    ? report.top.customGlobals.every((key) => key === '__v23PreloadMeta') === false
      ? report.top.customGlobals.length === 0
      : report.top.isolatedFlag === undefined && !report.top.customGlobals.includes('__v23IsolatedOnly')
    : false
  const isolatedLeaked = report?.top?.isolatedFlag !== undefined || report?.iframe?.isolatedFlag !== undefined
  return { topOk, iframeOk, workerOk, isolatedLeaked, zeroCustomGlobals: zeroTopGlobals && !isolatedLeaked }
}

async function collect(webContents) {
  const full = await waitFor(async () => {
    const snapshot = await readSnapshot(webContents)
    if (snapshot?.top && snapshot?.iframe && snapshot?.worker) return snapshot
    return null
  }, 5_000)
  if (full) return full
  return (
    (await readSnapshot(webContents).catch(() => null)) ?? {
      top: null,
      iframe: null,
      worker: null,
      isolatedOnWindow: undefined,
      ownV23: [],
      collect: 'timeout',
    }
  )
}

function readSnapshot(webContents) {
  return webContents.executeJavaScript(`({
    top: window.__v23Top ?? null,
    iframe: window.__v23Iframe ?? null,
    worker: window.__v23Worker ?? null,
    isolatedOnWindow: window.__v23IsolatedOnly,
    ownV23: Object.getOwnPropertyNames(window).filter((key) => key.startsWith('__v23'))
  })`)
}

async function runCase(electronSession, { url, subframes, sandbox = true, id }) {
  const { BrowserWindow } = await import('electron')
  electronSession.registerPreloadScript({
    type: 'frame',
    id,
    filePath: shimPath,
  })
  const win = new BrowserWindow({
    show: false,
    width: 800,
    height: 600,
    webPreferences: {
      session: electronSession,
      contextIsolation: true,
      sandbox,
      nodeIntegration: false,
      nodeIntegrationInSubFrames: subframes,
      backgroundThrottling: false,
    },
  })
  const failed = []
  win.webContents.on('did-fail-load', (_e, code, desc, failedUrl) => {
    failed.push({ code, desc, failedUrl })
  })
  win.webContents.on('render-process-gone', (_e, details) => {
    failed.push({ gone: details })
    console.error('[v23-preload] renderer gone', details)
  })
  win.webContents.on('preload-error', (_e, path, error) => {
    failed.push({ preloadError: String(error), path })
    console.error('[v23-preload] preload-error', path, error)
  })
  console.error(`[v23-preload] load ${url} id=${id} subframes=${subframes} sandbox=${sandbox}`)
  await Promise.race([
    win.loadURL(url),
    sleep(10_000).then(() => {
      throw new Error('loadURL timeout')
    }),
  ])
  const snapshot = await collect(win.webContents)
  console.error(
    `[v23-preload] collected id=${id} top=${Boolean(snapshot?.top)} iframe=${Boolean(snapshot?.iframe)} worker=${Boolean(snapshot?.worker)}`,
  )
  const registered = electronSession.getPreloadScripts().map((item) => ({
    id: item.id,
    type: item.type,
    filePath: item.filePath,
  }))
  win.destroy()
  await sleep(200)
  return {
    subframes,
    sandbox,
    registered,
    snapshot,
    verdict: verdict(snapshot),
    failed,
  }
}

async function runPreloadSpike() {
  console.error('[v23-preload] electron main start', process.versions.electron)
  const { app, session } = await import('electron')
  const userData = mkdtempSync(join(tmpdir(), 'ginko-v23-preload-'))
  app.setPath('userData', userData)
  app.disableHardwareAcceleration()
  const failTimer = setTimeout(() => {
    console.error('[v23-preload] 超时')
    app.exit(2)
  }, 45_000)
  console.error('[v23-preload] waiting ready')
  app.on('window-all-closed', () => {})
  await app.whenReady()
  console.error('[v23-preload] ready')
  const http = startFixtureHttp()
  const port = await listen(http)
  console.error(`[v23-preload] fixture http://127.0.0.1:${port}/`)
  const url = `http://127.0.0.1:${port}/`
  const result = {
    api: 'session.registerPreloadScript',
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    typeUnion: ['frame', 'service-worker'],
    shimPath,
    cases: {},
  }
  try {
    result.cases.withSubframesSandbox = await runCase(session.fromPartition('v23-preload-sub'), {
      url,
      subframes: true,
      sandbox: true,
      id: 'v23-frame-sub-sandbox',
    }).catch((error) => ({ error: String(error), verdict: {} }))
    result.cases.withSubframesUnsandboxed = await runCase(session.fromPartition('v23-preload-sub-nosb'), {
      url,
      subframes: true,
      sandbox: false,
      id: 'v23-frame-sub-nosb',
    }).catch((error) => ({ error: String(error), verdict: {} }))
    result.cases.noSubframes = await runCase(session.fromPartition('v23-preload-nosub'), {
      url,
      subframes: false,
      sandbox: true,
      id: 'v23-frame-top',
    }).catch((error) => ({ error: String(error), verdict: {} }))
    const verdicts = Object.values(result.cases).map((item) => item.verdict ?? {})
    const frameCovered = verdicts.some((item) => item.topOk === true)
    const iframeCovered = verdicts.some((item) => item.iframeOk === true)
    const iframeNeedsSubFlag =
      result.cases.noSubframes?.verdict?.iframeOk !== true &&
      (result.cases.withSubframesSandbox?.verdict?.iframeOk === true ||
        result.cases.withSubframesUnsandboxed?.verdict?.iframeOk === true)
    const workerCovered = verdicts.some((item) => item.workerOk === true)
    const zeroGlobals = verdicts.some((item) => item.zeroCustomGlobals === true)
    result.summary = {
      topFrame: frameCovered ? 'pass' : 'fail',
      nestedIframe: iframeCovered ? (iframeNeedsSubFlag ? 'pass-needs-nodeIntegrationInSubFrames' : 'pass') : 'fail',
      dedicatedWorker: workerCovered ? 'pass' : 'fail',
      zeroWindowCustomGlobals: zeroGlobals ? 'pass' : 'fail',
      isolatedFlagLeaked: verdicts.some((item) => item.isolatedLeaked === true),
      iframeSandboxSubframesError: result.cases.withSubframesSandbox?.error ?? null,
    }
    result.gate = {
      eApi: 'session.registerPreloadScript',
      eOpen:
        frameCovered && iframeCovered && !workerCovered
          ? 'no-worker-gap'
          : frameCovered && iframeCovered && workerCovered && zeroGlobals,
    }
    console.log(JSON.stringify(result, null, 2))
    const ok = frameCovered && (iframeCovered || iframeNeedsSubFlag)
    app.exit(ok ? 0 : 1)
  } catch (error) {
    console.error('[v23-preload]', error)
    app.exit(1)
  } finally {
    clearTimeout(failTimer)
    http.close()
    rmSync(userData, { recursive: true, force: true })
  }
}

/**
 * Electron main 进程入口：启动门、Bedrock 装配、插件挂载、IPC 与退出闭环。
 */
import { app, dialog, globalShortcut, ipcMain, protocol, session, type BrowserWindow } from 'electron'
import { join } from 'node:path'
import { monitorEventLoopDelay } from 'node:perf_hooks'
import {
  IPC_HELLO_CHANNEL,
  IPC_INVOKE_CHANNEL,
  IPC_SHELL_UI_CHANNEL,
  type ErrorPayloadView,
  type HelloPayload,
} from '@ginko/desktop-contracts'
import { readGitRefsStamp, resolveAppVersion } from '../../scripts/resolve-app-version.mjs'
import { ChromeImporter } from '../adapters/electron/chrome-import'
import { KeepaliveHost } from '../adapters/electron/keepalive-host'
import { registerPluginIpcHandlers } from '../adapters/electron/plugin-ipc'
import { createElectronSafeStoragePort } from '../adapters/electron/safe-storage-port'
import type { SelfTestReport } from '../adapters/electron/self-test'
import type { ElectronSessionLike } from '../adapters/partition'
import { DEFAULT_MCP_HTTP_PORT } from '../adapters/mcp/http-transport'
import { generateInstallId, MCP_INSTALL_ID_SETTING_KEY, resolveMcpEndpointPath } from '../mcp/socket-path'
import { buildApplicationMenu, invokeHumanCapability, reclaimFocusedTab, type MenuHost } from './app-menu'
import { bootBedrock, createBedrockContext, type ShellEntry } from './bedrock'
import { attachAppLifecycle, failFast, shutdownAll, type ShutdownTarget } from './bedrock/shutdown'
import { installSystemIntegration, registerGinkoProtocolClient } from './system-integration'
import { DiagnosticLogger, logRecord } from './diagnostics'
import { PasswordVault } from './password-vault'
import { mountHostPlugins } from './plugins/mount'
import { loadOrCreateSensitiveParamHmacKey } from './sensitive-param-key'

declare const __GINKO_SELF_TEST_BUILD__: boolean | undefined
const SELF_TEST_COMPILED_IN = typeof __GINKO_SELF_TEST_BUILD__ !== 'undefined' ? __GINKO_SELF_TEST_BUILD__ : true

const processStartedAt = Date.now()
const benchEnabled = !app.isPackaged && process.env.GINKO_BENCH === '1'
const benchLoopMonitor = benchEnabled ? monitorEventLoopDelay({ resolution: 10 }) : null
benchLoopMonitor?.enable()
// I12 / S5：主进程启动自检禁止全局调试口与 Node 检查器旗标（打包直启也生效）。
const FORBIDDEN_ARG_PREFIXES = ['--remote-debugging-port', '--remote-debugging-pipe', '--inspect']
for (const arg of process.argv.slice(1)) {
  if (FORBIDDEN_ARG_PREFIXES.some((prefix) => arg === prefix || arg.startsWith(`${prefix}=`))) {
    process.stderr.write(`[ginko] 拒绝启动：检测到高危调试参数 ${arg}\n`)
    app.exit(1)
  }
}
// S5 / I4 全局兜底：所有新建 WebContents 默认拒绝弹窗（各标签/壳层可按需覆写更细策略）。
app.on('web-contents-created', (_event, contents) => {
  contents.setWindowOpenHandler(() => ({ action: 'deny' }))
})
if (typeof protocol?.registerSchemesAsPrivileged === 'function') {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: 'ginko-pkg',
      privileges: { standard: true, secure: true, supportFetchAPI: true },
    },
  ])
}
const isDev = !app.isPackaged && process.env.GINKO_DEV === '1'
app.setName(isDev ? 'Ginko Dev' : 'Ginko')
if (process.env.GINKO_USER_DATA_DIR !== undefined && process.env.GINKO_USER_DATA_DIR !== '') {
  app.setPath('userData', process.env.GINKO_USER_DATA_DIR)
} else if (isDev) {
  // 开发态强制落独立目录 `Ginko-Dev`，避免与生产安装版抢单实例锁或混入开发自签包。
  app.setPath('userData', join(app.getPath('appData'), 'Ginko-Dev'))
}
if (!app.requestSingleInstanceLock()) {
  const userDataDir = app.getPath('userData')
  process.stderr.write(
    `[ginko] 拒绝启动：已有实例占用同一 userData（${userDataDir}）\n` +
      `[ginko] 当前窗口来自先启动的那份进程（常见于仍在运行的${isDev ? '开发版' : '安装版'}），不是本次仓库代码。\n` +
      `[ginko] 请先退出已运行的 ${isDev ? 'Ginko Dev' : 'Ginko'}，或设置 GINKO_USER_DATA_DIR 使用隔离目录后再启动。\n`,
  )
  app.exit(1)
}

const selfTest = SELF_TEST_COMPILED_IN && !app.isPackaged && process.env.GINKO_SELF_TEST === '1'
let target: ShutdownTarget | null = null
const pendingLaunchUrls: string[] = []
app.on('open-url', (event, url) => {
  if (target !== null) return
  event.preventDefault()
  if (/^ginko:\/\//i.test(url.trim())) pendingLaunchUrls.push(url)
})
const menuHost: MenuHost = {
  getRuntime: () =>
    target && {
      windowManager: target.windowManager,
      sessionHost: target.sessionHost,
      controlGate: target.core.controlGate,
    },
}

function resolveShellEntry(): ShellEntry {
  const url = !app.isPackaged ? process.env.GINKO_SHELL_URL?.trim() : undefined
  if (url) return { type: 'url', url }
  return { type: 'file', path: join(__dirname, '..', 'shell', 'index.html') }
}

function notFound(message: string): { ok: false; error: ErrorPayloadView } {
  return {
    ok: false,
    error: { code: 'NOT_FOUND', message, retryable: false, nextAction: 'retry' },
  }
}

const MCP_HTTP_PORT_SETTING_KEY = 'mcp.httpPort'

function resolveMcpHttpPortConfig(
  envValue: string | undefined,
  storedValue: unknown,
): { port: number | null; disabledByEnv: boolean; overriddenByEnv: boolean } {
  if (envValue !== undefined && envValue.trim() !== '') {
    const trimmed = envValue.trim().toLowerCase()
    if (trimmed === 'off' || trimmed === 'false' || trimmed === 'disabled') {
      return { port: null, disabledByEnv: true, overriddenByEnv: true }
    }
    const parsed = Number.parseInt(trimmed, 10)
    if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 65_535) {
      return { port: parsed, disabledByEnv: false, overriddenByEnv: true }
    }
    return { port: DEFAULT_MCP_HTTP_PORT, disabledByEnv: false, overriddenByEnv: true }
  }
  if (
    typeof storedValue === 'number' &&
    Number.isInteger(storedValue) &&
    storedValue >= 1024 &&
    storedValue <= 65_535
  ) {
    return { port: storedValue, disabledByEnv: false, overriddenByEnv: false }
  }
  return { port: DEFAULT_MCP_HTTP_PORT, disabledByEnv: false, overriddenByEnv: false }
}

function resolveRuntimeAppVersion(): string {
  // 打包产物没有 .git；版本已在打包时写入 staging package.json。
  if (app.isPackaged) return app.getVersion()
  const appPath = app.getAppPath()
  const bundledVersion = process.env.GINKO_BUNDLED_APP_VERSION
  const bundledStamp = process.env.GINKO_BUNDLED_GIT_STAMP
  if (
    typeof bundledVersion === 'string' &&
    bundledVersion !== '' &&
    typeof bundledStamp === 'string' &&
    bundledStamp !== '' &&
    readGitRefsStamp(appPath) === bundledStamp
  ) {
    return bundledVersion
  }
  return resolveAppVersion({ cwd: appPath, fallback: app.getVersion() })
}

function resolveMcpDistFile(fileName: string): string {
  const appPath = app.getAppPath()
  // 打包态 `dist/mcp/**` 经 asarUnpack 解包在 `app.asar.unpacked`：外部进程无法读取 `.asar` 虚拟归档。
  const root = app.isPackaged ? appPath.replace(/app\.asar$/, 'app.asar.unpacked') : appPath
  return join(root, 'dist', 'mcp', fileName)
}

async function bootstrap(): Promise<void> {
  const userDataDir = app.getPath('userData')
  const version = resolveRuntimeAppVersion()
  if (!app.isPackaged && typeof app.setAboutPanelOptions === 'function') {
    app.setAboutPanelOptions({ applicationVersion: version })
  }
  const logger = new DiagnosticLogger({ dir: join(userDataDir, 'logs') })
  logger.write(
    logRecord({
      level: 'info',
      subsystem: 'app.boot',
      event: 'boot.process-start',
      msg: '进程启动',
      data: { version, platform: process.platform, packaged: app.isPackaged, dev: isDev },
    }),
  )
  if (selfTest) app.setPath('downloads', join(userDataDir, 'downloads'))
  const boot = await bootBedrock({
    userDataDir,
    sessionDataDir: app.getPath('sessionData'),
    logger,
    sessionFactory: { fromPath: (p) => session.fromPath(p) as unknown as ElectronSessionLike },
    isolateDownloads: selfTest,
  })
  const stored = boot.store.getSetting(MCP_INSTALL_ID_SETTING_KEY)
  const installId = typeof stored === 'string' && stored !== '' ? stored : generateInstallId()
  if (typeof stored !== 'string' || stored === '') {
    boot.store.setSetting(MCP_INSTALL_ID_SETTING_KEY, installId, boot.clock.now())
  }
  const mcpHttpConfig = resolveMcpHttpPortConfig(
    process.env.GINKO_MCP_HTTP_PORT,
    boot.store.getSetting(MCP_HTTP_PORT_SETTING_KEY),
  )
  const chromeImporter = new ChromeImporter({ store: boot.store, clock: boot.clock })
  const passwords = new PasswordVault({
    store: boot.store,
    clock: boot.clock,
    safeStorage: createElectronSafeStoragePort(),
  })
  const keepalive = new KeepaliveHost()
  const { ctx, core, sessionHost, windowManager } = createBedrockContext({
    store: boot.store,
    clock: boot.clock,
    partitions: boot.partitions,
    passwords,
    paths: {
      userDataDir,
      sessionDataDir: boot.sessionDataDir,
      shellEntry: resolveShellEntry(),
      preloadPath: join(__dirname, 'preload.cjs'),
      pluginPreloadPath: join(__dirname, 'plugin-preload.cjs'),
      probePreloadPath: join(__dirname, 'probe.cjs'),
      shieldPreloadPath: join(__dirname, 'shield.cjs'),
      mcpSocketPath: resolveMcpEndpointPath(process.platform, userDataDir, installId),
      mcpBridgePath: resolveMcpDistFile('ginko-mcp.cjs'),
      mcpCliPath: resolveMcpDistFile('ginko-cli.cjs'),
      appExecPath: process.execPath,
      appPath: app.getAppPath(),
      mcpHttpPort: mcpHttpConfig.port,
      mcpHttpDisabledByEnv: mcpHttpConfig.disabledByEnv,
      mcpHttpOverriddenByEnv: mcpHttpConfig.overriddenByEnv,
      mcpHttpUrl: '',
      trayIconPath:
        process.platform === 'darwin'
          ? app.isPackaged
            ? join(process.resourcesPath, 'tray-iconTemplate.png')
            : join(__dirname, '..', 'build', 'tray-iconTemplate.png')
          : app.isPackaged
            ? join(process.resourcesPath, 'tray-icon.png')
            : join(__dirname, '..', 'build', 'tray-icon.png'),
    },
    bootFlags: boot.bootFlags,
    logger: boot.logger,
    diagnostics: boot.diagnostics,
    chromeImporter,
    keepalive,
    hmacKey: await loadOrCreateSensitiveParamHmacKey(boot.store, boot.clock),
    appVersion: version,
    isPackaged: app.isPackaged,
    isDev,
    installId,
    permissionPort: boot.permissionPort,
  })
  ipcMain.handle(IPC_INVOKE_CHANNEL, async (event, channel: unknown, payload: unknown) => {
    const binding = windowManager.viewBindingFor(event.sender.id)
    if (binding === null) return notFound('调用来源不是已知窗口的壳层')
    return invokeHumanCapability(menuHost, String(channel), payload, binding.windowId, binding.viewKind)
  })
  ipcMain.handle(IPC_SHELL_UI_CHANNEL, async (event, op: unknown, payload: unknown) => {
    const binding = windowManager.viewBindingFor(event.sender.id)
    if (binding === null) return notFound('调用来源不是已知窗口的壳层')
    return ctx.shellUi.dispatch(String(op), payload, binding.windowId, binding.viewKind)
  })
  ipcMain.on(IPC_HELLO_CHANNEL, (event, payload: HelloPayload | undefined) => {
    windowManager.handleHello(event.sender.id, payload)
  })
  ipcMain.handle('ginko:shield-input', (event, payload: { kind?: unknown; at?: unknown; immediate?: unknown }) => {
    const windowId = windowManager.windowIdForShieldWebContents(event.sender.id)
    if (windowId === null) return { action: 'proceed' as const }
    const kind = payload?.kind === 'keydown' ? 'keydown' : 'pointerdown'
    const at = typeof payload?.at === 'number' && Number.isFinite(payload.at) ? payload.at : Date.now()
    const immediate = payload?.immediate === true
    return sessionHost.handleShieldInput(windowId, kind, at, { immediate })
  })
  registerPluginIpcHandlers(ipcMain, () => ({
    resolveSender: (id) => windowManager.pluginBindingFor(id),
    snapshotFor: (windowId) => windowManager.snapshotFor(windowId),
    isCapabilityBound: (capabilityId) => core.registry.isBound(capabilityId),
    isPackageStarted: (packageId) => windowManager.isPackageStarted(packageId),
    invokePluginUi: (capabilityId, payload, windowId, packageId) =>
      core.invokePluginUi(capabilityId, payload, windowId, packageId),
    windowHandleFor: (windowId) => windowManager.windowHandleFor(windowId) as BrowserWindow | null,
  }))
  buildApplicationMenu(menuHost)
  const hostPlugins = await mountHostPlugins(ctx, { enableSelfTest: selfTest })
  const next: ShutdownTarget = {
    ctx,
    core,
    windowManager,
    sessionHost,
    keepalive,
    logger: boot.logger,
    hostFiber: hostPlugins.hostFiber,
  }
  target = next
  if (hostPlugins.failedRequired.length > 0) {
    await failFast(next, 'required 插件未激活', { failed: hostPlugins.failedRequired })
    return
  }
  for (const item of hostPlugins.degradedOptional) core.onWarning('外围插件未激活，已隔离降级', item)
  if (hostPlugins.degradedOptional.length === 0 && core.registry.listUnboundIds().length !== 0) {
    await failFast(next, '能力未全部绑定', { unbound: core.registry.listUnboundIds() })
    return
  }
  await windowManager.start()
  registerGinkoProtocolClient({
    skip: selfTest || benchEnabled,
    onWarning: (message, details) => core.onWarning(message, details),
  })
  next.systemIntegration = installSystemIntegration(ctx)
  const initialLaunchArgv = [...process.argv, ...pendingLaunchUrls.splice(0)]
  next.systemIntegration.handleLaunchArgv(initialLaunchArgv)
  if (SELF_TEST_COMPILED_IN && !app.isPackaged && process.env.GINKO_E2E_HUMAN_BRIDGE_FILE?.trim()) {
    const bridgeFile = process.env.GINKO_E2E_HUMAN_BRIDGE_FILE.trim()
    const { startE2eHumanBridge } = await import('../adapters/electron/e2e-human-bridge')
    const bridge = await startE2eHumanBridge({
      descriptorFilePath: bridgeFile,
      invokeHuman: (capabilityId, payload) => {
        const winId = windowManager.focusedWindowId() ?? windowManager.windows.keys().next().value ?? 'main'
        return invokeHumanCapability(menuHost, capabilityId, payload, winId, 'chrome')
      },
      getSnapshot: () => {
        const winId = windowManager.focusedWindowId() ?? windowManager.windows.keys().next().value
        return winId === undefined ? null : windowManager.snapshotFor(winId)
      },
      getMcpHttpUrl: () => core.paths.mcpHttpUrl ?? '',
    })
    ctx.effect(
      () => () => {
        void bridge.close()
      },
      'e2e.humanBridge',
    )
  }
  if (benchEnabled) {
    console.error(`[bench] readyMs=${Date.now() - processStartedAt}`)
    // 就绪后重置直方图，专测稳态主线程事件循环 p99 延迟（不含启动期一次性同步编译）
    benchLoopMonitor?.reset()
    const lagTimer = setTimeout(() => {
      if (benchLoopMonitor !== null) {
        const p99Ms = Number((benchLoopMonitor.percentile(99) / 1e6).toFixed(2))
        const maxMs = Number((benchLoopMonitor.max / 1e6).toFixed(2))
        console.error(`[bench] lagP99Ms=${p99Ms} lagMaxMs=${maxMs}`)
      }
    }, 3_500)
    lagTimer.unref?.()
  }
  try {
    const ok = globalShortcut.register('CommandOrControl+Shift+Backspace', () => reclaimFocusedTab(menuHost))
    if (!ok) console.error('[warn] 全局收回快捷键被占用，已降级为窗口内快捷键')
  } catch (error) {
    console.error('[warn] 注册全局收回快捷键失败：', error)
  }
  if (!SELF_TEST_COMPILED_IN || !selfTest) return
  const { runSelfTest, writeSelfTestReport } = await import('../adapters/electron/self-test')
  const harness = ctx.get('testHarness')
  if (harness === undefined) throw new Error('自测插件未提供 testHarness')
  const phase = process.env.GINKO_SELF_TEST_PHASE === '2' ? 2 : 1
  const outputDir = process.env.GINKO_SELF_TEST_OUTDIR ?? join(userDataDir, 'self-test')
  let report: SelfTestReport
  try {
    report = await runSelfTest(phase, {
      harness,
      registry: core.registry,
      controlGate: core.controlGate,
      store: boot.store,
      sessions: sessionHost.sessions,
      chromeImporter,
      auditLog: core.auditLog,
      control: {
        socketPath: core.paths.mcpSocketPath,
        pairing: core.pairing,
        grants: core.grants,
        confirmations: core.confirmations,
      },
      clock: boot.clock,
      outputDir,
      ...(process.env.GINKO_SELF_TEST_PHASE1 ? { phase1ReportPath: process.env.GINKO_SELF_TEST_PHASE1 } : {}),
    })
  } catch (error) {
    console.error('[fatal]', error)
    report = {
      phase,
      pass: false,
      cases: [
        {
          name: 'self-test.uncaught',
          ok: false,
          detail: error instanceof Error ? error.message : String(error),
        },
      ],
    }
  }
  writeSelfTestReport(process.env.GINKO_SELF_TEST_REPORT ?? join(outputDir, `report-phase${phase}.json`), report)
  try {
    await shutdownAll(next)
  } catch (error) {
    console.error('[self-test] shutdown failed:', error)
  }
  const passed = report.cases.filter((item) => item.ok).length
  console.error(`[self-test] phase ${phase}: ${report.pass ? 'PASS' : 'FAIL'} (${passed}/${report.cases.length})`)
  for (const item of report.cases) {
    if (!item.ok) console.error(`[self-test] FAIL ${item.name}: ${item.detail ?? ''}`)
  }
  setTimeout(() => app.exit(report.pass ? 0 : 1), 400)
}

attachAppLifecycle(() => target, menuHost)
app
  .whenReady()
  .then(bootstrap)
  .catch((error) => {
    console.error('[fatal]', error)
    if (!selfTest) dialog.showErrorBox('Ginko 启动失败', error instanceof Error ? error.message : String(error))
    app.exit(1)
  })

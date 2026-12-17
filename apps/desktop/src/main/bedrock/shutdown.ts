/** 退出闭环：同步收尾、宿主 fiber 卸载与应用生命周期接线（`docs/design/architecture.md` §1）。 */
import { app, globalShortcut } from 'electron'
import type { Context, Fiber } from '@ginko/cordis'
import type { KeepaliveHost } from '../../adapters/electron/keepalive-host'
import { disposeImageCodecWorker } from '../../adapters/image-codec'
import { handleOpenUrl, type MenuHost } from '../app-menu'
import { logRecord, toErrorSummary, type DiagnosticLogger } from '../diagnostics'
import type { CoreService } from './types'
import type { SessionHostService, WindowManagerService } from './types-host'

export type SystemIntegrationHandle = {
  handleSecondInstance(argv: readonly string[]): void
  handleLaunchArgv(argv: readonly string[]): void
  dispose(): void
}

export type ShutdownTarget = {
  ctx: Context
  core: CoreService
  windowManager: WindowManagerService
  sessionHost: SessionHostService
  keepalive: KeepaliveHost
  logger: DiagnosticLogger
  hostFiber: Fiber
  systemIntegration?: SystemIntegrationHandle
}

export function runSyncShutdown(target: ShutdownTarget): void {
  target.core.quitting = true
  target.systemIntegration?.dispose()
  target.systemIntegration = undefined
  globalShortcut.unregisterAll()
  target.windowManager.resolution?.expireAll('app_exit')
  target.sessionHost.sessionRuntime.persistAll()
  target.windowManager.persistAllWindowStates()
  try {
    target.core.store.setSetting('lastRunClean', true, target.core.clock.now())
  } catch {
    /* 关闭阶段设置写失败不阻塞退出 */
  }
  target.keepalive.destroy()
  target.sessionHost.sessionRuntime.shutdown()
  target.sessionHost.tabGuard.dispose()
  target.windowManager.surfaces.dispose()
  target.windowManager.notices.dispose()
  for (const map of [
    target.windowManager.snapshotTimers,
    target.windowManager.windowPersistTimers,
    target.windowManager.revealDeadlineTimers,
    target.windowManager.uiScaleTimers,
  ]) {
    if (map === undefined) continue
    for (const timer of map.values()) clearTimeout(timer)
    map.clear()
  }
  target.ctx.emit('ginko:app/before-quit')
}

/**
 * 宿主 fiber 停机等待上限：必须覆盖伴生子进程与异步服务优雅停机的最坏整条链——
 * 等在途请求到边界（5s）＋ 等子进程优雅退出（5s）＋ kill 后再等 1s = 11s，
 * 不是只比单个宽限大。8s 会在链中段截断，留下占锁的孤儿进程（H9）。
 */
export const HOST_DISPOSE_TIMEOUT_MS = 12_000

export async function disposeHostFiber(
  fiber: Fiber,
  timeoutMs = HOST_DISPOSE_TIMEOUT_MS,
  logger?: DiagnosticLogger,
): Promise<{ timedOut: boolean }> {
  if (fiber.uid === null) return { timedOut: false }
  let timer: NodeJS.Timeout | null = null
  let timedOut = false
  try {
    await Promise.race([
      fiber.dispose(),
      new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          timedOut = true
          resolve()
        }, timeoutMs)
        timer.unref?.()
      }),
    ])
  } finally {
    if (timer !== null) clearTimeout(timer)
  }
  if (timedOut) {
    logger?.write(
      logRecord({
        level: 'error',
        subsystem: 'app.boot',
        event: 'shutdown.fiber-timeout',
        msg: '宿主 fiber 停机超时，强制放行退出',
        data: { timeoutMs, status: 'failed' },
      }),
    )
  }
  return { timedOut }
}

function closeStoreSafe(target: ShutdownTarget | null): void {
  const closable = target?.core.store as { close?: () => void } | undefined
  if (typeof closable?.close !== 'function') return
  try {
    closable.close()
  } catch {
    /* 退出阶段关闭存储句柄失败不阻塞进程退出 */
  }
}

export async function shutdownAll(target: ShutdownTarget): Promise<void> {
  runSyncShutdown(target)
  await disposeHostFiber(target.hostFiber, HOST_DISPOSE_TIMEOUT_MS, target.logger)
  await disposeImageCodecWorker()
  target.core.auditLog.close()
  closeStoreSafe(target)
  target.logger.flushSync()
}

export async function failFast(next: ShutdownTarget, msg: string, data: Record<string, unknown>): Promise<void> {
  next.logger.write(logRecord({ level: 'fatal', subsystem: 'app.boot', event: 'boot.plugin-audit', msg, data }))
  await next.hostFiber.dispose()
  next.logger.flushSync()
  app.exit(1)
}

function writeProcessFatal(logger: DiagnosticLogger | undefined, event: string, err: unknown): void {
  try {
    logger?.write(logRecord({ level: 'fatal', subsystem: 'app.boot', event, msg: event, err: toErrorSummary(err) }))
    logger?.flushSync()
  } catch {
    /* 日志失败不得再次触发异常处理 */
  }
}

export function attachAppLifecycle(getTarget: () => ShutdownTarget | null, menuHost: MenuHost): void {
  let quitting = false
  let fiberDisposing = false
  let fiberShutdownSettled = false
  app.on('second-instance', (_event, argv) => {
    const deepLinkArg = argv.find((arg) => arg.startsWith('ginko://'))
    if (deepLinkArg !== undefined) {
      handleOpenUrl(menuHost, deepLinkArg)
      return
    }
    const target = getTarget()
    if (target?.systemIntegration !== undefined) {
      target.systemIntegration.handleSecondInstance(argv)
      return
    }
    target?.windowManager.showMostRecentWindow()
  })
  app.on('open-url', (event, url) => {
    event.preventDefault()
    handleOpenUrl(menuHost, url)
  })
  app.on('activate', () => {
    const wm = getTarget()?.windowManager
    if (wm === undefined) return
    if (wm.windows.size > 0) {
      wm.showMostRecentWindow()
      return
    }
    void wm.createWindow()
  })
  app.on('before-quit', (event) => {
    const target = getTarget()
    if (target === null) return
    if (!quitting) {
      quitting = true
      runSyncShutdown(target)
    }
    if (fiberShutdownSettled || target.hostFiber.uid === null) return
    event.preventDefault()
    // BR-SHUT1：重入 before-quit 期间若 fiber 正在卸载，阻止重复启动 disposeHostFiber。
    if (fiberDisposing) return
    fiberDisposing = true
    void disposeHostFiber(target.hostFiber, HOST_DISPOSE_TIMEOUT_MS, target.logger)
      .catch((error: unknown) => {
        writeProcessFatal(target.logger, 'shutdown.fiber-error', error)
      })
      .finally(() => {
        fiberDisposing = false
        fiberShutdownSettled = true
        target.logger.flushSync()
        app.quit()
      })
  })
  app.on('will-quit', () => {
    void disposeImageCodecWorker()
    const current = getTarget()
    current?.core.auditLog.close()
    current?.logger.flushSync()
  })
  app.on('quit', () => {
    const current = getTarget()
    closeStoreSafe(current)
    current?.logger.closeSync()
  })
  app.on('window-all-closed', () => {
    const target = getTarget()
    if (target !== null) target.windowManager.maybeQuitWhenIdle()
    else if (process.platform !== 'darwin') app.quit()
  })
  process.on('uncaughtException', (error) => {
    writeProcessFatal(getTarget()?.logger, 'process.uncaught-exception', error)
    console.error('[error] uncaughtException:', error)
  })
  process.on('unhandledRejection', (reason) => {
    writeProcessFatal(getTarget()?.logger, 'process.unhandled-rejection', reason)
    console.error('[error] unhandledRejection:', reason)
  })
  app.on('child-process-gone', (_event, details) => {
    try {
      getTarget()?.logger.write(
        logRecord({
          level: 'error',
          subsystem: 'window.runtime',
          event: 'process.child-gone',
          msg: '子进程退出',
          data: { type: details.type, reason: details.reason, exitCode: details.exitCode },
        }),
      )
    } catch {
      /* 忽略 */
    }
  })
}

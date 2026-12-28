/**
 * 重启后重放已启动平台包（M2 D6b；`0064` 零内置底座后直接从 `<userData>/packages/` 重放）。
 *
 * - **同路径**：走 `startPackageFromDisk`（与 `pkg_start` 完全相同的显式活跃版本加载 / I24 校验 / 组件图挂载）；
 * - **异步非阻塞**：由装配点 `void` 触发，绝不 reject 宿主装配；单包失败记 `app.warning` 后继续；
 * - **不刷时间线**：重放不写 `started` 设置、不写 audit `package_started`。
 */
import type { Context } from '../../bedrock/api'
import { GinkoError } from '@ginko/browser-core'
import { normalizeStartedPackageIds } from '@ginko/desktop-contracts'
import type { PackageRuntime } from './runtime'
import { startPackageFromDisk } from './start'

/** 重放全部已启动包；**永不 reject**（供装配点 `void` 调用）。 */
export async function replayStartedPackages(
  ctx: Context,
  runtime: PackageRuntime,
  startedIds: readonly string[],
  onSettled?: () => void,
): Promise<void> {
  const orderedIds = normalizeStartedPackageIds(startedIds)
  if (orderedIds.length === 0) {
    onSettled?.()
    return
  }

  for (const packageId of orderedIds) {
    try {
      await startPackageFromDisk(ctx, runtime, packageId)
    } catch (error) {
      recordWarning(ctx, '平台包重放失败，已隔离', describeReplayError(packageId, error))
    }
  }
  onSettled?.()
}

function recordWarning(ctx: Context, message: string, details: Record<string, unknown>): void {
  try {
    ctx.core.onWarning(message, details)
  } catch {
    // 日志自身失败不影响重放循环。
  }
}

function describeReplayError(packageId: string, error: unknown): Record<string, unknown> {
  if (error instanceof GinkoError) {
    const packageCode = error.details?.['packageCode']
    return {
      packageId,
      error: error.message,
      code: error.code,
      ...(typeof packageCode === 'string' ? { packageCode } : {}),
    }
  }
  return { packageId, error: error instanceof Error ? error.message : String(error) }
}

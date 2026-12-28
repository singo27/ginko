/**
 * 受控标签租约辅助：非 human 调用方获取单调用租约、运行心跳续租并在 finally 清理释放。
 */
import type { Context } from '../../bedrock/api'
import { LEASE_HEARTBEAT_MS, type TabLease } from '@ginko/browser-core'

/**
 * 在标签租约保护下执行受控操作：
 * - `clientId === 'human'` 不取租约，直接执行 `fn(null)`；
 * - 非 human 调用方先校验固定加锁序（`tab-lease → session-lock`），取租约后按
 *   `LEASE_HEARTBEAT_MS` 启动 `unref()` 心跳续租（续租失败 / 过期自动停表）；
 * - 结束后在 `finally` 清除定时器并容错释放租约（避免覆盖主异常）。
 */
export async function withTabLease<T>(
  ctx: Context,
  tabId: string,
  clientId: string,
  fn: (lease: TabLease | null) => Promise<T> | T,
): Promise<T> {
  if (clientId === 'human') return await fn(null)
  const host = ctx.sessionHost
  host.sessionLocks?.assertLockOrderAcquirable?.('tab-lease')
  const lease = host.leases.acquire(tabId, clientId)
  let heartbeat: ReturnType<typeof setInterval> | null = null
  const stopHeartbeat = (): void => {
    if (heartbeat !== null) {
      clearInterval(heartbeat)
      heartbeat = null
    }
  }
  if (typeof host.leases.renew === 'function') {
    const intervalMs =
      typeof host.leases.heartbeatIntervalMs === 'number' && host.leases.heartbeatIntervalMs > 0
        ? host.leases.heartbeatIntervalMs
        : LEASE_HEARTBEAT_MS
    heartbeat = setInterval(() => {
      try {
        host.leases.renew(tabId, clientId, lease.callId, lease.generation)
      } catch {
        stopHeartbeat()
      }
    }, intervalMs)
    heartbeat.unref?.()
  }
  try {
    return await fn(lease)
  } finally {
    stopHeartbeat()
    try {
      host.leases.release(tabId, clientId, lease.callId, lease.generation)
    } catch {
      // release 容错：租约已被收回 / 过期时不覆盖主异常
    }
  }
}

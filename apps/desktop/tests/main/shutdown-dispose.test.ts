/**
 * 宿主 fiber 停机等待（H9）：一旦去掉 2s 竞速，退出流程才会真的等伴生与异步服务「等在途请求结清 →
 * 关端口 → 通知子进程退出」。这里只守「等异步 disposer」与「超时可兜底」两条语义。
 */
import { describe, expect, it } from 'vitest'
import type { Fiber } from '../../src/main/bedrock/api'
import { HOST_DISPOSE_TIMEOUT_MS, disposeHostFiber } from '../../src/main/bedrock/shutdown'

function fakeFiber(dispose: () => Promise<void>): Fiber {
  return { uid: 1, dispose } as unknown as Fiber
}

describe('disposeHostFiber', () => {
  it('等待异步 disposer 完成（不再 2s 截断）', async () => {
    let done = false
    await disposeHostFiber(
      fakeFiber(async () => {
        await new Promise((resolve) => setTimeout(resolve, 30))
        done = true
      }),
      5_000,
    )
    expect(done).toBe(true)
  })

  it('disposer 卡死时按上限兜底返回（不永久挂住退出）', async () => {
    const startedAt = Date.now()
    await disposeHostFiber(
      fakeFiber(() => new Promise<void>(() => undefined)),
      30,
    )
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(25)
  })

  it('默认上限覆盖子进程停机最坏链（等在途 5s + 等退出 5s + kill 后 1s）', () => {
    // 伴生与宿主服务停机：等 in-flight 5s → 通知 child 退出等 5s → kill 后再等 1s。
    expect(HOST_DISPOSE_TIMEOUT_MS).toBeGreaterThanOrEqual(5_000 * 2 + 1_000)
  })
})

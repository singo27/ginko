/**
 * Cordis 8 项元性质单测（`docs/design/host-composition.md`）。
 *
 * 覆盖：effect 逆序回滚、未 inject 读取拦截、Provider 延后唤醒与 uid 替换重载、
 * Ordering（消费者 teardown 期间仍可读 provider）、isolate 同进程隔离、
 * waterfall / serial / bail 语义、循环 inject 保持 PENDING、子容器 dispose 永久停机。
 */
import { describe, expect, it } from 'vitest'
import { Context, Fiber, FiberState } from '../src'

declare module '../src/events' {
  interface Events {
    'test/waterfall'(value: number, next: () => number): number
    'test/serial'(): string | void | Promise<string | void>
    'test/bail'(): string | void
    'test/error'(): void
  }
}

type Clock = { now: () => string }
type Alpha = { n: number; uid?: string }

function asSvc<T>(ctx: Context, name: string): T {
  return (ctx as Context & Record<string, T>)[name] as T
}

function allFibers(ctx: Context): Fiber[] {
  const out: Fiber[] = [ctx.fiber]
  for (const runtime of ctx.registry.values()) {
    for (const fiber of runtime.fibers) out.push(fiber)
  }
  return out
}

async function drain(ctx: Context) {
  for (let i = 0; i < 50; i++) {
    const busy = allFibers(ctx).filter((fiber) => fiber.inertia)
    if (busy.length === 0) return
    await Promise.allSettled(busy.map((fiber) => fiber.await()))
  }
}

describe('① ctx.effect 同步/异步逆序回滚', () => {
  it('generator effect 按注册逆序执行 disposer', async () => {
    const ctx = new Context()
    const log: string[] = []
    const fiber = ctx.plugin((scope) => {
      scope.effect(function* () {
        log.push('sync-a-setup')
        yield () => {
          log.push('sync-a-dispose')
        }
        log.push('sync-b-setup')
        yield () => {
          log.push('sync-b-dispose')
        }
      })
    })
    await fiber
    expect(log).toEqual(['sync-a-setup', 'sync-b-setup'])
    await fiber.dispose()
    expect(log).toEqual(['sync-a-setup', 'sync-b-setup', 'sync-b-dispose', 'sync-a-dispose'])
  })

  it('async effect 与 sync effect 一并按逆序回滚', async () => {
    const ctx = new Context()
    const log: string[] = []
    const fiber = ctx.plugin((scope) => {
      scope.effect(async function* () {
        log.push('sync-setup')
        yield () => {
          log.push('sync-dispose')
        }
        log.push('async-setup')
        yield async () => {
          await Promise.resolve()
          log.push('async-dispose')
        }
      })
    })
    await fiber
    await drain(ctx)
    expect(log).toEqual(['sync-setup', 'async-setup'])
    await fiber.dispose()
    expect(log).toEqual(['sync-setup', 'async-setup', 'async-dispose', 'sync-dispose'])
  })
})

describe('② 未声明 inject 读取属性抛错', () => {
  it('插件未 inject 时读取服务抛 cannot get property without inject', async () => {
    const ctx = new Context()
    await ctx.plugin((scope) => {
      scope.provide('secret', { x: 1 })
    })

    let thrown: unknown
    const fiber = ctx.plugin((scope) => {
      try {
        asSvc<{ x: number }>(scope, 'secret')
      } catch (error) {
        thrown = error
      }
    })
    await fiber
    expect(thrown).toBeInstanceOf(Error)
    expect((thrown as Error).message).toMatch(/cannot get property "secret" without inject/)
  })

  it('根上下文仍可用 ctx.get 读取（不走 inject 强制）', async () => {
    const ctx = new Context()
    await ctx.plugin((scope) => {
      scope.provide('secret', { x: 1 })
    })
    expect(ctx.get('secret')).toEqual({ x: 1 })
  })
})

describe('③ Provider 延后唤醒 PENDING 消费者，uid 变化触发重载', () => {
  it('延后 provide 唤醒 PENDING 消费者；替换 Provider 使消费者重载', async () => {
    const ctx = new Context()
    const activations: number[] = []
    const consumer = ctx.plugin({
      inject: ['alpha'],
      apply(scope) {
        activations.push(asSvc<Alpha>(scope, 'alpha').n)
      },
    })
    expect(consumer.state).toBe(FiberState.PENDING)

    const first = ctx.plugin((scope) => {
      scope.provide('alpha', { n: 1 })
    })
    await first
    await consumer
    expect(consumer.state).toBe(FiberState.ACTIVE)
    expect(activations).toEqual([1])

    await first.dispose()
    await drain(ctx)
    expect(consumer.state).toBe(FiberState.PENDING)

    const second = ctx.plugin((scope) => {
      scope.provide('alpha', { n: 2 })
    })
    await second
    await consumer
    expect(consumer.state).toBe(FiberState.ACTIVE)
    expect(activations).toEqual([1, 2])
  })
})

describe('④ Ordering：消费者 teardown 先于 provider 且期间仍可调用服务', () => {
  it('卸载 Provider 时消费者先完成清理，teardown 内仍能调用服务', async () => {
    const ctx = new Context()
    const log: string[] = []

    const provider = ctx.plugin(function provider(scope) {
      scope.provide('clock', { now: () => 'tick' } satisfies Clock)
      scope.effect(() => () => {
        log.push('provider-effect-dispose')
      })
    })
    const consumer = ctx.plugin({
      inject: ['clock'],
      apply(scope) {
        scope.effect(() => () => {
          log.push('consumer-teardown')
          log.push(`service:${asSvc<Clock>(scope, 'clock').now()}`)
        })
      },
    })
    await consumer
    await drain(ctx)
    expect(consumer.state).toBe(FiberState.ACTIVE)

    await provider.dispose()
    await drain(ctx)

    expect(log).toEqual(['consumer-teardown', 'service:tick', 'provider-effect-dispose'])
    expect(consumer.state).toBe(FiberState.PENDING)
  })
})

describe('⑤ ctx.isolate 同进程服务 realm 隔离', () => {
  it('不同 label 互不可见；同一 label 共享实现', async () => {
    const ctx = new Context()
    const seen: Record<string, string> = {}

    const left = ctx.isolate('counter')
    const right = ctx.isolate('counter')
    await left.plugin((scope) => {
      scope.provide('counter', { id: 'left' })
    })
    await right.plugin((scope) => {
      scope.provide('counter', { id: 'right' })
    })

    const leftFiber = left.plugin({
      inject: ['counter'],
      apply(scope) {
        seen.left = asSvc<{ id: string }>(scope, 'counter').id
      },
    })
    const rightFiber = right.plugin({
      inject: ['counter'],
      apply(scope) {
        seen.right = asSvc<{ id: string }>(scope, 'counter').id
      },
    })
    await leftFiber
    await rightFiber
    expect(seen).toEqual({ left: 'left', right: 'right' })

    const label = Symbol('shared')
    const a = ctx.isolate('shared', label)
    const b = ctx.isolate('shared', label)
    await a.plugin((scope) => {
      scope.provide('shared', { id: 'joined' })
    })
    const joined = b.plugin({
      inject: ['shared'],
      apply(scope) {
        seen.joined = asSvc<{ id: string }>(scope, 'shared').id
      },
    })
    await joined
    expect(seen.joined).toBe('joined')
  })
})

describe('⑥ waterfall 短路与 next() 委托，serial / bail 终止', () => {
  it('waterfall：不调用 next() 即短路；调用 next() 则委托下游', () => {
    const ctx = new Context()
    const visits: string[] = []
    ctx.on('test/waterfall', (value, next) => {
      visits.push('outer')
      if (value < 0) return 0
      return next() + 1
    })
    ctx.on('test/waterfall', (_value, next) => {
      visits.push('inner')
      return next() * 2
    })
    expect(ctx.waterfall('test/waterfall', 3, () => 10)).toBe(21)
    expect(visits).toEqual(['outer', 'inner'])
    visits.length = 0
    expect(ctx.waterfall('test/waterfall', -1, () => 10)).toBe(0)
    expect(visits).toEqual(['outer'])
  })

  it('serial 在首个 bail 值处停止（含 await）', async () => {
    const ctx = new Context()
    const order: string[] = []
    ctx.on('test/serial', async () => {
      order.push('a')
      return 'stop'
    })
    ctx.on('test/serial', async () => {
      order.push('b')
      return 'nope'
    })
    await expect(ctx.serial('test/serial')).resolves.toBe('stop')
    expect(order).toEqual(['a'])
  })

  it('bail 同步在首个 bail 值处停止', () => {
    const ctx = new Context()
    const order: string[] = []
    ctx.on('test/bail', () => {
      order.push('a')
      return 'stop'
    })
    ctx.on('test/bail', () => {
      order.push('b')
      return 'nope'
    })
    expect(ctx.bail('test/bail')).toBe('stop')
    expect(order).toEqual(['a'])
  })
})

describe('⑦ 循环 inject 保持 PENDING 不死锁', () => {
  it('互相 inject 的两个插件保持 PENDING，await 可结束', async () => {
    const ctx = new Context()
    const a = ctx.plugin({
      inject: ['b'],
      apply(scope) {
        scope.provide('a', 1)
      },
    })
    const b = ctx.plugin({
      inject: ['a'],
      apply(scope) {
        scope.provide('b', 1)
      },
    })
    expect(a.state).toBe(FiberState.PENDING)
    expect(b.state).toBe(FiberState.PENDING)

    // PENDING 且无 inertia 时 `await()` 立即返回，不得因循环依赖死锁。
    const awaited = await Promise.race([
      Promise.all([a.await(), b.await()]).then(() => 'returned' as const),
      new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 50)),
    ])
    expect(awaited).toBe('returned')
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(a.state).toBe(FiberState.PENDING)
    expect(b.state).toBe(FiberState.PENDING)
    expect(a.inertia).toBeUndefined()
    expect(b.inertia).toBeUndefined()
  })
})

describe('⑧ 事件与 disposer 的错误传播', () => {
  it('emit 同步抛出监听器错误，且后续监听器不再执行', () => {
    const ctx = new Context()
    const visits: string[] = []
    ctx.on('test/error', () => {
      visits.push('a')
      throw new Error('boom-a')
    })
    ctx.on('test/error', () => {
      visits.push('b')
    })
    expect(() => ctx.emit('test/error')).toThrow('boom-a')
    expect(visits).toEqual(['a'])
  })

  it('parallel 聚合并行监听器的全部错误为 AggregateError', async () => {
    const ctx = new Context()
    ctx.on('test/error', () => {
      throw new Error('a')
    })
    ctx.on('test/error', () => {
      throw new Error('b')
    })
    await expect(ctx.parallel('test/error')).rejects.toBeInstanceOf(AggregateError)
  })

  it('serial 在首个监听器错误处停止并拒绝', async () => {
    const ctx = new Context()
    const order: string[] = []
    ctx.on('test/error', async () => {
      order.push('a')
      throw new Error('stop')
    })
    ctx.on('test/error', () => {
      order.push('b')
    })
    await expect(ctx.serial('test/error')).rejects.toThrow('stop')
    expect(order).toEqual(['a'])
  })

  it('单个 disposer 抛错不阻断其余 disposer 回滚，dispose 仍 resolve', async () => {
    const ctx = new Context()
    const log: string[] = []
    const fiber = ctx.plugin((scope) => {
      scope.effect(() => () => {
        log.push('first')
      })
      scope.effect(() => () => {
        log.push('boom')
        throw new Error('dispose-fail')
      })
      scope.effect(() => () => {
        log.push('last')
      })
    })
    await fiber
    await expect(fiber.dispose()).resolves.toBeUndefined()
    expect(log).toEqual(['last', 'boom', 'first'])
  })
})

describe('⑨ 子容器 dispose 永久 DISPOSED；根 fiber.dispose 重启', () => {
  it('hostFiber.dispose() 进入 DISPOSED 且根服务仍存活；根 dispose 会 restart', async () => {
    const ctx = new Context()
    const core = ctx.plugin((scope) => {
      scope.provide('core', { alive: true })
    })
    const hostFiber = ctx.plugin(function host(scope) {
      scope.plugin(function child(childScope) {
        childScope.effect(() => () => undefined)
      })
    })
    await core
    await hostFiber
    await drain(ctx)
    expect(hostFiber.state).toBe(FiberState.ACTIVE)
    expect(ctx.get('core')).toEqual({ alive: true })

    await hostFiber.dispose()
    expect(hostFiber.uid).toBeNull()
    expect(hostFiber.state).toBe(FiberState.DISPOSED)
    expect(ctx.fiber.state).toBe(FiberState.ACTIVE)
    expect(ctx.get('core')).toEqual({ alive: true })

    const rootUid = ctx.fiber.uid
    await ctx.fiber.dispose()
    expect(ctx.fiber.uid).toBe(rootUid)
    expect(ctx.fiber.state).toBe(FiberState.ACTIVE)
    expect(ctx.fiber.state).not.toBe(FiberState.DISPOSED)
  })
})

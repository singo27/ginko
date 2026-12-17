/**
 * `@ginko/cordis` 隐含不变量回归测试（CD-01 ~ CD-07）。
 */
import { describe, expect, it } from 'vitest'
import { Context, CordisError, DisposableList, FiberState } from '../src'

declare module '../src/events' {
  interface Events {
    'test/ping'(n: number): void
  }
}

describe('CD-01 · 非全局 internal/update 支持 prepend', () => {
  it('ctx.on("internal/update", fn, { prepend: true }) 正常注册并排在普通监听器前', async () => {
    const ctx = new Context()
    const order: string[] = []

    const fiber = ctx.plugin(function sample(scope) {
      scope.on('internal/update', (_cfg, next) => {
        order.push('first')
        return next()
      })
      const off = scope.on(
        'internal/update',
        (_cfg, next) => {
          order.push('prepended')
          return next()
        },
        { prepend: true },
      )
      expect(typeof off).toBe('function')
    })
    await fiber
    await fiber.update({ changed: true })
    expect(order).toEqual(['prepended', 'first'])
  })
})

describe('CD-02 · registry._internal 异常回滚（不残留僵尸 runtime）', () => {
  it('UNLOADING 期间调用 ctx.plugin(Q) 抛 INACTIVE_EFFECT 时回滚 registry，has(Q) 为 false', async () => {
    const ctx = new Context()
    const Q = () => {}
    let caught: unknown

    const fiberP = ctx.plugin(function P(scope) {
      scope.effect(() => () => {
        try {
          scope.plugin(Q)
        } catch (err) {
          caught = err
        }
      })
    })
    await fiberP
    await fiberP.restart()

    expect(caught).toBeInstanceOf(CordisError)
    expect((caught as CordisError).code).toBe('INACTIVE_EFFECT')
    expect(ctx.registry.has(Q)).toBe(false)
    expect(ctx.registry.get(Q)).toBeUndefined()
  })
})

describe('CD-03 · ctx.on() / ctx.once() disposer 返回布尔值契约', () => {
  it('移除活跃监听器返回 true，重复调用返回 false', () => {
    const ctx = new Context()
    const seen: number[] = []
    const off = ctx.on('test/ping', (n) => {
      seen.push(n)
    })

    ctx.emit('test/ping', 1)
    expect(seen).toEqual([1])
    expect(off()).toBe(true)
    expect(off()).toBe(false)
    ctx.emit('test/ping', 2)
    expect(seen).toEqual([1])

    const offOnce = ctx.once('test/ping', (n) => {
      seen.push(n)
    })
    expect(offOnce()).toBe(true)
    expect(offOnce()).toBe(false)
  })
})

describe('CD-04 · 异步 Fiber effect 严格逆序串行释放', () => {
  it('多个独立 async effect 在 unload 时先等待后注册者完成再释放先注册者', async () => {
    const ctx = new Context()
    const log: string[] = []

    const fiber = ctx.plugin((scope) => {
      scope.effect(() => async () => {
        log.push('close-db')
      })
      scope.effect(() => async () => {
        log.push('flush-start')
        await new Promise((resolve) => setTimeout(resolve, 15))
        log.push('flush-end')
      })
    })
    await fiber
    await fiber.dispose()

    expect(fiber.state).toBe(FiberState.DISPOSED)
    expect(log).toEqual(['flush-start', 'flush-end', 'close-db'])
  })
})

describe('CD-05 · DisposableList 多次插入同一对象可全部按值删除', () => {
  it('push 同一对象 k 次后 delete k 次清空全部条目，unshift 也保持顺序', () => {
    const list = new DisposableList<{ id: string }>()
    const a = { id: 'a' }
    const b = { id: 'b' }

    list.push(a)
    list.push(a)
    list.unshift(b)
    expect([...list]).toEqual([b, a, a])
    expect(list.length).toBe(3)

    expect(list.delete(a)).toBe(true)
    expect(list.length).toBe(2)
    expect(list.delete(a)).toBe(true)
    expect(list.length).toBe(1)
    expect(list.delete(a)).toBe(false)
    expect([...list]).toEqual([b])
  })
})

describe('CD-06 · provide 释放后清理 props 且拒绝特殊属性名', () => {
  it('dispose provide 后可重新声明同名 accessor', async () => {
    const ctx = new Context()
    const off = ctx.provide('ephemeral', { v: 1 })
    expect(ctx.get('ephemeral')).toEqual({ v: 1 })
    await off()

    expect(() =>
      ctx.accessor('ephemeral', {
        get: () => ({ v: 2 }),
      }),
    ).not.toThrow()
    expect((ctx as Context & Record<string, unknown>)['ephemeral']).toEqual({ v: 2 })
  })

  it('拒绝提供 _ 开头、数字串或保留字服务名', () => {
    const ctx = new Context()
    expect(() => ctx.provide('_svc', 42)).toThrow()
    expect(() => ctx.provide('0', 42)).toThrow()
    expect(() => ctx.provide('then', 42)).toThrow()
    expect(() => ctx.provide('prototype', 42)).toThrow()
  })
})

describe('CD-07 · Logger 对循环 Error.cause 免疫', () => {
  it('循环 cause 不会触发栈溢出且至少输出一条日志', () => {
    const ctx = new Context()
    const captured: unknown[] = []
    ctx.logger.exporter({
      export(message) {
        captured.push(message.args)
      },
    })

    const e1 = new Error('err-1')
    const e2 = new Error('err-2', { cause: e1 })
    ;(e1 as Error & { cause?: unknown }).cause = e2

    expect(() => ctx.logger.error(e1)).not.toThrow()
    expect(captured.length).toBeGreaterThanOrEqual(1)

    // 自引用 AggregateError 也能安全输出至少一条消息
    captured.length = 0
    const agg = new AggregateError([], 'self-agg')
    agg.errors.push(agg)
    expect(() => ctx.logger.error(agg)).not.toThrow()
    expect(captured.length).toBeGreaterThanOrEqual(1)
  })
})

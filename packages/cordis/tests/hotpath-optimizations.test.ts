import { describe, expect, it } from 'vitest'
import { Context, DisposableList, LoggerLevel, Service, type Exporter, type Message } from '../src'

declare module '../src/context' {
  interface Context {
    testSeam: TestSeamService
  }
}

declare module '../src/events' {
  interface Events {
    'perf/chain'(n: number, next: () => number): number
    'perf/async-chain'(n: number, next: () => Promise<number>): Promise<number>
    'perf/scoped'(val: number): number | void
    'perf/isolated'(): Promise<void> | void
  }
}

class TestSeamService extends Service {
  readonly active = new Set<string>()
  constructor(ctx: Context) {
    super(ctx, 'testSeam')
  }
  bindItem(id: string): () => void {
    this.active.add(id)
    return this.ctx.effect(() => {
      return () => {
        this.active.delete(id)
      }
    }, `testSeam.bindItem(${id})`)
  }
}

describe('cordis hot-path optimizations & invariants', () => {
  it('waterfall preserves exact nesting order for <=30 and >30 hooks, veto, and double-next guard', async () => {
    const ctx = new Context()
    const order: number[] = []
    for (let i = 0; i < 6; i += 1) {
      const idx = i
      ctx.on('perf/chain', (_n, next) => {
        order.push(idx)
        return next() + 1
      })
    }
    expect(ctx.waterfall('perf/chain', 10, () => 10)).toBe(16)
    expect(order).toEqual([0, 1, 2, 3, 4, 5])

    // Double synchronous next() must throw
    const ctxDup = new Context()
    ctxDup.on('perf/chain', (_n, next) => {
      next()
      return next()
    })
    expect(() => ctxDup.waterfall('perf/chain', 1, () => 1)).toThrow('next() called multiple times')

    // Async waterfall chain + double async next() guard
    const ctxAsync = new Context()
    ctxAsync.on('perf/async-chain', async (n, next) => {
      await Promise.resolve()
      const inner = await next()
      return inner + n
    })
    ctxAsync.on('perf/async-chain', async (_n, next) => {
      await Promise.resolve()
      return (await next()) * 2
    })
    await expect(ctxAsync.waterfall('perf/async-chain', 5, async () => 3)).resolves.toBe(11)

    const ctxAsyncDup = new Context()
    ctxAsyncDup.on('perf/async-chain', async (_n, next) => {
      await Promise.resolve()
      await next()
      return await next()
    })
    await expect(ctxAsyncDup.waterfall('perf/async-chain', 1, async () => 1)).rejects.toThrow(
      'next() called multiple times',
    )

    // >30 hooks fallback branch
    const ctxMany = new Context()
    for (let i = 0; i < 35; i += 1) {
      ctxMany.on('perf/chain', (_n, next) => next() + 1)
    }
    expect(ctxMany.waterfall('perf/chain', 0, () => 0)).toBe(35)
  })

  it('DisposableList handles unique and duplicate object insertions/deletions accurately', () => {
    const list = new DisposableList<{ tag: string }>()
    const a = { tag: 'a' }
    const b = { tag: 'b' }

    list.push(a)
    list.push(a)
    list.unshift(b)
    expect(list.length).toBe(3)
    expect([...list]).toEqual([b, a, a])

    expect(list.delete(a)).toBe(true)
    expect(list.length).toBe(2)
    expect(list.delete(a)).toBe(true)
    expect(list.length).toBe(1)
    expect(list.delete(a)).toBe(false)
    expect(list.delete(b)).toBe(true)
    expect(list.length).toBe(0)

    // Raw node push / unlink idempotency
    const node = list._pushRaw(a)
    expect(list.length).toBe(1)
    expect(list._unlinkRaw(node)).toBe(true)
    expect(list._unlinkRaw(node)).toBe(false)
    expect(list.length).toBe(0)
  })

  it('EventsService LIFO & non-LIFO off() idempotency and LoggerService exporter cache invalidation', () => {
    const ctx = new Context()
    let hits = 0
    const off1 = ctx.on('perf/scoped', () => {
      hits += 1
    })
    const off2 = ctx.on('perf/scoped', () => {
      hits += 10
    })
    const off3 = ctx.on('perf/scoped', () => {
      hits += 100
    })

    // Remove middle first (non-LIFO), then last (LIFO), then first
    expect(off2()).toBe(true)
    expect(off2()).toBe(false)
    ctx.emit('perf/scoped', 1)
    expect(hits).toBe(101)

    expect(off3()).toBe(true)
    expect(off1()).toBe(true)
    expect(off1()).toBe(false)
    ctx.emit('perf/scoped', 1)
    expect(hits).toBe(101)

    // Logger exporter cache updates dynamically & ring buffer wraps cleanly
    ctx.logger.bufferSize = 4
    const captured: Message[] = []
    const customExporter: Exporter = {
      levels: { default: LoggerLevel.DEBUG },
      export(msg) {
        captured.push(msg)
      },
    }
    const disposeExporter = ctx.logger.exporter(customExporter)
    const log = ctx.logger('hot')
    for (let i = 0; i < 6; i += 1) {
      log.info('item', i)
    }
    expect(captured).toHaveLength(6)
    expect(ctx.logger.buffer.map((m) => m.args[1])).toEqual([2, 3, 4, 5])

    disposeExporter()
    log.info('after-dispose', 99)
    expect(captured).toHaveLength(6)
    expect(ctx.logger.buffer.map((m) => m.args[1])).toEqual([3, 4, 5, 99])
  })

  it('Service use-site this.ctx.effect rolls back on caller fiber dispose and ctx.on honors patched ctx.events.on', async () => {
    const root = new Context()
    const seam = new TestSeamService(root)

    // Pre-warm ctx.on before monkey-patching ctx.events.on to ensure cache invalidates on patch
    const warmOff = root.on('perf/scoped', () => {})
    warmOff()

    const isolatedErrors: string[] = []
    const rawOn = root.events.on
    root.events.on = function patchedOn(this: typeof root.events, name: any, listener: any, options: any) {
      if (name === 'perf/isolated') {
        const wrapped = (...args: any[]) => {
          try {
            const out = listener(...args)
            if (out && typeof out.then === 'function') {
              return Promise.resolve(out).catch((err: unknown) => {
                isolatedErrors.push(err instanceof Error ? err.message : String(err))
              })
            }
            return out
          } catch (err) {
            isolatedErrors.push(err instanceof Error ? err.message : String(err))
          }
        }
        return rawOn.call(this, name, wrapped, options)
      }
      return rawOn.call(this, name, listener, options)
    } as typeof root.events.on

    const childPlugin = Object.assign(
      (childCtx: Context) => {
        childCtx.testSeam.bindItem('cap-1')
        childCtx.on('perf/isolated', () => {
          throw new Error('sync boom')
        })
        childCtx.once('perf/isolated', async () => {
          throw new Error('async once boom')
        })
      },
      { inject: ['testSeam'] },
    )
    const childFiber = root.plugin(childPlugin)
    await childFiber.inertia
    expect(seam.active.has('cap-1')).toBe(true)

    expect(() => root.emit('perf/isolated')).not.toThrow()
    await expect(root.serial('perf/isolated')).resolves.toBeUndefined()
    expect(isolatedErrors).toContain('sync boom')
    expect(isolatedErrors).toContain('async once boom')

    await childFiber.dispose()
    expect(seam.active.has('cap-1')).toBe(false)
  })
})

/**
 * Copyright (c) 2021-present Shigma
 *
 * MIT License. Vendored from cordisjs/cordis 4.x; see ../UPSTREAM.md.
 */

import { defineProperty, type Awaitable, type Promisify } from './shim'
import { Context } from './context'
import { CordisError, Fiber, FiberState, resolveConfig, type EffectMeta } from './fiber'
import { DisposableList, getTraceable, isTraceableCandidate, symbols } from './utils'

const OPTS_DEFAULT: EventOptions = Object.freeze({})
const OPTS_PREPEND_TRUE: EventOptions = Object.freeze({ prepend: true })
const OPTS_PREPEND_FALSE: EventOptions = Object.freeze({ prepend: false })
const ON_LABEL_CACHE: Record<string, string> = Object.create(null)

function bindEventListener(ctx: Context, target: (...args: any[]) => any): (...args: any[]) => any {
  return function (this: unknown, ...args: any[]) {
    const tracedThis = this === null || this === undefined ? this : getTraceable(ctx, this)
    const len = args.length
    if (len === 0) return target.call(tracedThis)
    if (len === 1) return target.call(tracedThis, getTraceable(ctx, args[0]))
    if (len === 2) return target.call(tracedThis, getTraceable(ctx, args[0]), getTraceable(ctx, args[1]))
    if (len === 3) {
      return target.call(tracedThis, getTraceable(ctx, args[0]), getTraceable(ctx, args[1]), getTraceable(ctx, args[2]))
    }
    for (let i = 0; i < len; i++) args[i] = getTraceable(ctx, args[i])
    return Reflect.apply(target, tracedThis, args)
  }
}

/**
 * Return whether an event result should stop a bail-style dispatch.
 *
 * @param value — a listener's return value.
 * @returns `true` unless `value` is `null`, `false`, or `undefined`.
 */
export function isBailed(value: any) {
  return value !== null && value !== false && value !== undefined
}

/** Extract the parameter tuple from a function type. */
export type Parameters<F> = F extends (...args: infer P) => any ? P : never
/** Extract the return type from a function type. */
export type ReturnType<F> = F extends (...args: any) => infer R ? R : never
/** Extract the explicit `this` type from a function type. */
export type ThisType<F> = F extends (this: infer T, ...args: any) => any ? T : never

/**
 * Event dispatch strategy used by the event service.
 *
 * `emit` runs synchronous listeners without awaiting them, `parallel` awaits
 * all listeners together, `serial` awaits them in order until one bails,
 * `bail` stops on the first synchronous bail value, and `waterfall` composes
 * listeners around a final `next` callback.
 */
export type DispatchMode = 'emit' | 'parallel' | 'serial' | 'bail' | 'waterfall'

declare module './context' {
  export interface Context {
    /* eslint-disable max-len */
    /**
     * Dispatch an event, running all listeners concurrently.
     *
     * @param name — the event name.
     * @param args — arguments passed to every listener.
     * @returns a promise resolving once every listener has settled.
     */
    parallel<K extends keyof Events>(name: K, ...args: Parameters<Events[K]>): Promise<void>
    /** Same as above, with an explicit `this` for listeners (also used for filtering). */
    parallel<K extends keyof Events>(
      thisArg: NoInfer<ThisType<Events[K]>>,
      name: K,
      ...args: Parameters<Events[K]>
    ): Promise<void>
    /**
     * Dispatch an event synchronously, ignoring listener return values.
     *
     * @param name — the event name.
     * @param args — arguments passed to every listener.
     */
    emit<K extends keyof Events>(name: K, ...args: Parameters<Events[K]>): void
    /** Same as above, with an explicit `this` for listeners (also used for filtering). */
    emit<K extends keyof Events>(thisArg: NoInfer<ThisType<Events[K]>>, name: K, ...args: Parameters<Events[K]>): void
    /**
     * Dispatch an event, awaiting listeners in order until one bails.
     *
     * @param name — the event name.
     * @param args — arguments passed to each listener.
     * @returns the first bail value (non-null, non-false, non-undefined), if any.
     */
    serial<K extends keyof Events>(name: K, ...args: Parameters<Events[K]>): Promisify<ReturnType<Events[K]>>
    /** Same as above, with an explicit `this` for listeners (also used for filtering). */
    serial<K extends keyof Events>(
      thisArg: NoInfer<ThisType<Events[K]>>,
      name: K,
      ...args: Parameters<Events[K]>
    ): Promisify<ReturnType<Events[K]>>
    /**
     * Dispatch an event, calling listeners in order until one bails.
     *
     * @param name — the event name.
     * @param args — arguments passed to each listener.
     * @returns the first bail value (non-null, non-false, non-undefined), if any.
     */
    bail<K extends keyof Events>(name: K, ...args: Parameters<Events[K]>): ReturnType<Events[K]>
    /** Same as above, with an explicit `this` for listeners (also used for filtering). */
    bail<K extends keyof Events>(
      thisArg: NoInfer<ThisType<Events[K]>>,
      name: K,
      ...args: Parameters<Events[K]>
    ): ReturnType<Events[K]>
    /**
     * Dispatch an event whose last argument is a `next` continuation.
     *
     * Each listener wraps the rest of the chain: calling `next()` invokes the
     * next listener (finally the built-in behavior); not calling it vetoes.
     *
     * @param name — the event name.
     * @param args — listener arguments; the final one is the innermost `next`.
     * @returns the outermost listener's return value.
     */
    waterfall<K extends keyof Events>(name: K, ...args: Parameters<Events[K]>): ReturnType<Events[K]>
    /** Same as above, with an explicit `this` for listeners (also used for filtering). */
    waterfall<K extends keyof Events>(
      thisArg: NoInfer<ThisType<Events[K]>>,
      name: K,
      ...args: Parameters<Events[K]>
    ): ReturnType<Events[K]>
    /**
     * Register an event listener owned by the current fiber.
     *
     * @param name — the event name to listen for.
     * @param listener — called with the dispatch arguments.
     * @param options — listener options; a boolean is shorthand for `prepend`.
     * @returns a disposer removing the listener; `true` if it was still registered.
     */
    on<K extends keyof Events>(name: K, listener: Events[K], options?: boolean | EventOptions): () => boolean
    /**
     * Same as `on()`, but the listener disposes itself after its first call.
     *
     * @param name — the event name to listen for.
     * @param listener — called at most once with the dispatch arguments.
     * @param options — listener options; a boolean is shorthand for `prepend`.
     * @returns a disposer removing the listener; `true` if it was still registered.
     */
    once<K extends keyof Events>(name: K, listener: Events[K], options?: boolean | EventOptions): () => boolean
    /* eslint-enable max-len */
  }
}

/** Options accepted by `ctx.on()` and `ctx.once()`. */
export interface EventOptions {
  /** Add the listener before existing listeners for the same event. */
  prepend?: boolean
  /** Receive the event regardless of context filter checks. */
  global?: boolean
}

/** Registered listener record stored by the event service. */
export interface Hook extends EventOptions {
  ctx: Context
  callback: (...args: any[]) => any
  rawCallback?: (...args: any[]) => any
}

/**
 * Event bus installed as `ctx.events` and mixed into every context.
 *
 * The service supports concurrent, synchronous, serial, bail, and waterfall
 * dispatch and automatically disposes listeners with their owning fiber.
 */
export class EventsService {
  _hooks: Record<keyof any, Hook[]> = Object.create(null)
  private _hasCustomInternalListener = false
  private _bootstrapped = false

  constructor(private ctx: Context) {
    defineProperty(this, symbols.tracker, {
      property: 'ctx',
      noShadow: true,
    })

    this.on('internal/listener', function (this: Context, name, listener, options: EventOptions) {
      if (name === 'internal/update' && !options.global) {
        const hooks = (this.fiber._hooks['internal/update'] ??= new DisposableList())
        return this.fiber.effect(
          () => (options.prepend ? hooks.unshift(listener) : hooks.push(listener)),
          'ctx.on("internal/update")',
        )
      }
    })

    this.on(
      'internal/update',
      function (this: Fiber, config, next) {
        const cbs = [...(this._hooks['internal/update'] || [])]
        let idx = 0
        const _next = () => {
          const cb = idx < cbs.length ? cbs[idx++]! : next
          return cb.call(this, config, _next)
        }
        return _next()
      },
      { global: true, prepend: true },
    )

    this.on('internal/config', (fiber, next) => {
      const config = next()
      return fiber.runtime ? resolveConfig(fiber.runtime, config) : config
    })
    this._bootstrapped = true
  }

  private _raw(): EventsService {
    return ((this as unknown as Record<symbol, EventsService | undefined>)[symbols.original] ?? this) as EventsService
  }

  private _notifyDispatch(type: string, name: string | symbol, payload: any[], thisArg: any) {
    if ((typeof name !== 'string' || !name.startsWith('internal/')) && this._hooks['internal/dispatch']?.length) {
      this.emit('internal/dispatch', type, name, payload, thisArg)
    }
  }

  private _resolve(type: string, args: any[]) {
    const raw = this._raw()
    const thisArg = typeof args[0] === 'object' || typeof args[0] === 'function' ? args.shift() : null
    const name: string | symbol = args.shift()
    raw._notifyDispatch(type, name, args, thisArg)
    const hooks = raw._hooks[name]
    if (!hooks || hooks.length === 0) return [thisArg, [] as Hook['callback'][]] as const
    const filter = thisArg?.[Context.filter]
    const callbacks: Hook['callback'][] = []
    for (let i = 0; i < hooks.length; i++) {
      const hook = hooks[i]!
      if (hook.global || !filter || filter.call(thisArg, hook.ctx)) {
        callbacks.push(hook.callback)
      }
    }
    return [thisArg, callbacks] as const
  }

  /**
   * Resolve bound callbacks using the event's context filter.
   * @param type Dispatch mode reported to observers.
   * @param args Dispatch arguments, consumed through the event name.
   * @returns Matching callbacks bound to the dispatch receiver.
   * Retains callback enumeration for per-listener error containment.
   */
  dispatch(type: string, args: any[]) {
    const [thisArg, callbacks] = this._resolve(type, args)
    return callbacks.map((callback) => callback.bind(thisArg))
  }

  /**
   * Run listeners concurrently and wait for all of them.
   *
   * @param args — optional `this`, the event name, then listener arguments.
   * @returns a promise resolving once every listener has settled.
   */
  async parallel(...args: any[]) {
    const [thisArg, callbacks] = this._resolve('parallel', args)
    if (callbacks.length === 0) return
    const results = await Promise.allSettled(callbacks.map(async (callback) => Reflect.apply(callback, thisArg, args)))
    const errors = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected')
    if (errors.length) throw new AggregateError(errors.map((error) => error.reason))
  }

  /**
   * Run listeners synchronously without waiting for returned promises.
   *
   * @param args — optional `this`, the event name, then listener arguments.
   */
  emit(...args: any[]) {
    const raw = this._hooks ? this : this._raw()
    const argLen = args.length
    const a0 = args[0]
    const hasThis = typeof a0 === 'object' || typeof a0 === 'function'
    const thisArg = hasThis ? a0 : null
    const name: string | symbol = hasThis ? args[1] : a0
    const offset = hasThis ? 2 : 1
    if ((typeof name !== 'string' || !name.startsWith('internal/')) && raw._hooks['internal/dispatch']?.length) {
      raw.emit('internal/dispatch', 'emit', name, args.slice(offset), thisArg)
    }
    const hooks = raw._hooks[name]
    if (!hooks || hooks.length === 0) return
    const filter = thisArg?.[Context.filter]
    const payloadLen = argLen - offset
    if (!hasThis) {
      if (payloadLen <= 0) {
        for (let i = 0; i < hooks.length; i++) {
          const hook = hooks[i]!
          ;(hook.rawCallback ?? hook.callback).call(null)
        }
        return
      }
      if (payloadLen === 1) {
        const p0 = args[1]
        if (!isTraceableCandidate(p0)) {
          for (let i = 0; i < hooks.length; i++) {
            const hook = hooks[i]!
            ;(hook.rawCallback ?? hook.callback).call(null, p0)
          }
        } else {
          for (let i = 0; i < hooks.length; i++) hooks[i]!.callback.call(null, p0)
        }
        return
      }
      if (payloadLen === 2) {
        const p0 = args[1]
        const p1 = args[2]
        if (!isTraceableCandidate(p0) && !isTraceableCandidate(p1)) {
          for (let i = 0; i < hooks.length; i++) {
            const hook = hooks[i]!
            ;(hook.rawCallback ?? hook.callback).call(null, p0, p1)
          }
        } else {
          for (let i = 0; i < hooks.length; i++) hooks[i]!.callback.call(null, p0, p1)
        }
        return
      }
      if (payloadLen === 3) {
        const p0 = args[1]
        const p1 = args[2]
        const p2 = args[3]
        if (!isTraceableCandidate(p0) && !isTraceableCandidate(p1) && !isTraceableCandidate(p2)) {
          for (let i = 0; i < hooks.length; i++) {
            const hook = hooks[i]!
            ;(hook.rawCallback ?? hook.callback).call(null, p0, p1, p2)
          }
        } else {
          for (let i = 0; i < hooks.length; i++) hooks[i]!.callback.call(null, p0, p1, p2)
        }
        return
      }
    }
    let sliceCache: any[] | undefined
    for (let i = 0; i < hooks.length; i++) {
      const hook = hooks[i]!
      if (!hook.global && filter && !filter.call(thisArg, hook.ctx)) continue
      const cb = hook.callback
      if (payloadLen <= 0) cb.call(thisArg)
      else if (payloadLen === 1) cb.call(thisArg, args[offset])
      else if (payloadLen === 2) cb.call(thisArg, args[offset], args[offset + 1])
      else if (payloadLen === 3) cb.call(thisArg, args[offset], args[offset + 1], args[offset + 2])
      else {
        sliceCache ??= args.slice(offset)
        Reflect.apply(cb, thisArg, sliceCache)
      }
    }
  }

  /**
   * Run listeners in order, awaiting each, until one returns a bail value.
   *
   * @param args — optional `this`, the event name, then listener arguments.
   * @returns the first bail value (see {@link isBailed}), if any.
   */
  async serial(...args: any[]) {
    const [thisArg, callbacks] = this._resolve('serial', args)
    for (let i = 0; i < callbacks.length; i++) {
      const result = await Reflect.apply(callbacks[i]!, thisArg, args)
      if (isBailed(result)) return result
    }
  }

  /**
   * Run listeners synchronously until one returns a bail value.
   *
   * @param args — optional `this`, the event name, then listener arguments.
   * @returns the first bail value (see {@link isBailed}), if any.
   */
  bail(...args: any[]) {
    const raw = this._hooks ? this : this._raw()
    const first = args[0]
    const hasThis = typeof first === 'object' || typeof first === 'function'
    const thisArg = hasThis ? first : null
    const name: string | symbol = hasThis ? args[1] : first
    const offset = hasThis ? 2 : 1
    if ((typeof name !== 'string' || !name.startsWith('internal/')) && raw._hooks['internal/dispatch']?.length) {
      raw.emit('internal/dispatch', 'bail', name, args.slice(offset), thisArg)
    }
    const hooks = raw._hooks[name]
    if (!hooks || hooks.length === 0) return
    const filter = thisArg?.[Context.filter]
    const payloadLen = args.length - offset
    const canUseRaw =
      !hasThis &&
      (payloadLen === 0 ||
        (payloadLen === 1 && !isTraceableCandidate(args[1])) ||
        (payloadLen === 2 && !isTraceableCandidate(args[1]) && !isTraceableCandidate(args[2])))
    let sliceCache: any[] | undefined
    for (let i = 0; i < hooks.length; i++) {
      const hook = hooks[i]!
      if (!hook.global && filter && !filter.call(thisArg, hook.ctx)) continue
      const cb = canUseRaw ? (hook.rawCallback ?? hook.callback) : hook.callback
      let result: any
      if (payloadLen === 0) result = cb.call(thisArg)
      else if (payloadLen === 1) result = cb.call(thisArg, args[offset])
      else if (payloadLen === 2) result = cb.call(thisArg, args[offset], args[offset + 1])
      else if (payloadLen === 3) result = cb.call(thisArg, args[offset], args[offset + 1], args[offset + 2])
      else {
        sliceCache ??= args.slice(offset)
        result = Reflect.apply(cb, thisArg, sliceCache)
      }
      if (isBailed(result)) return result
    }
  }

  /**
   * Compose listeners around the final `next` callback.
   *
   * The last dispatch argument is treated as the innermost `next`. Listeners
   * run outermost-first; a listener that does not call `next()` vetoes the
   * rest of the chain, including the built-in behavior.
   *
   * @param args — optional `this`, the event name, listener arguments, then `next`.
   * @returns the outermost listener's return value.
   */
  waterfall(...args: any[]) {
    const raw = this._hooks ? this : this._raw()
    const first = args[0]
    const hasThis = typeof first === 'object' || typeof first === 'function'
    const thisArg = hasThis ? first : null
    const name: string | symbol = hasThis ? args[1] : first
    const offset = hasThis ? 2 : 1
    if ((typeof name !== 'string' || !name.startsWith('internal/')) && raw._hooks['internal/dispatch']?.length) {
      raw.emit('internal/dispatch', 'waterfall', name, args.slice(offset), thisArg)
    }
    const inner = args[args.length - 1]
    const hooks = raw._hooks[name]
    if (!hooks || hooks.length === 0) return inner()
    const hookLen = hooks.length
    const filter = thisArg?.[Context.filter]
    const payloadEnd = args.length - 1
    const payloadLen = payloadEnd - offset
    const canUseRaw =
      !hasThis &&
      (payloadLen === 0 ||
        (payloadLen === 1 && !isTraceableCandidate(args[offset])) ||
        (payloadLen === 2 && !isTraceableCandidate(args[offset]) && !isTraceableCandidate(args[offset + 1])))

    // Fast 1-closure synchronous/async state machine for <= 30 hooks (eliminates per-hook dispatch + next closures)
    if (hookLen <= 30) {
      const p0 = payloadLen >= 1 ? args[offset] : undefined
      const p1 = payloadLen >= 2 ? args[offset + 1] : undefined
      let index = 0
      let calledBits = 0
      let syncFrame = -1
      let deepestFrame = -1
      const step = (): any => {
        while (index < hookLen) {
          const frame = index++
          const hook = hooks[frame]!
          if (!hook.global && filter && !filter.call(thisArg, hook.ctx)) continue
          const prevSync = syncFrame
          syncFrame = frame
          deepestFrame = frame
          const cb = canUseRaw ? (hook.rawCallback ?? hook.callback) : hook.callback
          try {
            if (payloadLen === 0) return cb.call(thisArg, next)
            if (payloadLen === 1) return cb.call(thisArg, p0, next)
            if (payloadLen === 2) return cb.call(thisArg, p0, p1, next)
            const callArgs = args.slice(offset, payloadEnd)
            callArgs.push(next)
            return Reflect.apply(cb, thisArg, callArgs)
          } finally {
            syncFrame = prevSync
          }
        }
        deepestFrame = hookLen
        return inner()
      }
      const next = (): any => {
        const caller = syncFrame >= 0 ? syncFrame : deepestFrame
        if (caller >= hookLen || (calledBits & (1 << caller)) !== 0) {
          throw new Error('next() called multiple times')
        }
        calledBits |= 1 << caller
        return step()
      }
      return step()
    }

    let index = 0
    const dispatch = (): any => {
      while (index < hookLen) {
        const hook = hooks[index++]!
        if (!hook.global && filter && !filter.call(thisArg, hook.ctx)) continue
        let called = false
        const next = () => {
          if (called) throw new Error('next() called multiple times')
          called = true
          return dispatch()
        }
        const cb = canUseRaw ? (hook.rawCallback ?? hook.callback) : hook.callback
        if (payloadLen === 0) return cb.call(thisArg, next)
        if (payloadLen === 1) return cb.call(thisArg, args[offset], next)
        if (payloadLen === 2) return cb.call(thisArg, args[offset], args[offset + 1], next)
        const callArgs = args.slice(offset, payloadEnd)
        callArgs.push(next)
        return Reflect.apply(cb, thisArg, callArgs)
      }
      return inner()
    }
    return dispatch()
  }

  private registerFor(
    rawFiber: Fiber,
    useCtx: Context,
    label: string,
    name: string | symbol,
    callback: any,
    rawCallback: any,
    options: EventOptions,
  ): () => boolean {
    if (rawFiber.state === FiberState.UNLOADING) {
      throw new CordisError('INACTIVE_EFFECT')
    }
    const prev = this._hooks[name]
    const entry: Hook = {
      ctx: useCtx,
      callback,
      rawCallback,
      prepend: options.prepend,
      global: options.global,
    }
    if (!prev || prev.length === 0) {
      this._hooks[name] = [entry]
    } else if (options.prepend) {
      this._hooks[name] = [entry, ...prev]
    } else {
      this._hooks[name] = [...prev, entry]
    }
    if (this._bootstrapped && name === 'internal/listener') {
      this._hasCustomInternalListener = true
    }

    const meta: EffectMeta = { label, children: [] }
    let active = true
    const disposer = ((): boolean => {
      if (!active) return false
      active = false
      rawFiber._disposables._unlinkRaw(node)
      return this.unregister(name, callback)
    }) as (() => boolean) & { [symbols.effect]?: EffectMeta }
    disposer[symbols.effect] = meta
    const node = rawFiber._disposables._pushRaw(disposer as any)
    return disposer
  }

  private unregister(name: string | symbol, callback: any): boolean {
    const hooks = this._hooks[name]
    if (!hooks) return false
    const len = hooks.length
    if (len === 0) return false
    let index = -1
    if (hooks[len - 1]!.callback === callback) {
      index = len - 1
    } else {
      for (let i = 0; i < len - 1; i++) {
        if (hooks[i]!.callback === callback) {
          index = i
          break
        }
      }
    }
    if (index >= 0) {
      if (len === 1) {
        this._hooks[name] = []
      } else {
        const next = new Array<Hook>(len - 1)
        for (let i = 0; i < index; i++) next[i] = hooks[i]!
        for (let i = index + 1; i < len; i++) next[i - 1] = hooks[i]!
        this._hooks[name] = next
      }
      return true
    }
    return false
  }

  /**
   * Register an event listener owned by the current fiber.
   *
   * The listener is removed automatically when the fiber unloads. Throws
   * `CordisError('INACTIVE_EFFECT')` if the fiber is already disposed.
   *
   * @param name — the event name to listen for.
   * @param listener — called with the dispatch arguments.
   * @param options — listener options; a boolean is shorthand for `prepend`.
   * @returns a disposer removing the listener; `true` if it was still registered.
   */
  _onFor(
    useCtx: Context,
    rawFiber: Fiber,
    name: string | symbol,
    listener: (...args: any) => any,
    options?: boolean | EventOptions,
  ) {
    let resolvedOptions: EventOptions
    if (options === undefined) {
      resolvedOptions = OPTS_DEFAULT
    } else if (typeof options === 'boolean') {
      resolvedOptions = options ? OPTS_PREPEND_TRUE : OPTS_PREPEND_FALSE
    } else if (typeof options !== 'object' || options === null) {
      resolvedOptions = { prepend: options as any }
    } else {
      resolvedOptions = options
    }
    rawFiber.assertActive()
    const rawListener = listener
    listener = bindEventListener(useCtx, rawListener)
    if (name === 'internal/update' || this._hasCustomInternalListener || this._hooks['internal/dispatch']?.length) {
      const result = this.bail(useCtx, 'internal/listener', name, listener, resolvedOptions)
      if (result) return result
    }

    let label: string
    if (typeof name === 'string') {
      const cached = ON_LABEL_CACHE[name]
      if (cached !== undefined) {
        label = cached
      } else {
        label = !name.includes('"') && !name.includes('\\') ? `ctx.on("${name}")` : `ctx.on(${JSON.stringify(name)})`
        ON_LABEL_CACHE[name] = label
      }
    } else {
      label = `ctx.on(${name.toString()})`
    }
    return this.registerFor(rawFiber, useCtx, label, name, listener, rawListener, resolvedOptions)
  }

  on(name: string | symbol, listener: (...args: any) => any, options?: boolean | EventOptions) {
    const useCtx = this.ctx
    const raw = this._raw()
    return raw._onFor(useCtx, useCtx.fiber, name, listener, options)
  }

  /**
   * Register an event listener that disposes itself after the first call.
   *
   * @param name — the event name to listen for.
   * @param listener — called at most once with the dispatch arguments.
   * @param options — listener options; a boolean is shorthand for `prepend`.
   * @returns a disposer removing the listener; `true` if it was still registered.
   */
  once(name: string | symbol, listener: (...args: any) => any, options?: boolean | EventOptions) {
    const dispose = this.on(
      name,
      function (this: unknown, ...args: any[]) {
        dispose()
        return listener.apply(this, args)
      },
      options,
    )
    return dispose
  }
}

/**
 * Built-in framework events used by core services and extension points.
 *
 * Plugin and status events track fiber lifecycle, service events observe
 * dependency registration, update/get/set/listener events allow core services
 * to intercept runtime operations, and `internal/dispatch` exposes event-bus
 * diagnostics before public events are delivered.
 */
export interface Events {
  [key: symbol]: (...args: any[]) => any
  /** A plugin fiber was created or its uid was cleared on disposal. */
  'internal/plugin'(fiber: Fiber): void
  /** A fiber changed lifecycle state; receives the fiber and its previous state. */
  'internal/status'(fiber: Fiber, oldValue: FiberState): void
  /** A service binding was refreshed in the matching isolation scope. */
  'internal/service'(this: Context, name: string, value: any): void
  /**
   * Apply resolved config; omitting `next()` keeps the current instance.
   * @param resolvedConfig - the evaluated and validated candidate.
   * @param next - restarts the fiber and waits for its lifecycle work.
   * @mode waterfall
   */
  'internal/update'(this: Fiber, resolvedConfig: any, next: () => Awaitable<void>): Awaitable<void>
  /**
   * Persist original config from a programmatic update, before its lifecycle transition.
   * @param fiber - the updated fiber.
   * @param originalConfig - the raw candidate; omitted when update uses noSave.
   * @mode emit
   */
  'internal/commit'(fiber: Fiber, originalConfig: any): void
  /**
   * Resolve plugin config after injections are active; candidate resolution does not publish it.
   * @param fiber - the fiber whose candidate is being resolved.
   * @param next - obtains the raw candidate from inner listeners.
   * @mode waterfall
   */
  'internal/config'(fiber: Fiber, next: () => any): any
  /** Waterfall: a service is being read through the context proxy. */
  'internal/get'(ctx: Context, name: string, error: Error, next: () => any): any
  /** Waterfall: a service is being written through the context proxy. */
  'internal/set'(ctx: Context, name: string, value: any, error: Error, next: () => boolean): boolean
  /** Bail: a listener is being registered; a non-null result replaces registration. */
  'internal/listener'(this: Context, name: string, listener: any, prepend: boolean): void
  /** An event is being dispatched to listeners (fired for non-internal events only). */
  'internal/dispatch'(mode: DispatchMode, name: string | symbol, args: any[], thisArg: any): void
}

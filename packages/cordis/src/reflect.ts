/**
 * Copyright (c) 2021-present Shigma
 *
 * MIT License. Vendored from cordisjs/cordis 4.x; see ../UPSTREAM.md.
 */

import { defineProperty, isNullable, type Dict } from './shim'
import { Context } from './context'
import { EventsService } from './events'
import { getPropertyDescriptor, getTraceable, symbols, withProps } from './utils'
import { Fiber, FiberState } from './fiber'

declare module './context' {
  interface Context {
    /**
     * Read a service from the store without the inject requirement.
     *
     * @param name — the service name.
     * @param strict — when `true` (default), only return implementations
     * whose providing fiber is currently active.
     * @returns the service value, or `undefined` when not (yet) provided.
     */
    get<K extends string & keyof this>(name: K, strict?: boolean): undefined | this[K]
    /** Same as above for service names outside the typed `Context` surface. */
    get(name: string, strict?: boolean): any
    /**
     * Overwrite a provided service's value.
     *
     * Only the fiber that provided the service may set it; setting an
     * unprovided name throws.
     *
     * @param name — the service name.
     * @param value — the new service value.
     */
    set<K extends string & keyof this>(name: K, value: undefined | this[K]): void
    /** Same as above for service names outside the typed `Context` surface. */
    set(name: string, value: any): void
    /**
     * Register a service implementation owned by the current fiber.
     *
     * The service becomes visible to dependents in the same isolation scope
     * once the fiber is active; it is unregistered (waking dependents) when
     * the returned disposer runs or the fiber unloads. Throws if the name is
     * already provided in this scope or declared as an accessor.
     *
     * @param name — the service name.
     * @param value — the service value.
     * @returns a disposer that unregisters the service.
     */
    provide<K extends string & keyof this>(name: K, value: undefined | this[K]): () => void
    /** Same as above for service names outside the typed `Context` surface. */
    provide(name: string, value?: any): () => void
    /**
     * Define a computed context property backed by get/set hooks.
     *
     * The accessor is removed when the current fiber unloads. Throws if the
     * name is already declared.
     *
     * @param name — the context property name.
     * @param options — the `get` hook and optional `set` hook.
     */
    accessor(name: string, options: Omit<Property.Accessor, 'type'>): void
    /**
     * Expose selected members of a service directly on `ctx`.
     *
     * Each mixed-in key becomes an accessor that forwards to the service
     * (binding methods to it), so e.g. `ctx.on` forwards to `ctx.events.on`.
     * Mixins are removed when the current fiber unloads.
     *
     * @param name — the context property holding the source service.
     * @param mixins — keys to forward, or a source-key → ctx-key map.
     */
    mixin<K extends string & keyof this>(name: K, mixins: (keyof this & keyof this[K])[] | Dict<string>): void
    /** Same as above with a source object instead of a context property name. */
    mixin<T extends {}>(source: T, mixins: (keyof this & keyof T)[] | Dict<string>): void
  }
}

function enhanceError(error: Error) {
  const lines = error.stack!.split('\n')
  lines.splice(0, 2, `Error: ${error.message}`)
  error.stack = lines.join('\n')
  return error
}

function resolveAboveRoot<T>(ctx: Context, rootProxy: Context, prop: string | symbol, rootVal: T): T {
  let cur: object | null = ctx
  while (cur !== null && cur !== rootProxy) {
    if (Object.hasOwn(cur, prop)) {
      return (cur as Record<string | symbol, T>)[prop]!
    }
    cur = Object.getPrototypeOf(cur)
  }
  return rootVal
}

// - is a symbol
// - is a reserved word (prototype, then)
// - is a number string (0, 1, 2, ...)
// - starts with `_`
function isSpecialProperty(prop: string | symbol): prop is symbol {
  if (typeof prop === 'symbol') return true
  if (prop === 'prototype' || prop === 'then') return true
  const c = prop.charCodeAt(0)
  if (c === 95) return true // '_'
  if ((c >= 48 && c <= 57) || c === 45) {
    return parseInt(prop, 10).toString() === prop
  }
  return false
}

/** Wrap a callback so calls trace `this` and arguments to `ctx` without extra allocations when args are untraced. */
export function bindCallback<T extends Function>(ctx: Context, callback: T): T {
  return new Proxy(callback, {
    apply: (target, thisArg, args) => {
      const tracedThis = getTraceable(ctx, thisArg)
      const len = args.length
      if (len === 0) return target.call(tracedThis)
      if (len === 1) return target.call(tracedThis, getTraceable(ctx, args[0]))
      if (len === 2) return target.call(tracedThis, getTraceable(ctx, args[0]), getTraceable(ctx, args[1]))
      if (len === 3) {
        return target.call(
          tracedThis,
          getTraceable(ctx, args[0]),
          getTraceable(ctx, args[1]),
          getTraceable(ctx, args[2]),
        )
      }
      let tracedArgs = args
      for (let i = 0; i < len; i++) {
        const arg = args[i]
        const traced = getTraceable(ctx, arg)
        if (traced !== arg) {
          if (tracedArgs === args) tracedArgs = args.slice()
          tracedArgs[i] = traced
        }
      }
      return Reflect.apply(target, tracedThis, tracedArgs)
    },
    construct: (target, args, newTarget) => {
      let tracedArgs = args
      for (let i = 0; i < args.length; i++) {
        const arg = args[i]
        const traced = getTraceable(ctx, arg)
        if (traced !== arg) {
          if (tracedArgs === args) tracedArgs = args.slice()
          tracedArgs[i] = traced
        }
      }
      return Reflect.construct(target, tracedArgs, newTarget)
    },
  })
}

/** Context property definition known by the reflection service. */
export type Property = Property.Service | Property.Accessor

/** Property definition variants understood by `ReflectService`. */
export namespace Property {
  /** Service property backed by a provided implementation. */
  export interface Service {
    /** Discriminator. */
    type: 'service'
  }

  /** Computed context property backed by custom get/set hooks. */
  export interface Accessor {
    /** Discriminator. */
    type: 'accessor'
    /** Compute the property value; `error` carries the caller stack for diagnostics. */
    get: (this: Context, receiver: any, error: Error) => any
    /** Optional setter; return `false` to reject the write. */
    set?: (this: Context, value: any, receiver: any, error: Error) => boolean
    /** Internal zero-proxy fast path receiving raw root target and receiver context. */
    _fastGet?: (target: Context, ctx: Context) => any
  }
}

/** Concrete service implementation record stored in the root reflect service. */
export interface Impl {
  /** Unique identity of this provision. */
  uid: number
  /** The service name. */
  name: string
  /** The providing context, including its service isolation. */
  ctx: Context
  /** Fibers retaining this implementation until their teardown finishes. */
  dependents: Set<Fiber>
  /** Wake a provision disposer after its final dependent unloads. */
  release?: () => void
  /** The current service value. */
  value?: any
  /** Optional availability predicate consulted before dependents may load. */
  check?: () => boolean
  // Actual isolation symbol; may differ from the provider context after a blocked move.
  isolate: symbol
}

/**
 * Reflection and service-resolution layer installed as `ctx.reflect`.
 *
 * This service powers the context proxy, service registration, accessors, and
 * the mixins that expose core service methods directly on `ctx`.
 */
export class ReflectService {
  /** Proxy traps implementing service resolution for every context object. */
  static handler: ProxyHandler<Context> = {
    get: (target, prop, ctx: Context) => {
      if (typeof prop === 'symbol') {
        if (prop === symbols.original) return target
        return Reflect.get(target, prop, ctx)
      }
      if (isSpecialProperty(prop)) {
        return Reflect.get(target, prop, ctx)
      }
      if (prop in target) {
        return getTraceable(ctx, Reflect.get(target, prop, ctx))
      }

      const def = target.reflect.props[prop]
      if (def?.type === 'accessor') {
        if (def._fastGet && (ctx === target.root || ctx[symbols.receiver] === undefined)) {
          return def._fastGet(target, ctx)
        }
        const error = new Error(`cannot get property "${prop}" without inject`)
        try {
          return def.get.call(ctx, ctx[symbols.receiver], error)
        } catch (e: any) {
          throw e === error ? enhanceError(e) : e
        }
      }

      const hooks = target.events._hooks
      const hasGetHooks = !!(hooks['internal/get']?.length || hooks['internal/dispatch']?.length)

      // Fast path for normal child plugin contexts (`Object.create(root)`) with own `fiber` and no shadow
      if (!hasGetHooks && ctx !== target.root && Object.hasOwn(ctx, 'fiber') && !Object.hasOwn(ctx, symbols.shadow)) {
        const ownFiber = (ctx as Context).fiber
        if (ownFiber.runtime && ownFiber.provisions.size === 0) {
          const committedImpl = ownFiber.committed?.[prop]
          if (committedImpl) return getTraceable(ctx, committedImpl.value)
        }
      }

      // a fiber-less def site cannot declare `inject` at all, so it keeps the unchecked root access.
      const defSite = (ctx === target.root ? undefined : (ctx[symbols.shadow] as Context | undefined)) ?? ctx
      const defFiber = resolveAboveRoot(defSite, target.root, 'fiber', target.fiber)
      if (!defFiber.runtime) {
        const isoMap = resolveAboveRoot(ctx, target.root, symbols.isolate, target[symbols.isolate])
        const key = isoMap[prop]
        const impl = key && target.reflect.store[key]
        return getTraceable(ctx, impl?.value)
      }

      if (!hasGetHooks) {
        const isoMap = resolveAboveRoot(defSite, target.root, symbols.isolate, target[symbols.isolate])
        const key = isoMap[prop]
        let fiber = defFiber
        while (true) {
          let impl = fiber.committed?.[prop]
          if (fiber.provisions.size > 0) {
            for (const provision of fiber.provisions) {
              if (provision.name === prop && provision.ctx[symbols.isolate][prop] === key) impl = provision
            }
          }
          if (impl) return getTraceable(ctx, impl.value)
          if (prop in fiber.inject) {
            throw enhanceError(new Error(`cannot get required service "${prop}" in inactive context`))
          }
          if (!fiber.runtime || fiber.parent[symbols.isolate][prop] !== key) {
            throw enhanceError(new Error(`cannot get property "${prop}" without inject`))
          }
          fiber = fiber.parent.fiber
        }
      }

      const error = new Error(`cannot get property "${prop}" without inject`)
      try {
        return ctx.events.waterfall('internal/get', ctx, prop, error, () => {
          const key = defSite[symbols.isolate][prop]
          let fiber = defSite.fiber
          while (true) {
            let impl = fiber.committed?.[prop]
            for (const provision of fiber.provisions) {
              if (provision.name === prop && provision.ctx[symbols.isolate][prop] === key) impl = provision
            }
            if (impl) return getTraceable(ctx, impl.value)
            if (prop in fiber.inject) {
              error.message = `cannot get required service "${prop}" in inactive context`
              throw error
            }
            if (!fiber.runtime) throw error
            if (fiber.parent[symbols.isolate][prop] !== key) throw error
            fiber = fiber.parent.fiber
          }
        })
      } catch (e: any) {
        throw e === error ? enhanceError(e) : e
      }
    },

    set: (target, prop, value, ctx: Context) => {
      if (isSpecialProperty(prop)) {
        return Reflect.set(target, prop, value, ctx)
      }

      const def = target.reflect.props[prop]
      if (!def) {
        if (!ctx.fiber.runtime) return Reflect.set(target, prop, value, ctx)
        throw enhanceError(new Error(`cannot set property "${prop}" without provide`))
      }

      const error = new Error(`cannot set property "${prop}" without provide`)
      try {
        if (def.type === 'accessor') {
          if (!def.set) return false
          return def.set.call(ctx, value, ctx[symbols.receiver], error)
        }

        return ctx.events.waterfall('internal/set', ctx, prop, value, error, () => {
          return ctx.reflect.set(prop, value, error)
        })
      } catch (e: any) {
        throw e === error ? enhanceError(e) : e
      }
    },

    has: (target, prop) => {
      if (isSpecialProperty(prop)) {
        return Reflect.has(target, prop)
      }
      if (Reflect.has(target, prop)) return true
      return !!target.reflect.props[prop]
    },
  }

  /** Service implementations, keyed by isolation label. */
  public store: Dict<Impl, symbol> = Object.create(null)
  /** Declared context properties (services and accessors), by name. */
  public props: Dict<Property> = Object.create(null)
  private _implCounter = 0

  constructor(public ctx: Context) {
    defineProperty(this, symbols.tracker, {
      property: 'ctx',
      noShadow: true,
    })

    this.mixin('reflect', ['get', 'set', 'provide', 'accessor', 'mixin'])
    this.mixin('fiber', ['runtime', 'effect'])
    this.mixin('registry', ['inject', 'plugin'])
    this.mixin('events', ['on', 'once', 'parallel', 'emit', 'serial', 'bail', 'waterfall'])
  }

  /**
   * Read a service from the store without the inject requirement.
   *
   * @param name — the service name.
   * @param strict — when `true`, only return implementations whose providing
   * fiber is currently active.
   * @returns the service value, or `undefined` when not (yet) provided.
   */
  get(name: string, strict = true) {
    return getTraceable(this.ctx, this._getImpl(name, strict)?.value)
  }

  _getImpl(name: string, strict = true) {
    const key = this.ctx[symbols.isolate][name]
    const impl = key && this.store[key]
    if (!impl) return
    if (strict && impl.ctx.fiber.state !== FiberState.ACTIVE) return
    return impl
  }

  /**
   * Overwrite a provided service's value.
   *
   * @param name — the service name.
   * @param value — the new service value.
   * @param error — carrier for the caller stack in diagnostics.
   * @returns `true` on success.
   * @throws when `name` was never provided, or was provided by another fiber.
   */
  set(name: string, value: any, _error?: Error) {
    const key = this.ctx[symbols.isolate][name]
    const impl = key === undefined ? undefined : this.store[key]
    if (!impl) {
      throw new Error(`cannot set property "${name}" without provide`)
    }
    if (impl.ctx.fiber !== this.ctx.fiber) {
      throw new Error(`cannot set property "${name}" in multiple fibers`)
    }
    impl.value = value
    return true
  }

  /**
   * Register a service implementation owned by the current fiber.
   *
   * See the `ctx.provide()` overload above for the full contract.
   *
   * @param name — the service name.
   * @param value — the service value.
   * @param check — optional availability predicate for dependents.
   * @returns a disposer that unregisters the service.
   */
  provide(name: string, value?: any, check?: () => boolean) {
    return this.ctx.fiber.effect(
      () => {
        if (isSpecialProperty(name)) {
          throw new Error(`cannot provide special property "${String(name)}"`)
        }
        const declared = this.props[name]
        if (declared && declared.type !== 'service') {
          throw new Error(`property "${name}" is already declared as ${declared.type}`)
        }

        this.ctx.root[symbols.isolate][name] ??= Symbol(name)
        const key = this.ctx[symbols.isolate][name]!
        const existing = this.store[key]
        if (existing) {
          throw new Error(`service "${name}" has been registered at <${existing.ctx.fiber.name}>`)
        }
        this.props[name] = { type: 'service' }
        const impl: Impl = {
          uid: ++this._implCounter,
          name,
          value,
          ctx: this.ctx,
          check,
          isolate: key,
          dependents: new Set(),
        }
        this.store[key] = impl
        this.ctx.fiber.provisions.add(impl)
        if (this.ctx.fiber.state === FiberState.ACTIVE) {
          this.notify([name])
        }
        return async () => {
          if (this.store[impl.isolate] === impl) delete this.store[impl.isolate]
          this.ctx.isolate(name, impl.isolate).reflect.notify([name])
          // Retired bindings cannot gain new dependents. Wait only for their
          // cleanup, even if a fiber has left the registry or starts a new load.
          // Yield even without direct dependents so child cleanup can still
          // access the inherited service before its provision is removed.
          await new Promise<void>((resolve) => {
            impl.release = resolve
            if (!impl.dependents.size) resolve()
          })
          impl.release = undefined
          // ensure self access before dependencies cleanup
          this.ctx.fiber.provisions.delete(impl)
          if (
            this.props[name]?.type === 'service' &&
            !Object.getOwnPropertySymbols(this.store).some((sym) => this.store[sym]?.name === name)
          ) {
            delete this.props[name]
          }
        }
      },
      `ctx.provide(${JSON.stringify(name)})`,
    )
  }

  /**
   * Re-evaluate every fiber that requires one of the given services.
   *
   * @param names — the service names that changed.
   * @param filter — restricts notification to matching isolation scopes.
   */
  notify(
    names: string[],
    filter = (ctx: Context, name: string) => ctx[symbols.isolate][name] === this.ctx[symbols.isolate][name],
  ) {
    for (const runtime of this.ctx.registry.values()) {
      for (const fiber of runtime.fibers) {
        let hasUpdate = false
        for (const name of names) {
          if (!(name in fiber.inject)) continue
          if (!filter(fiber.ctx, name)) continue
          hasUpdate = true
          fiber._checkImpl(name)
        }
        if (!hasUpdate) continue
        fiber._refresh()
      }
    }
    for (const name of names) {
      const self: Context = Object.create(this.ctx)
      self[symbols.filter] = (target: Context) => filter(target, name)
      this.ctx.events.emit(self, 'internal/service', name, this._getImpl(name, false)?.value)
    }
  }

  /**
   * Define a computed context property backed by get/set hooks.
   *
   * @param name — the context property name.
   * @param options — the `get` hook and optional `set` hook.
   * @returns a disposer that removes the accessor.
   */
  accessor(name: string, options: Omit<Property.Accessor, 'type'>) {
    return this.ctx.fiber._syncDisposer(
      () => {
        if (isSpecialProperty(name)) {
          throw new Error(`cannot declare accessor for special property "${String(name)}"`)
        }
        const declared = this.props[name]
        if (declared) {
          throw new Error(`property "${name}" is already declared as ${declared.type}`)
        }
        this.props[name] = { type: 'accessor', ...options }
        return () => {
          delete this.props[name]
        }
      },
      `ctx.accessor(${JSON.stringify(name)})`,
    )
  }

  /**
   * Expose selected members of a service directly on `ctx`.
   *
   * See the `ctx.mixin()` overload above for the full contract.
   *
   * @param source — a context property name or a source object.
   * @param mixins — keys to forward, or a source-key → ctx-key map.
   * @returns a disposer that removes all created accessors.
   */
  mixin(source: any, mixins: string[] | Dict<string>) {
    const self = this
    const STATELESS_EVENT_MIXINS = new Set(['emit', 'bail', 'serial', 'parallel', 'waterfall'])
    return this.ctx.fiber.effect(
      function* () {
        const entries = Array.isArray(mixins) ? mixins.map((key) => [key, key]) : Object.entries(mixins)
        const isPropName = typeof source === 'string'
        const getTarget = (ctx: Context): any => {
          return isPropName ? (ctx as unknown as Record<string, unknown>)[source] : source
        }
        for (const [key, value] of entries) {
          if (value === undefined || key === undefined) continue
          const isStatelessEvent = source === 'events' && STATELESS_EVENT_MIXINS.has(key)
          const isFastEventOn = source === 'events' && (key === 'on' || key === 'once')
          let cachedRawEvents: unknown
          let cachedRawEventBound: Function | undefined
          const fastOnBoundCache = new WeakMap<Context, { rawService: unknown; boundFn: Function }>()
          const ctxBoundCache = new WeakMap<Context, { rawService: unknown; rawFn: unknown; boundFn: Function }>()
          if (isSpecialProperty(value)) {
            throw new Error(`cannot declare accessor for special property "${String(value)}"`)
          }
          const declared = self.props[value]
          if (declared) {
            throw new Error(`property "${value}" is already declared as ${declared.type}`)
          }
          self.props[value] = {
            type: 'accessor',
            _fastGet(rawRoot, ctx) {
              if (isStatelessEvent) {
                const rawEvents = resolveAboveRoot(ctx, rawRoot.root, 'events', rawRoot.events)
                if (
                  rawEvents === rawRoot.events &&
                  !Object.hasOwn(rawEvents, key) &&
                  (rawEvents as unknown as Record<string, unknown>)[key] ===
                    (EventsService.prototype as unknown as Record<string, unknown>)[key]
                ) {
                  if (cachedRawEvents === rawEvents && cachedRawEventBound) {
                    return cachedRawEventBound
                  }
                  const fn = (rawEvents as unknown as Record<string, Function>)[key]!
                  cachedRawEvents = rawEvents
                  cachedRawEventBound = fn.bind(rawEvents)
                  return cachedRawEventBound
                }
              }
              if (isFastEventOn) {
                const rawEvents = resolveAboveRoot(ctx, rawRoot.root, 'events', rawRoot.events)
                if (
                  rawEvents === rawRoot.events &&
                  !Object.hasOwn(rawEvents, 'on') &&
                  !Object.hasOwn(rawEvents, 'once') &&
                  rawEvents.on === EventsService.prototype.on &&
                  rawEvents.once === EventsService.prototype.once
                ) {
                  const hit = fastOnBoundCache.get(ctx)
                  if (hit && hit.rawService === rawEvents) return hit.boundFn
                  const rawFiber = resolveAboveRoot(ctx, rawRoot.root, 'fiber', rawRoot.fiber)
                  const boundFn =
                    key === 'on'
                      ? (name: string | symbol, listener: (...a: any[]) => any, opts?: boolean | object) =>
                          rawEvents._onFor(ctx, rawFiber, name, listener, opts as any)
                      : (name: string | symbol, listener: (...a: any[]) => any, opts?: boolean | object) => {
                          const dispose = rawEvents._onFor(
                            ctx,
                            rawFiber,
                            name,
                            function (this: unknown, ...a: any[]) {
                              dispose()
                              return listener.apply(this, a)
                            },
                            opts as any,
                          )
                          return dispose
                        }
                  fastOnBoundCache.set(ctx, { rawService: rawEvents, boundFn })
                  return boundFn
                }
              }
              if (isPropName && Object.hasOwn(rawRoot, source)) {
                const rawSvc = resolveAboveRoot(
                  ctx,
                  rawRoot.root,
                  source,
                  (rawRoot as unknown as Record<string, unknown>)[source],
                )
                if (isNullable(rawSvc)) return rawSvc
                const rawPropDesc = getPropertyDescriptor(rawSvc, key)
                const isPlainMethod =
                  rawPropDesc !== undefined && 'value' in rawPropDesc && typeof rawPropDesc.value === 'function'
                if (isPlainMethod) {
                  const hit = ctxBoundCache.get(ctx)
                  if (hit && hit.rawService === rawSvc && hit.rawFn === rawPropDesc.value) {
                    return hit.boundFn
                  }
                }
                const service = getTraceable(ctx, rawSvc) as Record<string, unknown>
                if (isNullable(service)) return service
                const resolved = Reflect.get(service, key, service)
                if (typeof resolved !== 'function') return resolved
                const boundFn = resolved.bind(service)
                if (isPlainMethod) {
                  ctxBoundCache.set(ctx, { rawService: rawSvc, rawFn: rawPropDesc.value, boundFn })
                }
                return boundFn
              }
              const service = getTarget(ctx)
              if (isNullable(service)) return service
              const resolved = Reflect.get(service, key, service)
              if (typeof resolved !== 'function') return resolved
              return resolved.bind(service)
            },
            get(receiver) {
              const service = getTarget(this)
              if (isNullable(service)) return service
              const mixin = receiver ? withProps(receiver, service) : service
              const resolved = Reflect.get(service, key, mixin)
              if (typeof resolved !== 'function') return resolved
              return resolved.bind(mixin ?? service)
            },
            set(val, receiver) {
              const service = getTarget(this)
              const mixin = receiver ? withProps(receiver, service) : service
              return Reflect.set(service, key, val, mixin)
            },
          }
          yield () => {
            delete self.props[value]
          }
        }
      },
      `ctx.mixin(${JSON.stringify(source)})`,
    )
  }

  /**
   * Attach this context's tracing wrapper to a value.
   *
   * @param value — the value to wrap.
   * @returns the traceable wrapper (or the value itself when not applicable).
   */
  trace<T>(value: T) {
    return getTraceable(this.ctx, value)
  }

  /**
   * Wrap a callback so calls trace `this` and arguments to this context.
   *
   * @param callback — the function to wrap.
   * @returns a proxy delegating to `callback` with traced values.
   */
  bind<T extends Function>(callback: T) {
    return bindCallback(this.ctx, callback)
  }
}

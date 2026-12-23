/**
 * Copyright (c) 2021-present Shigma
 *
 * MIT License. Vendored from cordisjs/cordis 4.x; see ../UPSTREAM.md.
 */

import { defineProperty } from './shim'
import type { Context } from './context'
import type { Service } from './service'

export interface DisposableNode<T> {
  value: T
  prev: DisposableNode<T> | null
  next: DisposableNode<T> | null
  alive: boolean
}

/** Ordered collection of disposable values with O(1) push, unshift, and deletion by value. */
export class DisposableList<T extends WeakKey> {
  private head: DisposableNode<T> | null = null
  private tail: DisposableNode<T> | null = null
  private size = 0
  private weak = new WeakMap<T, DisposableNode<T> | DisposableNode<T>[]>()

  get length() {
    return this.size
  }

  /** Fast internal node insertion for unique disposer closures that never use `delete(value)`. */
  _pushRaw(value: T): DisposableNode<T> {
    const node: DisposableNode<T> = { value, prev: this.tail, next: null, alive: true }
    if (this.tail) {
      this.tail.next = node
    } else {
      this.head = node
    }
    this.tail = node
    this.size += 1
    return node
  }

  /** Fast internal node removal paired with `_pushRaw`. */
  _unlinkRaw(node: DisposableNode<T>): boolean {
    if (!node.alive) return false
    this._unlink(node)
    return true
  }

  push(value: T) {
    const node: DisposableNode<T> = { value, prev: this.tail, next: null, alive: true }
    if (this.tail) {
      this.tail.next = node
    } else {
      this.head = node
    }
    this.tail = node
    this.size += 1
    const existing = this.weak.get(value)
    if (existing === undefined) {
      this.weak.set(value, node)
    } else if (Array.isArray(existing)) {
      existing.push(node)
    } else {
      this.weak.set(value, [existing, node])
    }
    return () => this._deleteNode(node)
  }

  unshift(value: T) {
    const node: DisposableNode<T> = { value, prev: null, next: this.head, alive: true }
    if (this.head) {
      this.head.prev = node
    } else {
      this.tail = node
    }
    this.head = node
    this.size += 1
    const existing = this.weak.get(value)
    if (existing === undefined) {
      this.weak.set(value, node)
    } else if (Array.isArray(existing)) {
      existing.unshift(node)
    } else {
      this.weak.set(value, [node, existing])
    }
    return () => this._deleteNode(node)
  }

  private _unlink(node: DisposableNode<T>) {
    node.alive = false
    const prev = node.prev
    const next = node.next
    if (prev) prev.next = next
    else this.head = next
    if (next) next.prev = prev
    else this.tail = prev
    node.prev = null
    node.next = null
    this.size -= 1
  }

  private _deleteNode(node: DisposableNode<T>) {
    if (!node.alive) return false
    this._unlink(node)
    const existing = this.weak.get(node.value)
    if (existing !== undefined) {
      if (Array.isArray(existing)) {
        const index = existing.indexOf(node)
        if (index >= 0) existing.splice(index, 1)
        if (existing.length === 0) this.weak.delete(node.value)
      } else if (existing === node) {
        this.weak.delete(node.value)
      }
    }
    return true
  }

  delete(value: T) {
    const existing = this.weak.get(value)
    if (existing === undefined) return false
    if (!Array.isArray(existing)) {
      this.weak.delete(value)
      if (!existing.alive) return false
      this._unlink(existing)
      return true
    }
    while (existing.length > 0) {
      const node = existing.pop()!
      if (!node.alive) continue
      if (existing.length === 0) this.weak.delete(value)
      this._unlink(node)
      return true
    }
    this.weak.delete(value)
    return false
  }

  clear() {
    const values: T[] = new Array(this.size)
    let idx = 0
    let cur = this.tail
    while (cur) {
      const prev = cur.prev
      cur.alive = false
      cur.prev = null
      cur.next = null
      values[idx++] = cur.value
      cur = prev
    }
    this.head = null
    this.tail = null
    this.size = 0
    this.weak = new WeakMap<T, DisposableNode<T> | DisposableNode<T>[]>()
    return values
  }

  *[Symbol.iterator]() {
    let cur = this.head
    while (cur) {
      const next = cur.next
      yield cur.value
      cur = next
    }
  }

  [Symbol.for('nodejs.util.inspect.custom')]() {
    return [...this]
  }
}

/** Metadata used by traceable proxies to rebind `ctx` and associated services. */
export interface Tracker {
  associate?: string
  property?: string
  noShadow?: boolean
}

/** Shared symbols used to avoid public property-name collisions. */
export const symbols = {
  // internal symbols
  shadow: Symbol.for('cordis.shadow'),
  caller: Symbol.for('cordis.caller'),
  receiver: Symbol.for('cordis.receiver'),
  original: Symbol.for('cordis.original'),
  metadata: Symbol.for('cordis.metadata'),
  initHooks: Symbol.for('cordis.initHooks'),
  checkProto: Symbol.for('cordis.checkProto'),

  // context symbols
  effect: Symbol.for('cordis.effect') as typeof Context.effect,
  filter: Symbol.for('cordis.filter') as typeof Context.filter,
  isolate: Symbol.for('cordis.isolate') as typeof Context.isolate,
  intercept: Symbol.for('cordis.intercept') as typeof Context.intercept,

  // service symbols
  init: Symbol.for('cordis.init') as typeof Service.init,
  check: Symbol.for('cordis.check') as typeof Service.check,
  config: Symbol.for('cordis.config') as typeof Service.config,
  invoke: Symbol.for('cordis.invoke') as typeof Service.invoke,
  extend: Symbol.for('cordis.extend') as typeof Service.extend,
  tracker: Symbol.for('cordis.tracker') as typeof Service.tracker,
  resolveConfig: Symbol.for('cordis.resolveConfig') as typeof Service.resolveConfig,
}

const GeneratorFunction = function* () {}.constructor
const AsyncGeneratorFunction = async function* () {}.constructor

/** Return true when a plugin callback should be constructed with `new`. */
export function isConstructor(func: any): func is new (...args: any) => any {
  // async function or arrow function
  if (!func.prototype) return false
  // generator function or malformed definition
  // we cannot use below check because `mock.fn()` is proxied
  // if (func.prototype.constructor !== func) return false
  if (func instanceof GeneratorFunction) return false
  // polyfilled AsyncGeneratorFunction === Function
  if (AsyncGeneratorFunction !== Function && func instanceof AsyncGeneratorFunction) return false
  return true
}

/** Merge two prototype chains while preserving descriptors from `proto1`. */
export function joinPrototype(proto1: {}, proto2: {}): {} {
  if (proto1 === Object.prototype) return proto2
  const result: {} = Object.create(joinPrototype(Object.getPrototypeOf(proto1), proto2))
  for (const key of Reflect.ownKeys(proto1)) {
    Object.defineProperty(result, key, Object.getOwnPropertyDescriptor(proto1, key)!)
  }
  return result
}

/** Return true for non-null objects and functions. */
export function isObject(value: any): value is {} {
  return value && (typeof value === 'object' || typeof value === 'function')
}

/** Find a property descriptor by walking an object's prototype chain. */
export function getPropertyDescriptor(target: any, prop: string | symbol) {
  let proto = target
  while (proto) {
    const desc = Reflect.getOwnPropertyDescriptor(proto, prop)
    if (desc) return desc
    proto = Object.getPrototypeOf(proto)
  }
}

/** Return true if a value might be a shadow context or carry a tracker symbol. */
export function isTraceableCandidate(value: any): boolean {
  if (!value || (typeof value !== 'object' && typeof value !== 'function')) return false
  const record = value as Record<symbol, any>
  return record[symbols.tracker] !== undefined || record[symbols.shadow] !== undefined
}

/** Wrap services/functions so method calls see the caller's active context. */
export function getTraceable<T>(ctx: Context, value: T): T {
  if (!value || (typeof value !== 'object' && typeof value !== 'function')) return value
  const record = value as Record<symbol, any>
  if (record[symbols.shadow] !== undefined && Object.hasOwn(record, symbols.shadow)) {
    return Object.getPrototypeOf(record)
  }
  const tracker = record[symbols.tracker]
  if (!tracker) return value
  return createTraceable(ctx, value, tracker)
}

/** Return a proxy that overlays readonly or writable properties onto a target. */
export function withProps(target: any, props?: {}) {
  if (!props) return target
  return new Proxy(target, {
    get: (target, prop, receiver) => {
      if (prop in props && prop !== 'constructor') return Reflect.get(props, prop, receiver)
      return Reflect.get(target, prop, receiver)
    },
    set: (target, prop, value, receiver) => {
      if (prop in props && prop !== 'constructor') return Reflect.set(props, prop, value, receiver)
      return Reflect.set(target, prop, value, receiver)
    },
  })
}

function withProp(target: any, prop: string | symbol, value: any) {
  return withProps(
    target,
    Object.defineProperty(Object.create(null), prop, {
      value,
      writable: false,
    }),
  )
}

function createShadow(useSite: Context, target: any, property: string | undefined, receiver: any) {
  if (!property) return receiver
  const value = getPropertyDescriptor(target, property)?.value
  if (!value) return receiver
  const defSite = (value[symbols.shadow] as Context | undefined) ?? value
  return withProp(receiver, property, useSite.extend({ [symbols.shadow]: defSite }))
}

function hasCustomFunctionProps(fn: Function): boolean {
  const keys = Reflect.ownKeys(fn)
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i]
    if (k !== 'length' && k !== 'name' && k !== 'prototype') return true
  }
  return false
}

function createShadowMethod(ctx: Context, value: any, outer: any, shadow: {}) {
  if (!hasCustomFunctionProps(value)) {
    return function (this: unknown, ...args: any[]) {
      const actualThis = this === outer || this === shadow ? shadow : this
      const len = args.length
      if (len === 0) return getTraceable(ctx, value.call(actualThis))
      if (len === 1) return getTraceable(ctx, value.call(actualThis, args[0]))
      if (len === 2) return getTraceable(ctx, value.call(actualThis, args[0], args[1]))
      if (len === 3) return getTraceable(ctx, value.call(actualThis, args[0], args[1], args[2]))
      return getTraceable(ctx, Reflect.apply(value, actualThis, args))
    }
  }
  return new Proxy(value, {
    apply: (target, thisArg, args) => {
      if (thisArg === outer) thisArg = shadow
      return getTraceable(ctx, Reflect.apply(target, thisArg, args))
    },
  })
}

const traceableCache = new WeakMap<WeakKey, WeakMap<Context, any>>()

interface CachedShadowState {
  propValue: unknown
  shadow: any
  shadowCtx: Context
  methods: WeakMap<Function, any>
}

// `ctx` may be a shadow, i.e. a pair of:
// - def site: where the accessing code was defined, governs service resolution
// - use site: where the service is consumed, governs intercept, isolate and effects
function createTraceable(ctx: Context, value: any, tracker: Tracker) {
  let byCtx = traceableCache.get(value)
  if (byCtx) {
    const existing = byCtx.get(ctx)
    if (existing !== undefined) return existing
  } else {
    byCtx = new WeakMap()
    traceableCache.set(value, byCtx)
  }

  const hasShadow = Object.hasOwn(ctx, symbols.shadow)
  const defSite = (hasShadow ? (ctx[symbols.shadow] as Context | undefined) : undefined) ?? ctx
  const useSite = hasShadow ? (Object.getPrototypeOf(ctx) as Context) : ctx
  const rawRoot = (useSite as unknown as Record<symbol, Context | undefined>)[symbols.original]
  const rawReflectProps = rawRoot?.reflect.props
  let cachedShadow: CachedShadowState | undefined
  const protoMethodCache = new Map<string, { holder: object; fn: Function }>()

  const readTargetPropValue = (target: any, propName: string) => {
    if (Object.hasOwn(target, propName)) return target[propName]
    return getPropertyDescriptor(target, propName)?.value
  }

  const resolveOnProxyOrShadow = (
    target: any,
    prop: string | symbol,
    receiver: any,
    isShadowReceiver: boolean,
  ): any => {
    if (prop === symbols.original) return target
    if (prop === symbols.caller) return defSite
    if (prop === tracker.property) {
      return isShadowReceiver && cachedShadow ? cachedShadow.shadowCtx : useSite
    }
    if (typeof prop === 'symbol') {
      return Reflect.get(target, prop, receiver)
    }
    if (tracker.associate) {
      const props = rawReflectProps ?? useSite.reflect.props
      if (props[`${tracker.associate}.${prop}`]) {
        return Reflect.get(ctx, `${tracker.associate}.${prop}`, withProp(ctx, symbols.receiver, receiver))
      }
    }
    // Fast own data property read (e.g. `this.counter` inside a Service method!)
    if (Object.hasOwn(target, prop)) {
      const ownDesc = Object.getOwnPropertyDescriptor(target, prop)
      if (ownDesc && 'value' in ownDesc) {
        const innerValue = ownDesc.value
        if (!isObject(innerValue)) return innerValue
        const innerTracker = (innerValue as Record<symbol, any>)[symbols.tracker]
        if (innerTracker) return createTraceable(useSite, innerValue, innerTracker)
        if (!tracker.noShadow && typeof innerValue === 'function') {
          const proxyShadow = getProxyShadow(target)
          if (cachedShadow && proxyShadow === cachedShadow.shadow) {
            let fn = cachedShadow.methods.get(innerValue)
            if (!fn) {
              fn = createShadowMethod(useSite, innerValue, proxy, proxyShadow)
              cachedShadow.methods.set(innerValue, fn)
            }
            return fn
          }
          return createShadowMethod(useSite, innerValue, receiver, proxyShadow)
        }
        return innerValue
      }
    } else {
      const cachedProto = protoMethodCache.get(prop)
      if (cachedProto && cachedProto.holder === Object.getPrototypeOf(target) && cachedProto.fn === target[prop]) {
        const innerFn = cachedProto.fn
        if (!tracker.noShadow) {
          const proxyShadow = getProxyShadow(target)
          if (cachedShadow && proxyShadow === cachedShadow.shadow) {
            let wrapped = cachedShadow.methods.get(innerFn)
            if (!wrapped) {
              wrapped = createShadowMethod(useSite, innerFn, proxy, proxyShadow)
              cachedShadow.methods.set(innerFn, wrapped)
            }
            return wrapped
          }
          return createShadowMethod(useSite, innerFn, proxy, proxyShadow)
        }
        return innerFn
      }
    }

    let shadow: any, innerValue: any
    const desc = getPropertyDescriptor(target, prop)
    if (desc && 'value' in desc) {
      innerValue = desc.value
      if (!Object.hasOwn(target, prop) && typeof innerValue === 'function' && !innerValue[symbols.tracker]) {
        const proto = Object.getPrototypeOf(target)
        if (proto && Object.hasOwn(proto, prop)) {
          protoMethodCache.set(prop, { holder: proto, fn: innerValue })
        }
      }
    } else {
      shadow = isShadowReceiver ? receiver : getProxyShadow(target)
      innerValue = Reflect.get(target, prop, shadow)
    }
    const innerTracker = innerValue?.[symbols.tracker]
    if (innerTracker) {
      return createTraceable(useSite, innerValue, innerTracker)
    } else if (!tracker.noShadow && typeof innerValue === 'function') {
      const proxyShadow = shadow ?? getProxyShadow(target)
      if (cachedShadow && proxyShadow === cachedShadow.shadow) {
        let fn = cachedShadow.methods.get(innerValue)
        if (!fn) {
          fn = createShadowMethod(useSite, innerValue, proxy, proxyShadow)
          cachedShadow.methods.set(innerValue, fn)
        }
        return fn
      }
      return createShadowMethod(useSite, innerValue, receiver, proxyShadow)
    } else {
      return innerValue
    }
  }

  const getProxyShadow = (target: any): any => {
    const propName = tracker.property
    if (!propName) return proxy
    const currentVal = readTargetPropValue(target, propName)
    if (!currentVal) return proxy
    if (cachedShadow && cachedShadow.propValue === currentVal) {
      return cachedShadow.shadow
    }
    const def = (Object.hasOwn(currentVal, symbols.shadow) ? currentVal[symbols.shadow] : undefined) ?? currentVal
    const shadowCtx = useSite.extend({ [symbols.shadow]: def })
    const shadowProxy = new Proxy(target, {
      get: (t, p, rec): any => {
        if (rec === shadowProxy) return resolveOnProxyOrShadow(t, p, shadowProxy, true)
        if (p === propName) return shadowCtx
        return Reflect.get(proxy, p, rec)
      },
      set: (t, p, val, rec): boolean => {
        if (p === symbols.original || p === symbols.caller || p === propName) return false
        if (typeof p === 'symbol') return Reflect.set(t, p, val, rec)
        if (tracker.associate) {
          const props = rawReflectProps ?? useSite.reflect.props
          if (props[`${tracker.associate}.${p}`]) {
            return Reflect.set(ctx, `${tracker.associate}.${p}`, val, withProp(ctx, symbols.receiver, rec))
          }
        }
        if (rec === shadowProxy && Object.hasOwn(t, p)) {
          t[p] = val
          return true
        }
        return Reflect.set(t, p, val, rec)
      },
      apply: (t, thisArg, args) => applyTraceable(shadowProxy, t, thisArg, args),
    })
    cachedShadow = { propValue: currentVal, shadow: shadowProxy, shadowCtx, methods: new WeakMap() }
    return shadowProxy
  }

  const proxy: any = new Proxy(value, {
    get: (target, prop, receiver): any => {
      if (receiver === proxy) return resolveOnProxyOrShadow(target, prop, proxy, false)
      if (prop === symbols.original) return target
      if (prop === symbols.caller) return defSite
      if (prop === tracker.property) return useSite
      if (typeof prop === 'symbol') {
        return Reflect.get(target, prop, receiver)
      }
      if (tracker.associate) {
        const props = rawReflectProps ?? useSite.reflect.props
        if (props[`${tracker.associate}.${prop}`]) {
          return Reflect.get(ctx, `${tracker.associate}.${prop}`, withProp(ctx, symbols.receiver, receiver))
        }
      }
      let shadow: any, innerValue: any
      const desc = getPropertyDescriptor(target, prop)
      if (desc && 'value' in desc) {
        innerValue = desc.value
      } else {
        shadow = createShadow(useSite, target, tracker.property, receiver)
        innerValue = Reflect.get(target, prop, shadow)
      }
      const innerTracker = innerValue?.[symbols.tracker]
      if (innerTracker) {
        return createTraceable(useSite, innerValue, innerTracker)
      } else if (!tracker.noShadow && typeof innerValue === 'function') {
        shadow ??= createShadow(useSite, target, tracker.property, receiver)
        return createShadowMethod(useSite, innerValue, receiver, shadow)
      } else {
        return innerValue
      }
    },
    set: (target, prop, val, receiver): boolean => {
      if (prop === symbols.original) return false
      if (prop === symbols.caller) return false
      if (prop === tracker.property) return false
      if (typeof prop === 'symbol') {
        return Reflect.set(target, prop, val, receiver)
      }
      if (tracker.associate) {
        const props = rawReflectProps ?? useSite.reflect.props
        if (props[`${tracker.associate}.${prop}`]) {
          return Reflect.set(ctx, `${tracker.associate}.${prop}`, val, withProp(ctx, symbols.receiver, receiver))
        }
      }
      if (receiver === proxy) {
        const shadow = getProxyShadow(target)
        return Reflect.set(target, prop, val, shadow)
      }
      const shadow = createShadow(useSite, target, tracker.property, receiver)
      return Reflect.set(target, prop, val, shadow)
    },
    apply: (target, thisArg, args) => {
      const receiver = tracker.noShadow ? proxy : getProxyShadow(target)
      return applyTraceable(receiver, target, thisArg, args)
    },
  })
  byCtx.set(ctx, proxy)
  return proxy
}

function applyTraceable(proxy: any, value: any, thisArg: any, args: any[]) {
  if (!value[symbols.invoke]) return Reflect.apply(value, thisArg, args)
  return value[symbols.invoke].apply(proxy, args)
}

/** Create a callable service object that dispatches through `symbols.invoke`. */
export function createCallable(name: string, proto: {}, tracker: Tracker) {
  const self = function (this: unknown, ...args: any[]) {
    const proxy = createTraceable((self as { ctx?: Context }).ctx!, self, tracker)
    return Reflect.apply(proxy, this, args)
  }
  defineProperty(self, 'name', name)
  return Object.setPrototypeOf(self, proto)
}

interface StackInfo {
  offset: number
  error: Error
}

function handleError(info: StackInfo, reason: any, getOuterStack: () => string[]): never {
  const innerLines = info.error.stack!.split('\n')

  // malformed error
  if (typeof reason?.stack !== 'string') {
    const outerError = new Error(reason)
    const lines = outerError.stack!.split('\n')
    lines.splice(1, Infinity, ...getOuterStack())
    outerError.stack = lines.join('\n')
    throw outerError
  }

  // long stack trace
  const lines: string[] = reason.stack.split('\n')
  const innerFrame = innerLines[2]
  let index = innerFrame === undefined ? -1 : lines.indexOf(innerFrame)
  if (index === -1) throw reason

  index -= info.offset
  while (index > 0) {
    const prev = lines[index - 1]
    if (prev === undefined || !prev.endsWith(' (<anonymous>)')) break
    index -= 1
  }
  lines.splice(index, Infinity, ...getOuterStack())
  reason.stack = lines.join('\n')
  throw reason
}

/** Run a callback and splice outer call-site frames into thrown async errors. */
export function composeError<T>(callback: (info: StackInfo) => T, getOuterStack = buildOuterStack()): T {
  const info: StackInfo = { offset: 1, error: new Error() }

  try {
    const result: any = callback(info)
    if (isObject(result) && 'then' in result) {
      return (result as any).then(undefined, (reason: any) => handleError(info, reason, getOuterStack)) as T
    } else {
      return result
    }
  } catch (reason: any) {
    handleError(info, reason, getOuterStack)
  }
}

/** Capture a lazy stack-frame supplier for later error composition. */
export function buildOuterStack(offset = 0) {
  const outerError = new Error()
  return () => outerError.stack!.split('\n').slice(3 + offset)
}

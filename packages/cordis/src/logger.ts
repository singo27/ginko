/**
 * Copyright (c) 2021-present Shigma
 *
 * MIT License. Vendored from cordisjs/cordis 4.x; see ../UPSTREAM.md.
 *
 * Lean logger (zero ANSI palettes). Hosts inject sinks via `ctx.logger.exporter()`.
 * `this.ctx.logger.error(err)` in fiber.ts must never throw.
 */
import { defineProperty, hyphenate } from './shim'
import { Context } from './context'
import { Fiber } from './fiber'
import { createCallable, joinPrototype, symbols, type Tracker } from './utils'

export type LoggerType = 'error' | 'info' | 'warn' | 'debug'
export const enum LoggerLevel {
  ERROR = 0,
  WARN = 1,
  INFO = 2,
  DEBUG = 3,
}
export interface Message {
  sn: number
  ts: number
  name: string
  type: LoggerType
  level: number
  args: any[]
  fiber?: WeakRef<Fiber>
}
export interface Exporter {
  levels?: Record<string, number>
  export(message: Message): void
}
export interface Logger {
  name: string
  level?: number
  meta?: Partial<Message>
  error: (...args: any[]) => void
  info: (...args: any[]) => void
  warn: (...args: any[]) => void
  debug: (...args: any[]) => void
}

export class Logger {
  name!: string
  level?: number
  meta?: Partial<Message>
  error!: Logger['error']
  info!: Logger['info']
  warn!: Logger['warn']
  debug!: Logger['debug']

  constructor(
    options: Pick<Logger, 'name' | 'level' | 'meta'>,
    private service: LoggerService,
  ) {
    Object.assign(this, options)
    const metaKeys = options.meta ? Object.keys(options.meta) : []
    const simpleFiberOnly = metaKeys.length === 1 && metaKeys[0] === 'fiber'
    const metaFiber = simpleFiberOnly ? options.meta!.fiber : undefined
    const emitSimple = (type: LoggerType, level: number, args: any[]) => {
      const list = this.service._getExporterList()
      const expLen = list.length
      if (expLen === 0) {
        ++this.service._snMessage
        return
      }
      const sn = ++this.service._snMessage
      const ts = Date.now()
      let message: Message | undefined
      for (let i = 0; i < expLen; i++) {
        const exporter = list[i]!
        const target = exporter.levels?.[this.name] ?? exporter.levels?.default ?? this.level ?? LoggerLevel.INFO
        if (target < level) continue
        if (message === undefined) {
          if (simpleFiberOnly) {
            message = { sn, ts, type, level, name: this.name, fiber: metaFiber, args }
          } else if (this.meta) {
            message = { sn, ts, type, level, name: this.name, ...this.meta, args }
          } else {
            message = { sn, ts, type, level, name: this.name, args }
          }
        }
        exporter.export(message)
      }
    }
    const emitWithVisited = (type: LoggerType, level: number, args: any[], visited: WeakSet<object>) => {
      const first = args[0]
      if (args.length === 1 && first instanceof Error) {
        if (visited.has(first)) return
        visited.add(first)
        if (first.cause) {
          if (typeof first.cause !== 'object' || first.cause === null || !visited.has(first.cause)) {
            emitWithVisited(type, level, [first.cause], visited)
          }
        } else if (Array.isArray((first as Error & { errors?: unknown }).errors)) {
          let emittedChild = false
          for (const err of (first as Error & { errors: unknown[] }).errors) {
            if (typeof err !== 'object' || err === null || !visited.has(err)) {
              emittedChild = true
              emitWithVisited(type, level, [err], visited)
            }
          }
          if (emittedChild) return
        }
      }
      emitSimple(type, level, args)
    }
    const make =
      (type: LoggerType, level: number) =>
      (...args: any[]) => {
        try {
          if (args.length === 1 && typeof args[0] === 'object' && args[0] instanceof Error) {
            emitWithVisited(type, level, args, new WeakSet<object>())
          } else {
            emitSimple(type, level, args)
          }
        } catch {
          /* logger itself must never throw */
        }
      }
    this.error = make('error', LoggerLevel.ERROR)
    this.info = make('info', LoggerLevel.INFO)
    this.warn = make('warn', LoggerLevel.WARN)
    this.debug = make('debug', LoggerLevel.DEBUG)
  }
}

export interface LoggerService {
  (name?: string): Logger
  error: (...args: any[]) => void
  info: (...args: any[]) => void
  warn: (...args: any[]) => void
  debug: (...args: any[]) => void
}

export class LoggerService {
  bufferSize = 1000
  declare buffer: Message[]
  ctx!: Context
  _snMessage = 0
  _snExporter = 0
  exporters = new Map<number, Exporter>()
  private _exporterCache: Exporter[] | null = null
  private _exporterCacheSize = -1
  _ring: (Message | undefined)[] = []
  _ringHead = 0
  _ringLen = 0
  _ringCap = 0
  _materialized: Message[] | null = []

  constructor(ctx: Context) {
    const tracker: Tracker = { property: 'ctx', noShadow: true }
    const self = createCallable(
      'logger',
      joinPrototype(Object.getPrototypeOf(this), Function.prototype),
      tracker,
    ) as unknown as LoggerService
    Object.assign(self, this)
    self.ctx = ctx
    defineProperty(self, symbols.tracker, tracker)
    Object.defineProperty(self, 'buffer', {
      enumerable: true,
      configurable: true,
      get() {
        if (self._materialized !== null) return self._materialized
        const out = new Array<Message>(self._ringLen)
        const cap = self._ringCap
        let idx = self._ringHead
        for (let i = 0; i < self._ringLen; i++) {
          out[i] = self._ring[idx]!
          idx += 1
          if (idx === cap) idx = 0
        }
        self._materialized = out
        return out
      },
      set(next: Message[]) {
        self._ring = next.slice()
        self._ringHead = 0
        self._ringLen = self._ring.length
        self._ringCap = self._ring.length
        self._materialized = next
      },
    })
    self.exporter({
      export: (message) => {
        const cap = Math.max(0, self.bufferSize | 0)
        if (cap === 0) {
          if (self._ringLen > 0) {
            self._ring = []
            self._ringHead = 0
            self._ringLen = 0
            self._ringCap = 0
          }
          self._materialized = []
          return
        }
        if (self._ringCap !== cap) {
          const prev = self.buffer
          const keep = prev.length >= cap ? prev.slice(prev.length - (cap - 1)) : prev
          self._ring = new Array<Message | undefined>(cap)
          for (let i = 0; i < keep.length; i++) self._ring[i] = keep[i]
          self._ringHead = 0
          self._ringLen = keep.length
          self._ringCap = cap
        }
        if (self._ringLen < cap) {
          let tail = self._ringHead + self._ringLen
          if (tail >= cap) tail -= cap
          self._ring[tail] = message
          self._ringLen += 1
        } else {
          self._ring[self._ringHead] = message
          self._ringHead += 1
          if (self._ringHead === cap) self._ringHead = 0
        }
        self._materialized = null
      },
    })
    return self
  }

  _getExporterList(): Exporter[] {
    if (this._exporterCache !== null && this._exporterCacheSize === this.exporters.size) {
      return this._exporterCache
    }
    const list = [...this.exporters.values()]
    this._exporterCache = list
    this._exporterCacheSize = list.length
    return list
  }

  exporter(exporter: Exporter) {
    const useCtx = this.ctx
    const raw = ((this as unknown as Record<symbol, LoggerService | undefined>)[symbols.original] ??
      this) as LoggerService
    return useCtx.fiber._syncDisposer(() => {
      const id = ++raw._snExporter
      raw.exporters.set(id, exporter)
      raw._exporterCache = null
      return () => {
        raw.exporters.delete(id)
        raw._exporterCache = null
      }
    }, 'ctx.logger.exporter()')
  }

  [symbols.invoke](name?: string): Logger {
    const caller = (this as unknown as Record<symbol, Context | undefined>)[symbols.caller]
    const fiber = (caller ?? this.ctx).fiber
    return new Logger({ name: name ?? hyphenate(fiber.name), meta: { fiber: new WeakRef(fiber) } }, this)
  }

  static {
    for (const type of ['error', 'info', 'warn', 'debug'] as const) {
      ;(LoggerService.prototype as unknown as Record<string, unknown>)[type] = function (
        this: LoggerService,
        ...args: any[]
      ) {
        try {
          return (this as LoggerService)()[type](...args)
        } catch {
          /* logger itself must never throw */
        }
      }
    }
  }
}

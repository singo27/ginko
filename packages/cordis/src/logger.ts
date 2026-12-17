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

function neverThrow(fn: () => void) {
  try {
    fn()
  } catch {
    /* logger itself must never throw */
  }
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
      const sn = ++this.service._snMessage
      const ts = Date.now()
      for (const exporter of this.service.exporters.values()) {
        const target = exporter.levels?.[this.name] ?? exporter.levels?.default ?? this.level ?? LoggerLevel.INFO
        if (target < level) continue
        exporter.export({ sn, ts, type, level, name: this.name, ...this.meta, args })
      }
    }
    const make =
      (type: LoggerType, level: number) =>
      (...args: any[]) =>
        neverThrow(() => {
          emitWithVisited(type, level, args, new WeakSet<object>())
        })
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
  buffer: Message[] = []
  ctx!: Context
  _snMessage = 0
  _snExporter = 0
  exporters = new Map<number, Exporter>()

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
    self.exporter({
      export: (message) => {
        self.buffer.push(message)
        const overflow = self.buffer.length - self.bufferSize
        if (overflow === 1) self.buffer.shift()
        else if (overflow > 1) self.buffer.splice(0, overflow)
      },
    })
    return self
  }

  exporter(exporter: Exporter) {
    return this.ctx.effect(() => {
      const id = ++this._snExporter
      this.exporters.set(id, exporter)
      return () => this.exporters.delete(id)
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

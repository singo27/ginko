/**
 * 壳层高频纯 UI / 几何 / 指针 / 拖拽 / omnibox / 原生右键菜单轻量 IPC 路由器（`ctx.shellUi`）。
 *
 * 纪律：
 * - 绕过 `ControlGate` / `AuditLog` / JSON-Schema 编译器 / ALS 分配，直接分发 60fps 交互帧；
 * - 两层安全护栏：调用来源必须匹配 `windowManager.viewBindingFor(event.sender.id)`，
 *   且必须通过 `isShellUiAllowedForViewKind(viewKind, op)` 白名单。
 */
import { GinkoError } from '@ginko/browser-core'
import {
  isShellUiAllowedForViewKind,
  type InvokeResult,
  type ShellUiCommandName,
  type ViewKind,
} from '@ginko/desktop-contracts'
import type { HostContainer } from './container'
import type { ShellUiHandler, ShellUiInvocation, ShellUiService } from './types'

export type { ShellUiHandler, ShellUiInvocation, ShellUiService }

type AnyShellUiHandler = (input: unknown, invocation: ShellUiInvocation) => unknown | Promise<unknown>

export class ShellUiRouterService implements ShellUiService {
  private readonly handlers = new Map<string, AnyShellUiHandler>()

  constructor(private readonly rootCtx: HostContainer) {}

  bindFor(scopeCtx: HostContainer): ShellUiService {
    return {
      handle: <C extends ShellUiCommandName>(op: C, handler: ShellUiHandler<C>) =>
        scopeCtx.effect(() => {
          const prev = this.handlers.get(op)
          this.handlers.set(op, handler as AnyShellUiHandler)
          return () => {
            if (this.handlers.get(op) === (handler as AnyShellUiHandler)) {
              if (prev !== undefined) this.handlers.set(op, prev)
              else this.handlers.delete(op)
            }
          }
        }, `ctx.shellUi.handle(${op})`),
      isHandled: (op) => this.isHandled(op),
      dispatch: (op, rawInput, windowId, viewKind) => this.dispatch(op, rawInput, windowId, viewKind),
    }
  }

  handle<C extends ShellUiCommandName>(op: C, handler: ShellUiHandler<C>): () => void {
    return this.bindFor(this.rootCtx).handle(op, handler)
  }

  isHandled(op: string): boolean {
    return this.handlers.has(op)
  }

  async dispatch(op: string, rawInput: unknown, windowId: string, viewKind: ViewKind): Promise<InvokeResult<unknown>> {
    if (!isShellUiAllowedForViewKind(viewKind, op)) {
      return {
        ok: false,
        error: {
          code: 'GRANT_DENIED',
          message: `视图 ${viewKind} 不允许调用 shell-ui 操作 ${op}`,
          retryable: false,
          nextAction: '使用具备该能力的视图',
          details: { viewKind, op },
        },
      }
    }
    const handler = this.handlers.get(op)
    if (handler === undefined) {
      return {
        ok: false,
        error: {
          code: 'STAGE_UNAVAILABLE',
          message: `shell-ui 操作未绑定：${op}`,
          retryable: false,
          nextAction: '检查宿主插件装配',
          details: { op },
        },
      }
    }
    const input = rawInput !== null && typeof rawInput === 'object' ? rawInput : {}
    try {
      const data = await handler(input, { windowId, viewKind })
      return { ok: true, data }
    } catch (error) {
      if (error instanceof GinkoError) {
        return { ok: false, error: error.toPayload() }
      }
      return {
        ok: false,
        error: {
          code: 'INTERNAL',
          message: error instanceof Error ? error.message : String(error),
          retryable: false,
          nextAction: 'retry',
        },
      }
    }
  }
}

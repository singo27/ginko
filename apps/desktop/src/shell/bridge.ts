/**
 * 壳层与 preload 桥的访问层：把 `window.ginko` 收敛成唯一入口，统一业务能力与轻量 shell-ui 调用。
 *
 * 纪律：壳层不允许 import electron / node:*（I9）。
 */
import type {
  CommandInput,
  CommandName,
  CommandOutput,
  InvokeResult,
  ShellBridge,
  ShellUiCommandName,
  ShellUiInput,
  ShellUiOutput,
} from '@ginko/desktop-contracts'

let bridgeRef: ShellBridge | null = null

/** 取 preload 注入的桥；不存在说明 preload 未加载（构建/接线错误，直接抛错暴露）。 */
export function getBridge(): ShellBridge {
  if (bridgeRef !== null) return bridgeRef
  const injected = (globalThis as { ginko?: ShellBridge }).ginko
  if (injected === undefined) {
    throw new Error('Ginko shell bridge 未注入：请检查 preload 是否正确加载')
  }
  bridgeRef = injected
  return bridgeRef
}

/** 调用一个业务能力（走 ControlGate）。 */
export function invokeCapability<C extends CommandName>(
  channel: C,
  payload: CommandInput<C>,
): Promise<InvokeResult<CommandOutput<C>>> {
  return getBridge().invoke(channel, payload)
}

/** 调用高频纯 UI / 几何 / 拖拽 / omnibox / 右键菜单操作（走轻量 shell-ipc，绕过 ControlGate）。 */
export function invokeShellUi<C extends ShellUiCommandName>(
  op: C,
  payload: ShellUiInput<C>,
): Promise<InvokeResult<ShellUiOutput<C>>> {
  const bridge = getBridge()
  if (typeof bridge.shellUi === 'function') {
    return bridge.shellUi(op, payload)
  }
  return (bridge.invoke as unknown as (c: string, p: unknown) => Promise<InvokeResult<ShellUiOutput<C>>>)(op, payload)
}

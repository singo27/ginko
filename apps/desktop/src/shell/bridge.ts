/**
 * 壳层与 preload 桥的访问层：把 `window.ginko` 收敛成唯一入口，统一错误提示与能力调用。
 *
 * 纪律：壳层不允许 import electron / node:*（I9）；任何业务动作必须对应能力注册表中的一项。
 */
import type { CommandInput, CommandName, CommandOutput, InvokeResult, ShellBridge } from '@ginko/desktop-contracts'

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

/** 调用一个能力（已统一信封，调用方自行决定是否提示错误）。 */
export function invokeCapability<C extends CommandName>(
  channel: C,
  payload: CommandInput<C>,
): Promise<InvokeResult<CommandOutput<C>>> {
  return getBridge().invoke(channel, payload)
}

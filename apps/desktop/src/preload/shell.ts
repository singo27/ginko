/**
 * 壳层 preload：唯一的 renderer ↔ main 桥。
 *
 * 纪律（invariants I9 / I13）：
 * - 只暴露 `invoke` 窄通道 + `hello` / `onOutbound` 单出站流；
 * - `viewKind` 来自 `webPreferences.additionalArguments`，不信任 URL query；
 * - 第一层按 `viewKind` 白名单过滤 invoke，第二层由 ControlGate 强制。
 */
import { contextBridge, ipcRenderer } from 'electron'
import {
  IPC_HELLO_CHANNEL,
  IPC_INVOKE_CHANNEL,
  IPC_OUTBOUND_CHANNEL,
  isCapabilityAllowedForViewKind,
  parseViewKindArg,
  type HelloPayload,
  type Outbound,
  type ShellBridge,
} from '@ginko/desktop-contracts'

const viewKind = parseViewKindArg(process.argv)

const denied = (capabilityId: string) =>
  ({
    ok: false as const,
    error: {
      code: 'GRANT_DENIED',
      message: `视图 ${viewKind} 不允许调用 ${capabilityId}`,
      retryable: false,
      nextAction: '使用具备该能力的视图',
      details: { viewKind, capabilityId },
    },
  }) as Awaited<ReturnType<ShellBridge['invoke']>>

const bridge: ShellBridge = {
  viewKind,
  invoke: (channel, payload) => {
    if (!isCapabilityAllowedForViewKind(viewKind, channel)) {
      return Promise.resolve(denied(channel))
    }
    return ipcRenderer.invoke(IPC_INVOKE_CHANNEL, channel, payload) as Promise<
      Awaited<ReturnType<ShellBridge['invoke']>>
    >
  },
  hello: (payload?: HelloPayload) => {
    ipcRenderer.send(IPC_HELLO_CHANNEL, payload ?? { viewKind })
  },
  onOutbound: (listener) => {
    const handler = (_event: Electron.IpcRendererEvent, outbound: Outbound): void => {
      listener(outbound)
    }
    ipcRenderer.on(IPC_OUTBOUND_CHANNEL, handler)
    return () => ipcRenderer.removeListener(IPC_OUTBOUND_CHANNEL, handler)
  },
}

if (process.contextIsolated) {
  contextBridge.exposeInMainWorld('ginko', bridge)
} else {
  throw new Error('Ginko shell requires contextIsolation = true')
}

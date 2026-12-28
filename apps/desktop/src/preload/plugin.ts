/**
 * `ginko-pkg://` 插件视图沙箱窄桥（`dist/electron/plugin-preload.cjs`）。
 *
 * 纪律（`docs/decisions/0033`、`.oxlintrc.jsonc`、`depcruise`）：
 * - 只允许 `import ... from 'electron'` 与 `import ... from '@ginko/desktop-contracts'`（零 `node:*`、零其他包）；
 * - `packageId` 由主进程 `webPreferences.additionalArguments` 注入，主进程按 `event.sender.id` 权威反查。
 */
import { contextBridge, ipcRenderer } from 'electron'
import {
  IPC_PLUGIN_INVOKE_CHANNEL,
  IPC_PLUGIN_PICK_FILE_CHANNEL,
  IPC_PLUGIN_STATE_CHANNEL,
  IPC_PLUGIN_TOGGLE_INBOX_CHANNEL,
  parsePluginIdArg,
  type GinkoPluginBridge,
  type PluginFilePickOptions,
  type PluginFilePickResult,
  type PluginHostState,
  type PluginInvokeResult,
} from '@ginko/desktop-contracts'

const packageId = parsePluginIdArg(process.argv) ?? ''

const bridge: GinkoPluginBridge = {
  packageId,
  getHostState: () => ipcRenderer.invoke(IPC_PLUGIN_STATE_CHANNEL) as Promise<PluginHostState>,
  onHostState: (listener) => {
    const handler = (_event: Electron.IpcRendererEvent, state: PluginHostState): void => {
      listener(state)
    }
    ipcRenderer.on(IPC_PLUGIN_STATE_CHANNEL, handler)
    return () => {
      ipcRenderer.removeListener(IPC_PLUGIN_STATE_CHANNEL, handler)
    }
  },
  invoke: <T = unknown>(capability: string, input?: Record<string, unknown>) =>
    ipcRenderer.invoke(IPC_PLUGIN_INVOKE_CHANNEL, capability, input ?? {}) as Promise<PluginInvokeResult<T>>,
  pickFile: (options?: PluginFilePickOptions) =>
    ipcRenderer.invoke(IPC_PLUGIN_PICK_FILE_CHANNEL, options ?? {}) as Promise<PluginFilePickResult>,
  toggleInbox: () => ipcRenderer.invoke(IPC_PLUGIN_TOGGLE_INBOX_CHANNEL) as Promise<void>,
}

if (process.contextIsolated) {
  contextBridge.exposeInMainWorld('ginkoPlugin', bridge)
} else {
  throw new Error('Ginko plugin view requires contextIsolation = true')
}

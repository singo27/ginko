/**
 * `ginko-pkg://` 插件视图窄桥契约：单一真源位于 `@ginko/plugin-sdk`，内部桌面契约按需重导出。
 */
export {
  IPC_PLUGIN_INVOKE_CHANNEL,
  IPC_PLUGIN_PICK_FILE_CHANNEL,
  IPC_PLUGIN_STATE_CHANNEL,
  IPC_PLUGIN_TOGGLE_INBOX_CHANNEL,
  PLUGIN_ID_ARG_PREFIX,
  parsePluginIdArg,
  type ExtensionPackageRuntimeView,
  type GinkoPluginBridge,
  type PluginFilePickOptions,
  type PluginFilePickResult,
  type PluginHostSessionView,
  type PluginHostState,
  type PluginInvokeResult,
} from '@ginko/plugin-sdk'

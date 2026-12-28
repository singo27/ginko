import { describe, expect, it } from 'vitest'

import {
  IPC_PLUGIN_INVOKE_CHANNEL,
  IPC_PLUGIN_PICK_FILE_CHANNEL,
  IPC_PLUGIN_STATE_CHANNEL,
  IPC_PLUGIN_TOGGLE_INBOX_CHANNEL,
  PLATFORM_DOWNLOAD_MAX_BYTES,
  PLUGIN_ID_ARG_PREFIX,
  parsePluginIdArg,
} from '../src'

describe('plugin-bridge contracts & parsePluginIdArg', () => {
  it('导出 ginko-pkg:// 插件视图窄桥 IPC 通道与参数前缀常量', () => {
    expect(IPC_PLUGIN_INVOKE_CHANNEL).toBe('ginko:pkg-invoke')
    expect(IPC_PLUGIN_STATE_CHANNEL).toBe('ginko:pkg-state')
    expect(IPC_PLUGIN_PICK_FILE_CHANNEL).toBe('ginko:pkg-pick-file')
    expect(IPC_PLUGIN_TOGGLE_INBOX_CHANNEL).toBe('ginko:pkg-toggle-inbox')
    expect(PLUGIN_ID_ARG_PREFIX).toBe('--ginko-plugin-id=')
    expect(PLATFORM_DOWNLOAD_MAX_BYTES).toBe(512 * 1024 * 1024)
  })

  it('parsePluginIdArg 提取合法非空包 ID，空串或未携带时返回 null', () => {
    expect(parsePluginIdArg(['--foo', '--ginko-plugin-id=alpha-commerce', '--bar'])).toBe('alpha-commerce')
    expect(parsePluginIdArg(['--ginko-plugin-id=  alpha-commerce  '])).toBe('alpha-commerce')
    expect(parsePluginIdArg(['--ginko-plugin-id='])).toBeNull()
    expect(parsePluginIdArg(['--ginko-plugin-id=   '])).toBeNull()
    expect(parsePluginIdArg(['--ginko-view-kind=chrome'])).toBeNull()
  })
})

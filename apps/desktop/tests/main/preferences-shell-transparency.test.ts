/**
 * 壳层毛玻璃透明度偏好（shellTransparency）主进程持久化与入参校验单测。
 */
import { describe, expect, it, vi } from 'vitest'
import { Context } from '../../src/main/bedrock/api'
import { GinkoError } from '@ginko/browser-core'
import { DEFAULT_SHELL_TRANSPARENCY, type ShellPreferences } from '@ginko/desktop-contracts'

vi.mock('electron', () => ({
  app: {
    isDefaultProtocolClient: () => false,
    setAsDefaultProtocolClient: () => true,
    removeAsDefaultProtocolClient: () => true,
  },
  nativeTheme: {
    on: () => {},
    off: () => {},
  },
}))

import { DEFAULT_PREFERENCES } from '../../src/main/bedrock/tab-summary'
import { preferencesPlugin } from '../../src/main/plugins/preferences'

describe('preferencesPlugin.shellTransparency', () => {
  it('默认返回 low，settings_update 持久化合法档位并拒绝非法值', async () => {
    const settings = new Map<string, unknown>()
    const handlers = new Map<string, (input: unknown) => unknown>()
    let broadcasts = 0
    const audits: unknown[] = []

    const readPreferences = (): ShellPreferences => {
      const raw = settings.get('preferences')
      return {
        ...DEFAULT_PREFERENCES,
        ...(typeof raw === 'object' && raw !== null ? (raw as Partial<ShellPreferences>) : {}),
      }
    }

    const ctx = new Context().extend({
      core: {
        store: {
          getSetting: (key: string) => settings.get(key),
          setSetting: (key: string, value: unknown) => settings.set(key, value),
        },
        clock: { now: () => 1_700_000_000_000 },
        onAudit: (entry: unknown) => audits.push(entry),
      },
      capabilities: {
        bind: (id: string, fn: (input: unknown) => unknown) => handlers.set(id, fn),
      },
      sessionHost: {
        tabs: {
          limitsSnapshot: {
            MAX_VISIBLE_TABS_PER_SESSION: 50,
            MAX_BACKGROUND_TABS_GLOBAL: 60,
          },
        },
      },
      windowManager: {
        windows: new Map(),
        uiScaleTimers: new Map(),
        applyThemeSource: () => undefined,
        broadcastAll: () => {
          broadcasts += 1
        },
      },
      projection: {
        storedThemePreference: () => DEFAULT_PREFERENCES.themePreference,
        contributeApp: () => undefined,
        getPreferences: readPreferences,
      },
    } as unknown as Partial<Context>)

    preferencesPlugin.apply(ctx, undefined)

    const getSettings = handlers.get('settings_get')!
    const updateSettings = handlers.get('settings_update')!

    expect((getSettings({}) as { shellTransparency: string }).shellTransparency).toBe(DEFAULT_SHELL_TRANSPARENCY)

    await updateSettings({ patch: { shellTransparency: 'opaque' } })
    expect((getSettings({}) as { shellTransparency: string }).shellTransparency).toBe('opaque')
    expect((settings.get('preferences') as ShellPreferences).shellTransparency).toBe('opaque')
    expect(broadcasts).toBe(1)

    await updateSettings({ patch: { shellTransparency: 'high' } })
    expect((getSettings({}) as { shellTransparency: string }).shellTransparency).toBe('high')
    expect(broadcasts).toBe(2)

    await expect(updateSettings({ patch: { shellTransparency: 'ultra' } })).rejects.toThrow(GinkoError)
    expect((getSettings({}) as { shellTransparency: string }).shellTransparency).toBe('high')
    expect(audits).toHaveLength(2)
  })
})

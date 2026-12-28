/**
 * 隐藏 Ginko 浏览器标识偏好（hideClientUserAgent）主进程持久化、校验与运行期会话 UA 重算单测。
 */
import { describe, expect, it, vi } from 'vitest'
import { Context } from '../../src/main/bedrock/api'
import { GinkoError } from '@ginko/browser-core'
import type { ShellPreferences } from '@ginko/desktop-contracts'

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

const NATIVE_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Ginko/0.3.0 Chrome/156.0.8078.100 Electron/45.3.3 Safari/537.36'
const STRIPPED_WITH_GINKO =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Ginko/0.3.0 Chrome/156.0.8078.100 Safari/537.36'
const STRIPPED_CLEAN =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.8078.100 Safari/537.36'

describe('preferencesPlugin.hideClientUserAgent', () => {
  it('默认关闭，切换时持久化并立即同步已挂载默认 UA 会话，不覆盖自定义 UA 会话', async () => {
    const settings = new Map<string, unknown>()
    const handlers = new Map<string, (input: unknown) => unknown>()
    let broadcasts = 0

    const defaultSesCalls: string[] = []
    const customSesCalls: string[] = []
    const defaultRuntimeCalls: string[] = []
    const customRuntimeCalls: string[] = []

    const sessionsMap = new Map<string, { id: string; userAgent?: string }>([
      ['ses_default', { id: 'ses_default' }],
      ['ses_custom', { id: 'ses_custom', userAgent: 'CustomUA/2.0' }],
    ])

    const electronSessions = new Map([
      ['ses_default', { setUserAgent: (ua: string) => defaultSesCalls.push(ua) }],
      ['ses_custom', { setUserAgent: (ua: string) => customSesCalls.push(ua) }],
    ])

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
        onAudit: () => undefined,
      },
      capabilities: {
        bind: (id: string, fn: (input: unknown) => unknown) => handlers.set(id, fn),
      },
      sessionHost: {
        sessions: {
          get: (id: string) => {
            const hit = sessionsMap.get(id)
            if (hit === undefined) throw new Error('missing session')
            return hit
          },
        },
        electronSessions,
        partitions: {
          getNativeUserAgent: () => NATIVE_UA,
        },
        sessionRuntime: {
          get: (id: string) => ({
            applyUserAgentForSession: (_sid: string, ua: string) => {
              if (id === 'ses_default') defaultRuntimeCalls.push(ua)
              else customRuntimeCalls.push(ua)
            },
          }),
        },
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

    expect((getSettings({}) as { hideClientUserAgent: boolean }).hideClientUserAgent).toBe(false)

    await updateSettings({ patch: { hideClientUserAgent: true } })
    expect((getSettings({}) as { hideClientUserAgent: boolean }).hideClientUserAgent).toBe(true)
    expect((settings.get('preferences') as ShellPreferences).hideClientUserAgent).toBe(true)
    expect(defaultSesCalls).toEqual([STRIPPED_CLEAN])
    expect(defaultRuntimeCalls).toEqual([STRIPPED_CLEAN])
    expect(customSesCalls).toEqual([])
    expect(customRuntimeCalls).toEqual([])
    expect(broadcasts).toBe(1)

    await updateSettings({ patch: { hideClientUserAgent: false } })
    expect((getSettings({}) as { hideClientUserAgent: boolean }).hideClientUserAgent).toBe(false)
    expect(defaultSesCalls).toEqual([STRIPPED_CLEAN, STRIPPED_WITH_GINKO])
    expect(defaultRuntimeCalls).toEqual([STRIPPED_CLEAN, STRIPPED_WITH_GINKO])
    expect(broadcasts).toBe(2)

    await expect(updateSettings({ patch: { hideClientUserAgent: 'yes' } })).rejects.toThrow(GinkoError)
    expect((getSettings({}) as { hideClientUserAgent: boolean }).hideClientUserAgent).toBe(false)
  })
})

/**
 * 0014 C WebRTC：非直连 webContents 设 disable_non_proxied_udp，直连恢复 default。
 */
import { describe, expect, it, vi } from 'vitest'
import { SessionTabRuntime } from '../../src/main/session-runtime/session-tab-runtime'
import { applyWebRtcPolicy, webRtcPolicyForProxyMode } from '../../src/main/session-runtime/tab-view-factory'
import type { SessionTabRuntimeDeps, TabViewEntry } from '../../src/main/session-runtime/types'

function fakeDeps(sessionId = 'ses_1'): SessionTabRuntimeDeps {
  return {
    sessionId,
    store: {} as never,
    clock: { now: () => 1 },
    sessions: {} as never,
    tabs: {} as never,
    clipboard: {} as never,
    getElectronSession: () => ({}) as Electron.Session,
    onChanged: () => undefined,
    openInOtherIdentity: () => undefined,
    openUrlInNewTab: () => undefined,
    onInternalLink: () => undefined,
    onTabActivated: () => undefined,
    onMirrorFrame: () => undefined,
    onControlledTabReady: () => undefined,
  }
}

function fakeEntry(sessionId: string, tabId: string, webContents: object): TabViewEntry {
  return {
    tabId,
    sessionId,
    owner: 'human',
    render: 'visible',
    view: { webContents } as never,
    osrWindow: null,
    needsHuman: null,
    needsHumanAt: null,
    url: 'about:blank',
    title: '',
    loading: false,
    crashed: false,
    audible: false,
    muted: false,
    pinned: false,
    zoomFactor: 1,
    faviconUrl: null,
    createdAt: 1,
  }
}

describe('WebRTC IP handling', () => {
  it('非直连 → disable_non_proxied_udp，直连 → default', () => {
    expect(webRtcPolicyForProxyMode('fixed_servers')).toBe('disable_non_proxied_udp')
    expect(webRtcPolicyForProxyMode('system')).toBe('disable_non_proxied_udp')
    expect(webRtcPolicyForProxyMode('direct')).toBe('default')
    const wc = { setWebRTCIPHandlingPolicy: vi.fn() }
    applyWebRtcPolicy(wc, 'system')
    expect(wc.setWebRTCIPHandlingPolicy).toHaveBeenCalledWith('disable_non_proxied_udp')
    applyWebRtcPolicy(wc, 'direct')
    expect(wc.setWebRTCIPHandlingPolicy).toHaveBeenCalledWith('default')
  })

  it('applyWebRtcForSession 遍历人的标签 / 客户端 / OSR fake webContents', () => {
    const deps = fakeDeps()
    const runtime = new SessionTabRuntime(deps)
    const human = { setWebRTCIPHandlingPolicy: vi.fn() }
    const osr = { setWebRTCIPHandlingPolicy: vi.fn() }
    runtime.rememberEntry(fakeEntry(deps.sessionId, 'tab_human', human))
    runtime.rememberEntry({
      ...fakeEntry(deps.sessionId, 'tab_osr', osr),
      owner: { clientId: 'cli_1' },
      render: 'background',
      view: null,
      osrWindow: { webContents: osr } as never,
    })
    runtime.applyWebRtcForSession(deps.sessionId, 'fixed_servers')
    expect(human.setWebRTCIPHandlingPolicy).toHaveBeenCalledWith('disable_non_proxied_udp')
    expect(osr.setWebRTCIPHandlingPolicy).toHaveBeenCalledWith('disable_non_proxied_udp')
    runtime.applyWebRtcForSession(deps.sessionId, 'direct')
    expect(human.setWebRTCIPHandlingPolicy).toHaveBeenCalledWith('default')
    expect(osr.setWebRTCIPHandlingPolicy).toHaveBeenCalledWith('default')
  })
})

/**
 * `bindHttpAuth` 插件接线单测：验证 `ginko:window/session-switched` 与 `ginko:tab/changed`
 * 在窗口切换身份或标签借出/受控时立即取消活跃 HTTP 认证浮层并释放回调（BR-AUTH1）。
 */
import { describe, expect, it, vi } from 'vitest'
import { Context } from '../../src/main/bedrock/api'
import { ManualClock } from '@ginko/browser-core'

const { loginListeners } = vi.hoisted(() => ({
  loginListeners: new Set<(...args: unknown[]) => void>(),
}))

vi.mock('electron', () => ({
  app: {
    on: (event: string, fn: (...args: unknown[]) => void) => {
      if (event === 'login') loginListeners.add(fn)
    },
    removeListener: (event: string, fn: (...args: unknown[]) => void) => {
      if (event === 'login') loginListeners.delete(fn)
    },
  },
}))

import { bindHttpAuth } from '../../src/main/plugins/window-ui/http-auth'
import { SurfaceManager } from '../../src/main/surface-model'

function setupWiring() {
  loginListeners.clear()
  const clock = new ManualClock(1_700_000_000_000)
  const surfaces = new SurfaceManager({ clock, onChanged: () => {} })
  const audits: Array<{ type: string; [key: string]: unknown }> = []

  type TabEntry = {
    tabId: string
    sessionId: string
    owner: 'human' | { clientId: string }
    lend?: { status: 'requested' | 'active' | 'suspended' | 'reclaiming' | 'returned' | 'expired' }
    webContentsId: number
  }

  const tabs: TabEntry[] = [
    { tabId: 'tab_1', sessionId: 'ses_1', owner: 'human', webContentsId: 501 },
    { tabId: 'tab_2', sessionId: 'ses_1', owner: 'human', webContentsId: 502 },
  ]
  let shownSessionId: string | null = 'ses_1'

  const ctx = new Context().extend({
    core: {
      clock,
      onAudit: (ev: { type: string; [key: string]: unknown }) => audits.push(ev),
    },
    capabilities: {
      bind: () => () => {},
    },
    windowManager: {
      surfaces,
      windowIdShowingSession: (sid: string) => (sid === shownSessionId ? 'win_1' : null),
      requireWindow: () => ({}),
    },
    sessionHost: {
      tabs: {
        listBySession: (sid: string) => tabs.filter((t) => t.sessionId === sid),
      },
      sessionRuntime: {
        allRuntimes: () => [
          {
            list: () => tabs,
            webContentsFor: (tabId: string) => {
              const found = tabs.find((t) => t.tabId === tabId)
              if (found === undefined) throw new Error('missing tab')
              return { id: found.webContentsId }
            },
          },
        ],
        findTab: () => null,
        get: () => null,
      },
      isControlledWebContents: (wcId: number) => {
        const found = tabs.find((t) => t.webContentsId === wcId)
        if (found === undefined) return false
        return found.owner !== 'human' || found.lend?.status === 'active' || found.lend?.status === 'reclaiming'
      },
    },
  } as unknown as Partial<Context>)

  bindHttpAuth(ctx)

  const emitLogin = (webContentsId: number, url: string, host: string, callback: ReturnType<typeof vi.fn>) => {
    const event = { preventDefault: vi.fn() }
    const wc = { id: webContentsId, once: vi.fn(), removeListener: vi.fn() }
    const details = { url }
    const authInfo = { isProxy: false, scheme: 'basic', host, port: 443, realm: 'Private' }
    for (const listener of [...loginListeners]) {
      listener(event, wc, details, authInfo, callback)
    }
    return event
  }

  return {
    ctx,
    surfaces,
    audits,
    tabs,
    setShownSession: (sid: string | null) => {
      shownSessionId = sid
    },
    emitLogin,
  }
}

describe('bindHttpAuth 宿主事件失效接线（BR-AUTH1）', () => {
  it('ginko:window/session-switched 立即取消原身份活跃 HTTP 认证浮层并释放回调', () => {
    const h = setupWiring()
    const cb = vi.fn()

    const ev = h.emitLogin(501, 'https://shop.example.com/secret', 'shop.example.com', cb)
    expect(ev.preventDefault).toHaveBeenCalledTimes(1)
    expect(h.surfaces.list('win_1')).toHaveLength(1)
    expect(h.surfaces.list('win_1')[0]?.content.key).toBe('http-auth')

    h.setShownSession('ses_2')
    h.ctx.emit('ginko:window/session-switched', 'win_1', 'ses_2')

    expect(cb).toHaveBeenCalledTimes(1)
    expect(cb).toHaveBeenCalledWith()
    expect(h.surfaces.list('win_1')).toHaveLength(0)
    expect(h.audits.some((a) => a.type === 'http_auth_cancelled' && a.reason === 'session_switched')).toBe(true)
  })

  it('ginko:tab/changed 在标签进入借出 active / reclaiming 或客户端接管态时立即失效该标签认证浮层', () => {
    const h = setupWiring()

    // 1. tab_1 被借出（lend.status = 'active'）
    const cb1 = vi.fn()
    h.emitLogin(501, 'https://a.example.com/login', 'a.example.com', cb1)
    expect(h.surfaces.list('win_1')).toHaveLength(1)

    // 未受控标签变更不误杀
    h.ctx.emit('ginko:tab/changed', 'ses_1')
    expect(cb1).not.toHaveBeenCalled()
    expect(h.surfaces.list('win_1')).toHaveLength(1)

    // 标记 tab_1 借出激活 -> 立即取消
    h.tabs[0]!.lend = { status: 'active' }
    h.ctx.emit('ginko:tab/changed', 'ses_1')
    expect(cb1).toHaveBeenCalledTimes(1)
    expect(cb1).toHaveBeenCalledWith()
    expect(h.surfaces.list('win_1')).toHaveLength(0)
    expect(
      h.audits.some((a) => a.type === 'http_auth_cancelled' && a.tabId === 'tab_1' && a.reason === 'controlled_tab'),
    ).toBe(true)

    // 2. tab_2 转为客户端拥有 -> 立即取消
    const cb2 = vi.fn()
    h.emitLogin(502, 'https://b.example.com/login', 'b.example.com', cb2)
    expect(h.surfaces.list('win_1')).toHaveLength(1)

    h.tabs[1]!.owner = { clientId: 'cli_agent' }
    h.ctx.emit('ginko:tab/changed', 'ses_1')
    expect(cb2).toHaveBeenCalledTimes(1)
    expect(cb2).toHaveBeenCalledWith()
    expect(h.surfaces.list('win_1')).toHaveLength(0)
  })

  it('ginko:proxy/profiles-changed 立即重置代理自动重试计数', () => {
    const h = setupWiring()
    ;(
      h.ctx as unknown as { proxyResolver: { lookupProxyCredential: () => { username: string; password: string } } }
    ).proxyResolver = {
      lookupProxyCredential: () => ({ username: 'px_u', password: 'px_p' }),
    }
    ;(h.ctx.sessionHost as unknown as { sessions: { get: (id: string) => { id: string } } }).sessions = {
      get: (id: string) => ({ id }),
    }
    h.tabs[0]!.owner = { clientId: 'cli_agent' }

    const emitProxyLogin = () => {
      const cb = vi.fn()
      const ev = { preventDefault: vi.fn() }
      const wc = { id: 501, once: vi.fn(), removeListener: vi.fn() }
      for (const listener of [...loginListeners]) {
        listener(
          ev,
          wc,
          { url: 'https://target.example.com' },
          { isProxy: true, scheme: 'basic', host: '127.0.0.1', port: 23456, realm: 'socks5' },
          cb,
        )
      }
      return cb
    }

    expect(emitProxyLogin()).toHaveBeenCalledWith('px_u', 'px_p')
    expect(emitProxyLogin()).toHaveBeenCalledWith('px_u', 'px_p')
    // 第 3 次到达防死循环上限 -> 拒绝
    expect(emitProxyLogin()).toHaveBeenCalledWith()

    // 代理配置变更（或 SOCKS5 loopback 重启）发事件后立即重置计数
    h.ctx.emit('ginko:proxy/profiles-changed')
    expect(emitProxyLogin()).toHaveBeenCalledWith('px_u', 'px_p')
  })
})

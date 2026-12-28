import { describe, expect, it, vi } from 'vitest'
import type { HttpAuthPromptProps } from '@ginko/desktop-contracts'
import { HttpAuthManager, type HttpAuthTarget } from '../../src/main/http-auth'
import { SurfaceManager } from '../../src/main/surface-model'

function createHarness(resolveTarget: (webContentsId: number) => HttpAuthTarget | null) {
  let now = 1_700_000_000_000
  const clock = {
    now: () => now,
    advance: (ms: number) => {
      now += ms
    },
  }
  const audits: Array<{ type: string; [key: string]: unknown }> = []
  const needsHuman: Array<{ tabId: string; reason: 'login' }> = []
  const surfaces = new SurfaceManager({ clock, onChanged: () => {} })
  const manager = new HttpAuthManager({
    clock,
    resolveTarget,
    openSurface: (windowId, props) =>
      surfaces.open(windowId, {
        band: 'modal',
        content: { key: 'http-auth', props },
        trust: 'untrusted',
        restore: 'reload',
        dismissal: { esc: true, outside: 'none', closeButton: true },
      }),
    closeSurface: (windowId, surfaceId) => {
      surfaces.close(windowId, surfaceId)
    },
    markNeedsHuman: (tabId, reason) => needsHuman.push({ tabId, reason }),
    onAudit: (event) => audits.push(event),
  })
  surfaces.onDidClose((surface) => {
    if (surface.content.key === 'http-auth') manager.onSurfaceClosed(surface.surfaceId)
  })
  return { clock, audits, needsHuman, surfaces, manager }
}

const HUMAN_TARGET: HttpAuthTarget = {
  tabId: 'tab_01',
  sessionId: 'ses_01',
  windowId: 'win_01',
  owner: 'human',
  controlled: false,
}

describe('HttpAuthManager', () => {
  it('人类未借出标签 401 打开 http-auth 模态，提交账密精确回调一次且审计零凭据', () => {
    const { surfaces, manager, audits } = createHarness(() => HUMAN_TARGET)
    const callback = vi.fn()

    manager.handleLogin({
      webContentsId: 101,
      url: 'http://192.0.2.10:8080/service/?token=secret',
      authInfo: {
        isProxy: false,
        scheme: 'basic',
        host: '192.0.2.10',
        port: 8080,
        realm: 'InternalAuth\n\tService\u0007',
      },
      callback,
    })

    const opened = surfaces.list('win_01')
    expect(opened).toHaveLength(1)
    expect(opened[0]?.content.key).toBe('http-auth')
    expect(opened[0]?.trust).toBe('untrusted')
    const props = opened[0]?.content.props as unknown as HttpAuthPromptProps
    expect(props.origin).toBe('http://192.0.2.10:8080')
    expect(props.url).toBe('http://192.0.2.10:8080/service/')
    expect(props.realm).toBe('InternalAuth Service')
    expect(props.insecure).toBe(true)
    expect(props.attempt).toBe(0)

    manager.submit('win_01', {
      challengeId: props.challengeId,
      action: 'submit',
      username: 'admin',
      password: 'super-secret-password',
    })

    expect(callback).toHaveBeenCalledTimes(1)
    expect(callback).toHaveBeenCalledWith('admin', 'super-secret-password')
    expect(surfaces.list('win_01')).toHaveLength(0)
    expect(audits).toEqual([
      { type: 'http_auth_submitted', tabId: 'tab_01', host: '192.0.2.10', port: 8080, isProxy: false },
    ])
    expect(JSON.stringify(audits)).not.toContain('admin')
    expect(JSON.stringify(audits)).not.toContain('super-secret-password')

    // 二次提交被 CAS 拦截，不会重复调 callback
    expect(() =>
      manager.submit('win_01', { challengeId: props.challengeId, action: 'submit', username: 'x', password: 'y' }),
    ).toThrow(/不存在或已处理/)
    expect(callback).toHaveBeenCalledTimes(1)
  })

  it('30 秒内同站再次 401 递增 attempt 提示重试，取消后计数清零', () => {
    const { clock, surfaces, manager } = createHarness(() => HUMAN_TARGET)
    const cb1 = vi.fn()
    const cb2 = vi.fn()
    const cb3 = vi.fn()
    const authInfo = { isProxy: false, scheme: 'basic', host: '192.0.2.10', port: 8080, realm: 'Service' }

    manager.handleLogin({ webContentsId: 101, url: 'http://192.0.2.10:8080/service/', authInfo, callback: cb1 })
    const p1 = surfaces.list('win_01')[0]?.content.props as unknown as HttpAuthPromptProps
    expect(p1.attempt).toBe(0)
    manager.submit('win_01', { challengeId: p1.challengeId, action: 'submit', username: 'u', password: 'wrong' })

    clock.advance(5_000)
    manager.handleLogin({ webContentsId: 101, url: 'http://192.0.2.10:8080/service/', authInfo, callback: cb2 })
    const p2 = surfaces.list('win_01')[0]?.content.props as unknown as HttpAuthPromptProps
    expect(p2.attempt).toBe(1)
    manager.submit('win_01', { challengeId: p2.challengeId, action: 'cancel' })
    expect(cb2).toHaveBeenCalledWith()

    manager.handleLogin({ webContentsId: 101, url: 'http://192.0.2.10:8080/service/', authInfo, callback: cb3 })
    const p3 = surfaces.list('win_01')[0]?.content.props as unknown as HttpAuthPromptProps
    expect(p3.attempt).toBe(0)
    manager.dispose()
  })

  it('同窗口多个 401 串行排队，取消时级联取消同站排队项但保留不同站点质询', () => {
    const { surfaces, manager } = createHarness(() => HUMAN_TARGET)
    const cb1 = vi.fn()
    const cb2 = vi.fn()
    const cbOther = vi.fn()

    manager.handleLogin({
      webContentsId: 101,
      url: 'http://192.0.2.10:8080/service/',
      authInfo: { isProxy: false, scheme: 'basic', host: '192.0.2.10', port: 8080, realm: 'A' },
      callback: cb1,
    })
    manager.handleLogin({
      webContentsId: 101,
      url: 'http://192.0.2.10:8080/service/app.js',
      authInfo: { isProxy: false, scheme: 'basic', host: '192.0.2.10', port: 8080, realm: 'A' },
      callback: cb2,
    })
    manager.handleLogin({
      webContentsId: 101,
      url: 'https://api.internal.local/v1',
      authInfo: { isProxy: false, scheme: 'basic', host: 'api.internal.local', port: 443, realm: 'B' },
      callback: cbOther,
    })

    expect(surfaces.list('win_01')).toHaveLength(1)
    const first = surfaces.list('win_01')[0]?.content.props as unknown as HttpAuthPromptProps
    expect(first.host).toBe('192.0.2.10')

    // 取消第一个 → 同站排队项 cb2 一起被取消，紧接着弹出不同站点 api.internal.local
    manager.submit('win_01', { challengeId: first.challengeId, action: 'cancel' })
    expect(cb1).toHaveBeenCalledTimes(1)
    expect(cb2).toHaveBeenCalledTimes(1)
    expect(cbOther).toHaveBeenCalledTimes(0)

    const next = surfaces.list('win_01')[0]?.content.props as unknown as HttpAuthPromptProps
    expect(next.host).toBe('api.internal.local')
    expect(next.insecure).toBe(false)

    manager.submit('win_01', { challengeId: next.challengeId, action: 'submit', username: 'api', password: 'key' })
    expect(cbOther).toHaveBeenCalledWith('api', 'key')
    expect(surfaces.list('win_01')).toHaveLength(0)
  })

  it('Esc / 关闭浮层、关标签（destroyed）与关窗均自动释放挂起回调', () => {
    const { surfaces, manager } = createHarness(() => HUMAN_TARGET)

    // 1. 浮层被关闭（Esc / ui_closeSurface）
    const cbEsc = vi.fn()
    manager.handleLogin({
      webContentsId: 101,
      url: 'http://192.0.2.10:8080/',
      authInfo: { isProxy: false, scheme: 'basic', host: '192.0.2.10', port: 8080, realm: '' },
      callback: cbEsc,
    })
    const surfId = surfaces.list('win_01')[0]!.surfaceId
    surfaces.close('win_01', surfId)
    expect(cbEsc).toHaveBeenCalledTimes(1)
    expect(cbEsc).toHaveBeenCalledWith()

    // 2. webContents 销毁
    let triggerDestroyed: (() => void) | undefined
    const cbDestroy = vi.fn()
    manager.handleLogin({
      webContentsId: 202,
      url: 'http://192.0.2.10:8080/',
      authInfo: { isProxy: false, scheme: 'basic', host: '192.0.2.10', port: 8080, realm: '' },
      callback: cbDestroy,
      onWebContentsDestroyed: (listener) => {
        triggerDestroyed = listener
        return () => {}
      },
    })
    expect(surfaces.list('win_01')).toHaveLength(1)
    triggerDestroyed?.()
    expect(cbDestroy).toHaveBeenCalledTimes(1)
    expect(surfaces.list('win_01')).toHaveLength(0)

    // 3. 关窗释放窗口内活动与排队质询
    const cbWin1 = vi.fn()
    const cbWin2 = vi.fn()
    manager.handleLogin({
      webContentsId: 101,
      url: 'http://192.0.2.10:8080/a',
      authInfo: { isProxy: false, scheme: 'basic', host: '192.0.2.10', port: 8080, realm: '' },
      callback: cbWin1,
    })
    manager.handleLogin({
      webContentsId: 101,
      url: 'http://192.0.2.10:8080/b',
      authInfo: { isProxy: false, scheme: 'basic', host: '192.0.2.10', port: 8080, realm: '' },
      callback: cbWin2,
    })
    manager.onWindowClosed('win_01')
    expect(cbWin1).toHaveBeenCalledTimes(1)
    expect(cbWin2).toHaveBeenCalledTimes(1)
  })

  it('受控标签直接拒绝并记审计；客户端标签同步标 needs_human(login)', () => {
    const clientTarget: HttpAuthTarget = {
      tabId: 'tab_client',
      sessionId: 'ses_01',
      windowId: 'win_01',
      owner: { clientId: 'cli_01' },
      controlled: true,
    }
    const { surfaces, manager, audits, needsHuman } = createHarness(() => clientTarget)
    const callback = vi.fn()

    manager.handleLogin({
      webContentsId: 303,
      url: 'http://192.0.2.10:8080/service/',
      authInfo: { isProxy: false, scheme: 'basic', host: '192.0.2.10', port: 8080, realm: 'Service' },
      callback,
    })

    expect(callback).toHaveBeenCalledTimes(1)
    expect(callback).toHaveBeenCalledWith()
    expect(surfaces.list('win_01')).toHaveLength(0)
    expect(needsHuman).toEqual([{ tabId: 'tab_client', reason: 'login' }])
    expect(audits).toEqual([
      {
        type: 'http_auth_denied',
        tabId: 'tab_client',
        host: '192.0.2.10',
        port: 8080,
        isProxy: false,
        reason: 'controlled_tab',
      },
    ])
  })

  it('跨窗口提交被拒；无可见窗口的后台身份不弹跨身份窗口', () => {
    const hiddenTarget: HttpAuthTarget = { ...HUMAN_TARGET, windowId: null }
    const h1 = createHarness(() => hiddenTarget)
    const cbHidden = vi.fn()
    h1.manager.handleLogin({
      webContentsId: 404,
      url: 'http://192.0.2.10:8080/',
      authInfo: { isProxy: false, scheme: 'basic', host: '192.0.2.10', port: 8080, realm: '' },
      callback: cbHidden,
    })
    expect(cbHidden).toHaveBeenCalledTimes(1)
    expect(cbHidden).toHaveBeenCalledWith()

    const h2 = createHarness(() => HUMAN_TARGET)
    const cbWin = vi.fn()
    h2.manager.handleLogin({
      webContentsId: 101,
      url: 'http://192.0.2.10:8080/',
      authInfo: { isProxy: true, scheme: 'basic', host: 'proxy.corp', port: 8080, realm: 'Corp Proxy' },
      callback: cbWin,
    })
    const props = h2.surfaces.list('win_01')[0]?.content.props as unknown as HttpAuthPromptProps
    expect(props.isProxy).toBe(true)
    expect(props.origin).toBe('proxy.corp:8080')
    expect(props.insecure).toBe(false)
    expect(() =>
      h2.manager.submit('win_02', { challengeId: props.challengeId, action: 'submit', username: 'u', password: 'p' }),
    ).toThrow(/属于另一窗口/)
    expect(cbWin).toHaveBeenCalledTimes(0)
    h2.manager.dispose()
    expect(cbWin).toHaveBeenCalledTimes(1)
  })

  it('onWindowSessionSwitched 与 invalidateTab 立即取消活跃及排队认证质询并关闭浮层（BR-AUTH1）', () => {
    const { surfaces, manager, audits } = createHarness(() => HUMAN_TARGET)
    const cbActive = vi.fn()
    const cbQueued = vi.fn()

    manager.handleLogin({
      webContentsId: 101,
      url: 'https://a.example.com/admin',
      authInfo: { isProxy: false, scheme: 'basic', host: 'a.example.com', port: 443, realm: 'A' },
      callback: cbActive,
    })
    manager.handleLogin({
      webContentsId: 101,
      url: 'https://b.example.com/admin',
      authInfo: { isProxy: false, scheme: 'basic', host: 'b.example.com', port: 443, realm: 'B' },
      callback: cbQueued,
    })
    expect(surfaces.list('win_01')).toHaveLength(1)

    // 窗口切换身份：取消旧身份的活跃和排队质询
    manager.onWindowSessionSwitched('win_01', 'ses_02')
    expect(cbActive).toHaveBeenCalledTimes(1)
    expect(cbActive).toHaveBeenCalledWith()
    expect(cbQueued).toHaveBeenCalledTimes(1)
    expect(cbQueued).toHaveBeenCalledWith()
    expect(surfaces.list('win_01')).toHaveLength(0)
    expect(audits.some((a) => a.type === 'http_auth_cancelled' && a.reason === 'session_switched')).toBe(true)

    // 标签借出/进入受控态：invalidateTab 立即取消该标签活跃质询
    const cbControlled = vi.fn()
    manager.handleLogin({
      webContentsId: 101,
      url: 'https://c.example.com/private',
      authInfo: { isProxy: false, scheme: 'basic', host: 'c.example.com', port: 443, realm: 'C' },
      callback: cbControlled,
    })
    expect(surfaces.list('win_01')).toHaveLength(1)

    manager.invalidateTab('tab_01', 'controlled_tab')
    expect(cbControlled).toHaveBeenCalledTimes(1)
    expect(cbControlled).toHaveBeenCalledWith()
    expect(surfaces.list('win_01')).toHaveLength(0)
    expect(audits.some((a) => a.type === 'http_auth_cancelled' && a.reason === 'controlled_tab')).toBe(true)
  })

  it('代理凭据变更或 resetAutoProxyAuth() 立即重置 2 次防死循环计数；IPv6 host 归一化且缓存有上限', () => {
    let now = 1_700_000_000_000
    const clock = {
      now: () => now,
      advance: (ms: number) => {
        now += ms
      },
    }
    let currentCred = { username: 'u1', password: 'old-password' }
    const seenHosts: string[] = []
    const callbacks: Array<Array<string | undefined>> = []
    const manager = new HttpAuthManager({
      clock,
      resolveTarget: () => ({
        tabId: 'tab_1',
        sessionId: 'ses_1',
        windowId: 'win_1',
        owner: { clientId: 'cli_1' },
        controlled: true,
      }),
      resolveProxyCredential: (_sid, host, port) => {
        seenHosts.push(host)
        return host === '2001:db8::1' && port === 7890 ? currentCred : null
      },
      openSurface: () => ({ surfaceId: 'surf_1' }) as never,
      closeSurface: () => {},
      onAudit: () => {},
    })

    const send = (host = '[2001:DB8::1]') =>
      manager.handleLogin({
        webContentsId: 77,
        url: 'https://example.com/',
        authInfo: { isProxy: true, scheme: 'basic', host, port: 7890, realm: 'proxy' },
        callback: (u?: string, p?: string) => callbacks.push([u, p]),
      })

    // IPv6 带方括号自动归一化为无括号小写，前 2 次自动回填，第 3 次熔断
    send('[2001:DB8::1]')
    send('2001:db8::1')
    send('[2001:db8::1]')
    expect(seenHosts).toEqual(['2001:db8::1', '2001:db8::1', '2001:db8::1'])
    expect(callbacks.slice(0, 3)).toEqual([
      ['u1', 'old-password'],
      ['u1', 'old-password'],
      [undefined, undefined],
    ])

    // 换新密码后凭据指纹变化，自动开启新 2 次额度而不必等待 30 秒
    currentCred = { username: 'u1', password: 'new-password' }
    send('[2001:db8::1]')
    send('[2001:db8::1]')
    send('[2001:db8::1]')
    expect(callbacks.slice(3, 6)).toEqual([
      ['u1', 'new-password'],
      ['u1', 'new-password'],
      [undefined, undefined],
    ])

    // 显式 resetAutoProxyAuth() 同样立即清零重试计数
    manager.resetAutoProxyAuth()
    send('[2001:db8::1]')
    expect(callbacks[6]).toEqual(['u1', 'new-password'])

    // cancelForWebContents 立即清理对应 webContents 的自动认证计数
    manager.cancelForWebContents(77)
    send('[2001:db8::1]')
    send('[2001:db8::1]')
    expect(callbacks.slice(7, 9)).toEqual([
      ['u1', 'new-password'],
      ['u1', 'new-password'],
    ])
    manager.dispose()
  })
})

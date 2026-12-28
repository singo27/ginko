/** 本地内置页服务：独立 HTML + 外部 CSS/JS 资产托管、起始页搜索同步、代理阻断页与崩溃页路由、源码回退与安全边界校验。 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ManualClock, MemoryBrowserStore, createSessionRecord } from '@ginko/browser-core'
import { SEARCH_ENGINES, buildSearchUrl } from '@ginko/desktop-contracts'
import { startStartPageServer, type StartPageServer } from '../../src/adapters/electron/start-page'

describe('startStartPageServer', () => {
  const servers: StartPageServer[] = []

  afterEach(async () => {
    while (servers.length > 0) {
      const server = servers.pop()
      if (server !== undefined) await server.close()
    }
  })

  function createFixtureStore() {
    const store = new MemoryBrowserStore()
    const clock = new ManualClock(1_700_000_000_000)
    const defaultSession = createSessionRecord(
      {
        name: '默认',
        platform: 'generic',
        storagePath: '/tmp/ginko-test/Partitions/session/ses_default',
      },
      'ses_default',
      clock.now(),
    )
    const shopSession = createSessionRecord(
      {
        name: '示例甲主店',
        platform: 'alpha',
        accountHint: '主账号',
        storagePath: '/tmp/ginko-test/Partitions/session/ses_shop',
      },
      'ses_shop',
      clock.now(),
    )
    store.insertSession(defaultSession)
    store.insertSession(shopSession)
    return { store, clock, defaultSession, shopSession }
  }

  function extractStartToken(html: string): string {
    const match = /data-token="([a-f0-9]+)"/.exec(html)
    if (match === null || match[1] === undefined) throw new Error('起始页缺少 data-token')
    return match[1]
  }

  function extractStylesheetHref(html: string): string {
    const match = /<link\b[^>]*rel=["']stylesheet["'][^>]*href=["']([^"']+)["']/i.exec(html)
    if (match === null || match[1] === undefined) throw new Error('内置页缺少外部样式表链接')
    return match[1]
  }

  it('所有身份均渲染独立 HTML 起始页、托管外部样式并回显当前默认引擎（含自定义引擎）', async () => {
    const { store, clock } = createFixtureStore()
    store.setSetting('preferences', { searchEngineTemplate: SEARCH_ENGINES[2]!.template }, clock.now())
    const server = await startStartPageServer({ store, clock })
    servers.push(server)

    for (const sessionId of ['ses_default', 'ses_shop']) {
      const startUrl = server.urlForSession(sessionId)
      const origin = new URL(startUrl).origin
      const res = await fetch(startUrl)
      expect(res.status).toBe(200)
      expect(res.headers.get('cache-control')).toBe('no-store')
      const html = await res.text()
      expect(html).toContain('id="brand-emblem"')
      expect(html).toContain('id="search-form"')
      expect(html.indexOf('id="brand-emblem"')).toBeLessThan(html.indexOf('id="search-form"'))
      expect(html).toContain('data-auto-animate="1"')
      expect(html).toContain('emblem-btn is-pending-intro')
      expect(html).toContain('id="search-engine"')
      expect(html).toContain('for="search-engine"')
      expect(html).toContain('<selectedcontent>百度</selectedcontent>')
      expect(html).not.toContain('id="engine-menu"')
      expect(html).toContain('id="search-input"')
      expect(html).not.toContain('常用站点')
      expect(html).not.toContain('class="identity"')
      expect(html).toContain('class="hint-link"')
      expect(html).toContain('ginko://migration')
      expect(html).toContain(`value="baidu" data-label="百度" selected`)
      expect(html).toContain('在 百度 中搜索…')
      expect(html).toContain("style-src 'self'; script-src 'self'; connect-src 'self'; form-action 'self'")
      expect(html).not.toContain("'unsafe-inline'")

      const cssHref = extractStylesheetHref(html)
      const cssRes = await fetch(new URL(cssHref, origin))
      expect(cssRes.status).toBe(200)
      expect(cssRes.headers.get('content-type')).toContain('text/css')
      const css = await cssRes.text()
      expect(css).toContain('@keyframes fan-main')
      expect(css).toMatch(/appearance:\s*base-select/)
      expect(css).toContain('.engine-select::picker(select)')
      expect(css).toContain('@starting-style')
      expect(css).toContain('--shadow-popover')
      expect(css).toMatch(/prefers-reduced-motion:\s*reduce/)
      expect(css).toMatch(/border-radius:\s*9999px/)

      // 同一身份后续新建标签页（再次打开起始页）直接静态展示，不再挂起首屏自动动画
      const secondHtml = await (await fetch(startUrl)).text()
      expect(secondHtml).toContain('id="brand-emblem"')
      expect(secondHtml).toContain('data-auto-animate="0"')
      expect(secondHtml).not.toContain('emblem-btn is-pending-intro')
    }

    store.insertHistoryEntry({
      sessionId: 'ses_default',
      url: 'https://example.com/',
      title: 'Example',
      visitedAt: clock.now(),
    })
    const visitedHtml = await (await fetch(server.urlForSession('ses_default'))).text()
    expect(visitedHtml).not.toContain('ginko://migration')

    store.setSetting('preferences', { searchEngineTemplate: 'https://kagi.com/search?q=%s' }, clock.now())
    const customRes = await fetch(server.urlForSession('ses_default'))
    const customHtml = await customRes.text()
    expect(customHtml).toContain('<option value="custom" data-label="自定义" selected>自定义</option>')
    expect(customHtml).toContain('<selectedcontent>自定义</selectedcontent>')
    expect(customHtml).toContain('在搜索引擎中搜索…')
  })

  it('提供静态资产与 /start.js，区分 isStartPageUrl 与 isInternalPageUrl，并拦截路径穿越', async () => {
    const { store, clock } = createFixtureStore()
    const server = await startStartPageServer({ store, clock })
    servers.push(server)

    const startUrl = server.urlForSession('ses_default')
    const baseOrigin = new URL(startUrl).origin
    const errorUrl = server.errorPageUrl({ code: -102, description: 'ERR_CONNECTION_REFUSED', url: 'https://a.test/' })
    const proxyUrl = server.proxyBlockedPageUrl({
      code: -130,
      description: 'ERR_PROXY_CONNECTION_FAILED',
      url: 'https://a.test/',
      sessionId: 'ses_shop',
      blocked: true,
    })
    const crashUrl = server.crashPageUrl({ reason: 'oom', url: 'https://a.test/' })

    expect(server.isStartPageUrl(startUrl)).toBe(true)
    expect(server.isStartPageUrl(`${baseOrigin}/start`)).toBe(true)
    expect(server.isStartPageUrl(errorUrl)).toBe(false)
    expect(server.isStartPageUrl(proxyUrl)).toBe(false)
    expect(server.isStartPageUrl(crashUrl)).toBe(false)
    expect(server.isStartPageUrl(`${baseOrigin}/start.js`)).toBe(false)
    expect(server.isStartPageUrl(`${baseOrigin}/search?session=ses_default&q=hello`)).toBe(false)

    expect(server.isInternalPageUrl(startUrl)).toBe(true)
    expect(server.isInternalPageUrl(errorUrl)).toBe(true)
    expect(server.isInternalPageUrl(proxyUrl)).toBe(true)
    expect(proxyUrl).not.toContain('session=')
    expect(new URL(proxyUrl).searchParams.get('identity')).toBe('示例甲主店')
    expect(new URL(proxyUrl).searchParams.get('blocked')).toBe('1')
    expect(server.isInternalPageUrl(crashUrl)).toBe(true)
    expect(server.isInternalPageUrl(`${baseOrigin}/search?session=ses_default&q=hello`)).toBe(true)
    expect(server.isInternalPageUrl('https://example.com/start')).toBe(false)

    const startRes = await fetch(startUrl)
    expect(startRes.headers.get('x-frame-options')).toBe('DENY')
    expect(startRes.headers.get('x-content-type-options')).toBe('nosniff')
    expect(startRes.headers.get('referrer-policy')).toBe('no-referrer')
    expect(startRes.headers.get('content-security-policy')).toContain("form-action 'self'")
    expect(startRes.headers.get('content-security-policy')).toContain("frame-ancestors 'none'")
    expect(await startRes.text()).not.toContain('name="token"')

    const jsRes = await fetch(`${baseOrigin}/start.js`)
    expect(jsRes.status).toBe(200)
    expect(jsRes.headers.get('content-type')).toContain('application/javascript')
    const js = await jsRes.text()
    expect(js).toContain('/search-engine')
    expect(js).toContain('location.assign')
    expect(js).toContain('/search?')
    expect(js).toContain('brand-emblem')
    expect(js).toContain('visibilityState')

    const proxyHtml = await (await fetch(proxyUrl)).text()
    expect(proxyHtml).toContain('<title>代理连接已阻断</title>')
    expect(proxyHtml).toContain('示例甲主店')
    expect(proxyHtml).toContain('fail-closed')
    expect(proxyHtml).toContain('ginko://identities')
    expect(proxyHtml).toContain('href="https://a.test/"')
    expect(proxyHtml).not.toContain('<script')

    const crashHtml = await (await fetch(crashUrl)).text()
    expect(crashHtml).toContain('<title>标签页已崩溃</title>')
    expect(crashHtml).toContain('内存不足（oom）')
    expect(crashHtml).toContain('href="https://a.test/"')
    expect(crashHtml).not.toContain('<script')

    const traversalRes = await fetch(`${baseOrigin}/../package.json`)
    expect(traversalRes.status).toBe(404)
  })

  it('无构建产物回退 src/pages 源码时仍可完整服务 HTML / CSS / TS 脚本', async () => {
    const { store, clock } = createFixtureStore()
    const server = await startStartPageServer({ store, clock, preferSourceAssets: true })
    servers.push(server)

    const startUrl = server.urlForSession('ses_default')
    const origin = new URL(startUrl).origin
    const html = await (await fetch(startUrl)).text()
    expect(html).toContain('/start/start.css')
    expect(html).toContain('/start/start.ts')

    const cssRes = await fetch(`${origin}/start/start.css`)
    expect(cssRes.status).toBe(200)
    const css = await cssRes.text()
    expect(css).toContain('--bg: #1c1f26')
    expect(css).toContain('@keyframes fan-main')

    const tsRes = await fetch(`${origin}/start/start.ts`)
    expect(tsRes.status).toBe(200)
    expect(tsRes.headers.get('content-type')).toContain('application/javascript')
    const strippedJs = await tsRes.text()
    expect(strippedJs).toContain('/search-engine')
    expect(strippedJs).toContain('location.assign')
    expect(strippedJs).not.toContain(': boolean')
  })

  it('POST /search-engine 校验同源与令牌并触发全局同步', async () => {
    const { store, clock } = createFixtureStore()
    const onSearchEngineChange = vi.fn(async (_sessionId: string, template: string) => {
      store.setSetting('preferences', { searchEngineTemplate: template }, clock.now())
    })
    const server = await startStartPageServer({ store, clock, onSearchEngineChange })
    servers.push(server)

    const startUrl = server.urlForSession('ses_default')
    const origin = new URL(startUrl).origin
    const html = await (await fetch(startUrl)).text()
    const token = extractStartToken(html)

    const okRes = await fetch(`${origin}/search-engine`, {
      method: 'POST',
      headers: {
        origin,
        'content-type': 'application/json',
        'x-ginko-start-token': token,
      },
      body: JSON.stringify({ session: 'ses_default', engine: 'google' }),
    })
    expect(okRes.status).toBe(200)
    expect(onSearchEngineChange).toHaveBeenCalledWith('ses_default', SEARCH_ENGINES[1]!.template)

    // 跨源或缺失 / 错误令牌一律 403
    const badOriginRes = await fetch(`${origin}/search-engine`, {
      method: 'POST',
      headers: {
        origin: 'https://evil.example',
        'content-type': 'application/json',
        'x-ginko-start-token': token,
      },
      body: JSON.stringify({ session: 'ses_default', engine: 'baidu' }),
    })
    expect(badOriginRes.status).toBe(403)

    const badTokenRes = await fetch(`${origin}/search-engine`, {
      method: 'POST',
      headers: {
        origin,
        'content-type': 'application/json',
        'x-ginko-start-token': 'wrong-token',
      },
      body: JSON.stringify({ session: 'ses_default', engine: 'baidu' }),
    })
    expect(badTokenRes.status).toBe(403)

    // 非法引擎 id 拒收（400）
    const badEngineRes = await fetch(`${origin}/search-engine`, {
      method: 'POST',
      headers: {
        origin,
        'content-type': 'application/json',
        'x-ginko-start-token': token,
      },
      body: JSON.stringify({ session: 'ses_default', engine: 'https://evil.example/?q=%s' }),
    })
    expect(badEngineRes.status).toBe(400)
    expect(onSearchEngineChange).toHaveBeenCalledTimes(1)
  })

  it('GET /search 302 跳转并防开放重定向且不在 GET 链路改写全局偏好', async () => {
    const { store, clock } = createFixtureStore()
    const onSearchEngineChange = vi.fn(async (_sessionId: string, template: string) => {
      store.setSetting('preferences', { searchEngineTemplate: template }, clock.now())
    })
    const server = await startStartPageServer({ store, clock, onSearchEngineChange })
    servers.push(server)

    const startUrl = server.urlForSession('ses_default')
    const origin = new URL(startUrl).origin

    // 提交选定引擎：302 到白名单目标搜索页，但不通过 GET 修改全局偏好
    const searchRes = await fetch(
      `${origin}/search?session=ses_default&engine=duckduckgo&q=${encodeURIComponent('四杏 浏览器')}`,
      { redirect: 'manual' },
    )
    expect(searchRes.status).toBe(302)
    expect(searchRes.headers.get('location')).toBe(buildSearchUrl(SEARCH_ENGINES[3]!.template, '四杏 浏览器'))
    expect(onSearchEngineChange).not.toHaveBeenCalled()

    // 任意 URL 作为 engine 参数时忽略，只回退当前已保存的搜索引擎（无开放重定向）
    const spoofedRes = await fetch(
      `${origin}/search?session=ses_default&engine=${encodeURIComponent('https://evil.example/?q=%s')}&q=hello`,
      { redirect: 'manual' },
    )
    expect(spoofedRes.status).toBe(302)
    expect(spoofedRes.headers.get('location')).toBe(buildSearchUrl(SEARCH_ENGINES[0]!.template, 'hello'))

    // 空查询跳回当前会话起始页
    const emptyRes = await fetch(`${origin}/search?session=ses_default&engine=bing&q=%20%20%20`, {
      redirect: 'manual',
    })
    expect(emptyRes.status).toBe(302)
    expect(emptyRes.headers.get('location')).toBe('/start?session=ses_default')
  })
})

/** 本地状态类内置页渲染（网络错误页 / 代理安全阻断专页 / 标签崩溃页）：转义、长度上限、协议白名单与内联样式降级。 */
import { describe, expect, it } from 'vitest'
import {
  isProxyErrorCode,
  renderCrashPage,
  renderErrorPage,
  renderProxyBlockedPage,
} from '../../src/adapters/electron/start-page'

function params(init: Record<string, string>): URLSearchParams {
  return new URLSearchParams(init)
}

describe('renderErrorPage / renderProxyBlockedPage / renderCrashPage', () => {
  it('转义失败地址与描述，保持零可执行脚本与严格 CSP', () => {
    const html = renderErrorPage(
      params({ code: '-105', description: '<script>alert(1)</script>', url: 'https://a.example/"><script>x</script>' }),
    )
    expect(html).toContain('<title>页面加载失败</title>')
    expect(html).toContain('域名解析失败')
    expect(html).toContain("default-src 'none'; style-src 'self'")
    expect(html).not.toContain('<script>')
    expect(html).not.toContain('<script>alert(1)</script>')
    expect(html).not.toContain('<script>x</script>')
    expect(html).toContain('&lt;script&gt;')
  })

  it('只对 http(s) 失败地址给重试/重载链接；data: 或 javascript: 等不给', () => {
    const http = renderErrorPage(params({ code: '-102', description: 'x', url: 'https://a.example/page' }))
    expect(http).toContain('href="https://a.example/page"')
    const data = renderErrorPage(params({ code: '-102', description: 'x', url: 'data:text/html,<b>x</b>' }))
    expect(data).not.toContain('href="data:')

    const proxyDanger = renderProxyBlockedPage(
      params({ code: '-130', description: 'ERR_PROXY_CONNECTION_FAILED', url: 'javascript:alert(1)' }),
    )
    expect(proxyDanger).toContain('href="ginko://identities"')
    expect(proxyDanger).not.toContain('href="javascript:')

    const crashDanger = renderCrashPage(params({ reason: '<img src=x onerror=1>', url: 'file:///etc/passwd' }))
    expect(crashDanger).toContain('&lt;img src=x onerror=1&gt;')
    expect(crashDanger).not.toContain('href="file:')

    const crashDefault = renderCrashPage(params({ reason: 'crashed', url: 'http:foo' }))
    expect(crashDefault).toContain('异常退出（crashed）')
    expect(crashDefault).not.toContain('href="http:foo"')
  })

  it('超长地址截断到 2000 字符', () => {
    const html = renderErrorPage(params({ code: '1', description: 'x', url: `https://a.example/${'a'.repeat(5000)}` }))
    expect(html.length).toBeLessThan(8000)
  })

  it('data: 降级模式将外部样式表展开为内联 <style> 并同步双主题色板', () => {
    const fallback = renderProxyBlockedPage(
      params({ code: '-130', description: 'ERR_PROXY_CONNECTION_FAILED', url: 'https://shop.example/' }),
      { inlineStyles: true, preferSource: true },
    )
    expect(fallback).toContain('<style>')
    expect(fallback).not.toContain('<link rel="stylesheet"')
    expect(fallback).toContain('--bg: #1c1f26')
    expect(fallback).toContain("style-src 'unsafe-inline'")
  })

  it('识别 Chromium 代理类错误码', () => {
    expect(isProxyErrorCode(-130)).toBe(true)
    expect(isProxyErrorCode(-131)).toBe(true)
    expect(isProxyErrorCode(-135)).toBe(true)
    expect(isProxyErrorCode(-141)).toBe(true)
    expect(isProxyErrorCode(-341)).toBe(true)
    expect(isProxyErrorCode(-120)).toBe(true)
    expect(isProxyErrorCode(-102, 'ERR_CONNECTION_REFUSED')).toBe(false)
    expect(isProxyErrorCode(-1, 'ERR_SOCKS_CONNECTION_FAILED')).toBe(true)
    expect(isProxyErrorCode(-1, 'ERR_MANDATORY_PROXY_CONFIGURATION_FAILED')).toBe(true)
  })
})

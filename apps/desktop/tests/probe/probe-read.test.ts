/**
 * 隔离世界正文与大纲阅读通道单测（`page_read` / 规格 0016 §2.3 step 1、§4.2）：
 * - `mode: 'text'` 与 `mode: 'outline'`；
 * - 优先选取可见 `main` / 唯一 `article`，跳过 `nav`/`footer`/`script`/`style`/`display:none`/`inert`/`aria-hidden`；
 * - 开放 Shadow DOM 正文与标题提取；
 * - `maxChars` 封顶 `PAGE_READ_MAX_CHARS`、截断与精确 `omittedChars`；
 * - S1 / I20 硬脱敏：密码、OTP、支付、隐藏域凭据与敏感标题零泄漏。
 */
import { describe, expect, it } from 'vitest'
import { PAGE_READ_MAX_CHARS } from '@ginko/desktop-contracts'
import { createProbeEngine } from '../../src/probe/probe-engine'
import { createFakeDom, type FakeDocument, type FakeWindow } from './dom-harness'

function buildEngine(doc: FakeDocument, win: FakeWindow, docGen = 'gread001') {
  return createProbeEngine({
    document: doc as unknown as Document,
    window: win as unknown as Window,
    location: win.location,
    docGen,
  })
}

describe('ProbeEngine: page_read 正文与标题大纲通道', () => {
  it('优先读取可见 main，跳过 nav/footer/script/style/不可见容器，同时输出 text 与 outline', () => {
    const { document, window } = createFakeDom({
      title: '产品文档',
      href: 'https://docs.example.test/guide',
      origin: 'https://docs.example.test',
    })

    const nav = document.el('nav')
    nav.appendChild(document.el('h2', { text: '导航目录' }))
    nav.appendChild(document.el('a', { text: '首页', href: '/' }))
    document.body.appendChild(nav)

    const main = document.el('main')
    main.appendChild(document.el('h1', { text: '快速开始' }))
    main.appendChild(document.el('p', { text: '安装依赖并启动本地环境。' }))
    const innerNav = document.el('nav')
    innerNav.appendChild(document.el('p', { text: '面包屑噪音' }))
    main.appendChild(innerNav)
    main.appendChild(document.el('h2', { text: '核心概念' }))
    main.appendChild(document.el('p', { text: '隔离世界探针仅返回结构化数据。' }))
    main.appendChild(document.el('p', { text: '隐藏段落', style: { display: 'none' } }))
    main.appendChild(document.el('p', { text: '惰性段落', inert: true }))
    main.appendChild(document.el('p', { text: '读屏隐藏段落', attrs: { 'aria-hidden': 'true' } }))
    main.appendChild(document.el('script', { text: 'window.leak = 1' }))
    main.appendChild(document.el('style', { text: 'body { color: red; }' }))
    document.body.appendChild(main)

    const footer = document.el('footer')
    footer.appendChild(document.el('p', { text: '版权所有 2026' }))
    document.body.appendChild(footer)

    const engine = buildEngine(document, window, 'gread001')

    const textRes = engine.read()
    expect(textRes.docGen).toBe('gread001')
    expect(textRes.url).toBe('https://docs.example.test/guide')
    expect(textRes.origin).toBe('https://docs.example.test')
    expect(textRes.title).toBe('产品文档')
    expect(textRes.mode).toBe('text')
    expect(textRes.truncated).toBe(false)
    expect(textRes.omittedChars).toBe(0)
    expect(textRes.headings).toEqual([
      { level: 1, text: '快速开始' },
      { level: 2, text: '核心概念' },
    ])
    expect(textRes.content).toContain('快速开始')
    expect(textRes.content).toContain('安装依赖并启动本地环境。')
    expect(textRes.content).toContain('隔离世界探针仅返回结构化数据。')
    for (const noise of ['导航目录', '面包屑噪音', '隐藏段落', '惰性段落', '读屏隐藏段落', '版权所有', 'window.leak']) {
      expect(textRes.content).not.toContain(noise)
    }

    const outlineRes = engine.read({ mode: 'outline' })
    expect(outlineRes.mode).toBe('outline')
    expect(outlineRes.content).toBe('# 快速开始\n## 核心概念')
    expect(outlineRes.headings).toEqual([
      { level: 1, text: '快速开始' },
      { level: 2, text: '核心概念' },
    ])
  })

  it('无 main 时优先单一可见 article（保留文章内 header 标题），并穿透开放 Shadow DOM', () => {
    const { document, window } = createFakeDom({ title: '技术博客' })

    const sidebar = document.el('div', { attrs: { role: 'navigation' } })
    sidebar.appendChild(document.el('p', { text: '侧边栏推荐' }))
    document.body.appendChild(sidebar)

    const article = document.el('article')
    const header = document.el('header')
    header.appendChild(document.el('h1', { text: 'Shadow DOM 阅读测试' }))
    article.appendChild(header)

    const shadowHost = document.el('x-section')
    const sr = shadowHost.attachShadow({ mode: 'open' })
    sr.appendChild(document.el('style', { text: '.shadow-css { display: block; }' }))
    sr.appendChild(document.el('h2', { text: '影子章节' }))
    sr.appendChild(document.el('p', { text: '位于开放 ShadowRoot 内的正文段落。' }))
    article.appendChild(shadowHost)
    document.body.appendChild(article)

    const engine = buildEngine(document, window, 'gread002')
    const res = engine.read({ mode: 'text' })

    expect(res.headings).toEqual([
      { level: 1, text: 'Shadow DOM 阅读测试' },
      { level: 2, text: '影子章节' },
    ])
    expect(res.content).toContain('Shadow DOM 阅读测试')
    expect(res.content).toContain('位于开放 ShadowRoot 内的正文段落。')
    expect(res.content).not.toContain('侧边栏推荐')
    expect(res.content).not.toContain('shadow-css')
  })

  it('S1/I20 硬脱敏：密码 / OTP / 支付 / 地址 / 隐藏域凭据与敏感标题零泄漏', () => {
    const { document, window } = createFakeDom({ title: '安全校验页' })
    const main = document.el('main')

    // 隐藏域凭据（必须跳过，不进正文）
    main.appendChild(
      document.el('input', {
        attrs: { type: 'hidden', name: 'csrf_token' },
        value: 'CANARY_HIDDEN_CSRF_111',
        style: { display: 'none' },
      }),
    )

    // 密码输入框
    main.appendChild(
      document.el('input', {
        attrs: { type: 'password', placeholder: '登录密码' },
        value: 'CANARY_PASSWORD_222',
      }),
    )

    // 敏感文本节点（OTP / 支付卡号 / 收货地址）
    const pOtp = document.el('p', { text: '您的动态码是：' })
    pOtp.appendChild(document.el('span', { attrs: { id: 'otp-code' }, text: 'CANARY_OTP_333' }))
    main.appendChild(pOtp)

    main.appendChild(document.el('div', { attrs: { id: 'credit-card-num' }, text: 'CANARY_CARD_444' }))
    main.appendChild(
      document.el('textarea', { attrs: { name: 'address' }, value: 'CANARY_ADDR_555', text: 'CANARY_ADDR_555' }),
    )

    // 含敏感子节点的标题与本身敏感的标题
    const h2 = document.el('h2', { text: '安全确认 ' })
    h2.appendChild(document.el('span', { attrs: { id: 'otp-inline' }, text: 'CANARY_HEADING_OTP_666' }))
    main.appendChild(h2)
    main.appendChild(document.el('h3', { attrs: { id: 'secret-token-title' }, text: 'CANARY_SECRET_TITLE_777' }))

    // Shadow DOM 内的敏感凭据
    const host = document.el('x-secret')
    const sr = host.attachShadow({ mode: 'open' })
    sr.appendChild(document.el('span', { attrs: { id: 'api-key' }, text: 'CANARY_SHADOW_KEY_888' }))
    main.appendChild(host)

    document.body.appendChild(main)

    const engine = buildEngine(document, window, 'greadsec')
    const textRes = engine.read({ mode: 'text' })
    const outlineRes = engine.read({ mode: 'outline' })

    const combined = JSON.stringify({ textRes, outlineRes })
    for (const canary of [
      'CANARY_HIDDEN_CSRF_111',
      'CANARY_PASSWORD_222',
      'CANARY_OTP_333',
      'CANARY_CARD_444',
      'CANARY_ADDR_555',
      'CANARY_HEADING_OTP_666',
      'CANARY_SECRET_TITLE_777',
      'CANARY_SHADOW_KEY_888',
    ]) {
      expect(combined).not.toContain(canary)
    }

    expect(textRes.content).toContain('[REDACTED]')
    expect(textRes.headings).toEqual([
      { level: 2, text: '安全确认 [REDACTED]' },
      { level: 3, text: '[REDACTED]' },
    ])
    expect(outlineRes.content).toBe('## 安全确认 [REDACTED]\n### [REDACTED]')
  })

  it('按 maxChars 准确截断并封顶 PAGE_READ_MAX_CHARS，且通过 handleRequest 正常分发', () => {
    const { document, window } = createFakeDom({ title: '长文章' })
    const main = document.el('main')
    main.appendChild(document.el('h1', { text: '长文标题' }))
    main.appendChild(document.el('p', { text: 'A'.repeat(400) }))
    document.body.appendChild(main)

    const engine = buildEngine(document, window, 'greadcap')

    // 正常截断至 256 字符（下限保护：传入 100 也会钳位到 256）
    const resp = engine.handleRequest({
      requestId: 'read-1',
      kind: 'read',
      options: { mode: 'text', maxChars: 100 },
    })
    expect(resp.ok).toBe(true)
    if (resp.ok && 'omittedChars' in resp.result) {
      expect(resp.result.truncated).toBe(true)
      expect(resp.result.content).toHaveLength(256)
      expect(resp.result.omittedChars).toBeGreaterThan(100)
    }

    // 超大正文封顶 PAGE_READ_MAX_CHARS（即使传入更大 maxChars）
    const hugeDoc = createFakeDom({ title: '超大文档' })
    hugeDoc.document.body.appendChild(hugeDoc.document.el('p', { text: 'B'.repeat(PAGE_READ_MAX_CHARS + 500) }))
    const hugeEngine = buildEngine(hugeDoc.document, hugeDoc.window, 'greadhuge')
    const capped = hugeEngine.read({ maxChars: PAGE_READ_MAX_CHARS + 99_999 })
    expect(capped.truncated).toBe(true)
    expect(capped.content).toHaveLength(PAGE_READ_MAX_CHARS)
    expect(capped.omittedChars).toBe(500)
  })

  it('表格相邻单元格以空格分隔不粘连，且 headings 上限 200 防绕过 maxChars', () => {
    const { document, window } = createFakeDom({ title: '报表页' })
    const table = document.el('table')
    const tr = document.el('tr')
    tr.appendChild(document.el('td', { text: 'Apple' }))
    tr.appendChild(document.el('td', { text: '$1.99' }))
    tr.appendChild(document.el('td', { text: '42' }))
    table.appendChild(tr)
    document.body.appendChild(table)
    for (let i = 0; i < 230; i += 1) {
      document.body.appendChild(document.el('h2', { text: `章节 ${i}` }))
    }

    const engine = buildEngine(document, window, 'greadtable')
    const res = engine.read({ mode: 'text', maxChars: 512 })
    expect(res.content).toContain('Apple $1.99 42')
    expect(res.headings?.length).toBe(200)
  })
})

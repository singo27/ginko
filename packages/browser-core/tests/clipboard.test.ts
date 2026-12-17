/**
 * 跨会话剪贴板来源登记簿契约测试（browser-shell §3.2 / invariants I8）：
 * 同身份直通、跨身份确认、严格 URL 比对、TTL 过期、LRU 容量与去重。
 *
 * 运行：`node node_modules/vitest/vitest.mjs run tests/core/clipboard.test.ts`
 */
import { describe, expect, it } from 'vitest'
import { CLIPBOARD_PASTE_OPTIONS, CLIPBOARD_SOURCE_MAX_ENTRIES, ClipboardOriginRegistry } from '../src/clipboard'
import { GinkoError } from '../src/errors'
import { newId } from '../src/ids'
import { ManualClock } from '../src/time'

function setup(options: { ttlMs?: number; maxEntries?: number } = {}) {
  const clock = new ManualClock(100_000)
  const registry = new ClipboardOriginRegistry({
    clock,
    ...(options.ttlMs === undefined ? {} : { limits: { CLIPBOARD_SOURCE_TTL_MS: options.ttlMs } }),
    ...(options.maxEntries === undefined ? {} : { maxEntries: options.maxEntries }),
  })
  const sessionA = newId('ses', 1_000)
  const sessionB = newId('ses', 2_000)
  return { clock, registry, sessionA, sessionB }
}

function captureCode(fn: () => unknown): string {
  try {
    fn()
  } catch (error) {
    if (error instanceof GinkoError) return error.code
    throw error
  }
  throw new Error('预期抛出 GinkoError，但调用成功返回')
}

describe('同身份直通与跨身份确认', () => {
  it('同来源会话粘贴 → direct', () => {
    const { registry, sessionA } = setup()
    registry.registerCopiedUrl({ url: 'https://fxg.portal-alpha.com/goods?a=1', fromSessionId: sessionA })
    expect(registry.resolvePaste({ url: 'https://fxg.portal-alpha.com/goods?a=1', toSessionId: sessionA })).toEqual({
      action: 'direct',
    })
  })

  it('身份 A 复制、身份 B 粘贴 → confirm，带 fromSessionId 与三种路由选择', () => {
    const { registry, sessionA, sessionB } = setup()
    registry.registerCopiedUrl({ url: 'https://fxg.portal-alpha.com/goods', fromSessionId: sessionA })
    const decision = registry.resolvePaste({
      url: 'https://fxg.portal-alpha.com/goods',
      toSessionId: sessionB,
    })
    expect(decision).toEqual({
      action: 'confirm',
      fromSessionId: sessionA,
      options: ['current', 'switch', 'newWindow'],
    })
    expect(decision.action === 'confirm' && decision.options).toEqual([...CLIPBOARD_PASTE_OPTIONS])
  })

  it('未登记的外部 URL → direct（不拦截普通粘贴）', () => {
    const { registry, sessionB } = setup()
    expect(registry.resolvePaste({ url: 'https://example.com/from-desktop', toSessionId: sessionB })).toEqual({
      action: 'direct',
    })
  })
})

describe('严格 URL 比对（normalizeUrlForCompare）', () => {
  it('协议 / host 小写、去默认端口、去首尾空白后相等仍算同一 URL', () => {
    const { registry, sessionA, sessionB } = setup()
    registry.registerCopiedUrl({
      url: '  HTTPS://FXG.Portal-Alpha.com:443/goods?b=2#top  ',
      fromSessionId: sessionA,
    })
    expect(
      registry.resolvePaste({
        url: 'https://fxg.portal-alpha.com/goods?b=2#top',
        toSessionId: sessionB,
      }),
    ).toMatchObject({ action: 'confirm', fromSessionId: sessionA })
  })

  it('path / query / hash 任一不同都不算同一 URL（绝不把不同页面当同一个）', () => {
    const { registry, sessionA, sessionB } = setup()
    registry.registerCopiedUrl({ url: 'https://fxg.portal-alpha.com/goods?b=2', fromSessionId: sessionA })
    for (const url of [
      'https://fxg.portal-alpha.com/goods?b=3',
      'https://fxg.portal-alpha.com/goods/other',
      'https://fxg.portal-alpha.com/goods?b=2#section',
      'https://fxg.portal-alpha.com/',
    ]) {
      expect(registry.resolvePaste({ url, toSessionId: sessionB })).toEqual({ action: 'direct' })
    }
  })

  it('空 URL / 空会话 id 抛 INVALID_INPUT', () => {
    const { registry, sessionA, sessionB } = setup()
    expect(captureCode(() => registry.registerCopiedUrl({ url: '  ', fromSessionId: sessionA }))).toBe('INVALID_INPUT')
    expect(captureCode(() => registry.registerCopiedUrl({ url: 'https://a.com', fromSessionId: '' }))).toBe(
      'INVALID_INPUT',
    )
    expect(captureCode(() => registry.resolvePaste({ url: '', toSessionId: sessionB }))).toBe('INVALID_INPUT')
  })
})

describe('TTL：超过 CLIPBOARD_SOURCE_TTL_MS 视为未登记', () => {
  it('T+TTL 仍在效，超过后转 direct', () => {
    const { clock, registry, sessionA, sessionB } = setup({ ttlMs: 1_000 })
    registry.registerCopiedUrl({ url: 'https://a.com/x', fromSessionId: sessionA })

    clock.advance(1_000)
    expect(registry.resolvePaste({ url: 'https://a.com/x', toSessionId: sessionB })).toMatchObject({
      action: 'confirm',
    })

    clock.advance(1)
    expect(registry.resolvePaste({ url: 'https://a.com/x', toSessionId: sessionB })).toEqual({
      action: 'direct',
    })
    expect(registry.activeCount()).toBe(0)
  })

  it('按复制时间计算 TTL：期间命中过也不会续期', () => {
    const { clock, registry, sessionA, sessionB } = setup({ ttlMs: 1_000 })
    registry.registerCopiedUrl({ url: 'https://a.com/x', fromSessionId: sessionA })
    clock.advance(600)
    expect(registry.resolvePaste({ url: 'https://a.com/x', toSessionId: sessionB }).action).toBe('confirm')
    clock.advance(401)
    expect(registry.resolvePaste({ url: 'https://a.com/x', toSessionId: sessionB })).toEqual({
      action: 'direct',
    })
  })
})

describe('LRU 容量与去重', () => {
  it('最多保留 20 条，超出丢最久未使用的一条', () => {
    const { registry, sessionA, sessionB } = setup()
    const urls = Array.from({ length: CLIPBOARD_SOURCE_MAX_ENTRIES + 1 }, (_, index) => `https://a.com/page-${index}`)
    for (const url of urls) {
      registry.registerCopiedUrl({ url, fromSessionId: sessionA })
    }
    expect(registry.size).toBe(CLIPBOARD_SOURCE_MAX_ENTRIES)
    // 最旧的 page-0 已被淘汰
    expect(registry.resolvePaste({ url: urls[0] ?? '', toSessionId: sessionB })).toEqual({
      action: 'direct',
    })
    // 其余 20 条仍登记
    for (const url of urls.slice(1)) {
      expect(registry.resolvePaste({ url, toSessionId: sessionB }).action).toBe('confirm')
    }
  })

  it('命中会刷新 LRU：被读取过的条目不会被后续新登记挤掉', () => {
    const { registry, sessionA, sessionB } = setup({ maxEntries: 3 })
    registry.registerCopiedUrl({ url: 'https://a.com/1', fromSessionId: sessionA })
    registry.registerCopiedUrl({ url: 'https://a.com/2', fromSessionId: sessionA })
    registry.registerCopiedUrl({ url: 'https://a.com/3', fromSessionId: sessionA })
    // 触达最旧的第 1 条，使其成为最近使用
    expect(registry.resolvePaste({ url: 'https://a.com/1', toSessionId: sessionB }).action).toBe('confirm')
    registry.registerCopiedUrl({ url: 'https://a.com/4', fromSessionId: sessionA })
    expect(registry.size).toBe(3)
    expect(registry.resolvePaste({ url: 'https://a.com/2', toSessionId: sessionB })).toEqual({
      action: 'direct',
    })
    for (const url of ['https://a.com/1', 'https://a.com/3', 'https://a.com/4']) {
      expect(registry.resolvePaste({ url, toSessionId: sessionB }).action).toBe('confirm')
    }
  })

  it('同一规范化 URL 重复复制只保留最新来源（去重后计数不增长）', () => {
    const { registry, sessionA, sessionB } = setup()
    registry.registerCopiedUrl({ url: 'https://a.com/same', fromSessionId: sessionA })
    registry.registerCopiedUrl({ url: 'HTTPS://A.com:443/same', fromSessionId: sessionB })
    expect(registry.size).toBe(1)
    const decision = registry.resolvePaste({ url: 'https://a.com/same', toSessionId: sessionA })
    expect(decision).toMatchObject({ action: 'confirm', fromSessionId: sessionB })
  })
})

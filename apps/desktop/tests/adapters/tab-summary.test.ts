import { describe, expect, it } from 'vitest'
import type { TabSummary } from '@ginko/desktop-contracts'
import { enrichHumanTabSummary } from '../../src/main/bedrock/tab-summary'

const TAB: TabSummary = {
  tabId: 'tab_human',
  sessionId: 'ses_a',
  title: '首页',
  url: 'https://example.com/',
  loading: false,
  pinned: false,
  muted: false,
  audible: false,
  crashed: false,
  active: true,
}

describe('enrichHumanTabSummary', () => {
  it('为人的借出中标签补齐 lend 与 lastReadBy', () => {
    const enriched = enrichHumanTabSummary(
      TAB,
      {
        lend: { status: 'active', clientId: 'harness:one', lendGen: 1, allowedOrigins: [] },
        lastReadBy: { clientId: 'harness:one', at: 42 },
      },
      (id) => (id === 'harness:one' ? 'Harness' : id),
    )
    expect(enriched.lendStatus).toBe('active')
    expect(enriched.lendClientId).toBe('harness:one')
    expect(enriched.lendClientName).toBe('Harness')
    expect(enriched.lastReadBy).toEqual({ clientId: 'harness:one', clientName: 'Harness', at: 42 })
  })

  it('未借出但有 lastReadBy 时补齐 lastReadBy 且不添加 lend 字段', () => {
    const enriched = enrichHumanTabSummary(TAB, { lastReadBy: { clientId: 'harness:readonly', at: 99 } }, (id) =>
      id === 'harness:readonly' ? 'ReadOnly Harness' : id,
    )
    expect(enriched.lendStatus).toBeUndefined()
    expect(enriched.lendClientId).toBeUndefined()
    expect(enriched.lastReadBy).toEqual({
      clientId: 'harness:readonly',
      clientName: 'ReadOnly Harness',
      at: 99,
    })
  })

  it('无借出时不添加 lend 字段', () => {
    const enriched = enrichHumanTabSummary(TAB, {}, (id) => id)
    expect(enriched.lendStatus).toBeUndefined()
    expect(enriched.lastReadBy).toBeUndefined()
  })
})

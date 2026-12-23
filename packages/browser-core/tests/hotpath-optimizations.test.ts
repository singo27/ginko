import { describe, expect, it } from 'vitest'
import {
  createDefaultSessionPolicy,
  flattenBookmarkNodes,
  GinkoError,
  isAllowedNavigationUrl,
  isValidId,
  MemoryBrowserStore,
  newId,
  normalizeOrigin,
  normalizeUrlForCompare,
  parseChromeBookmarksJson,
  planBookmarkTreeImport,
  tryFastCanonicalHttpUrl,
  tryNormalizeOrigin,
  type BookmarkNode,
} from '../src'

function referenceWhatwgNormalizeForCompare(raw: string): string {
  const trimmed = raw.trim()
  try {
    const url = new URL(trimmed)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return trimmed
    return url.origin + url.pathname + url.search + url.hash
  } catch {
    return trimmed
  }
}

function referenceWhatwgTryOrigin(raw: string): string | null {
  try {
    const url = new URL(raw)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
    return url.origin
  } catch {
    return null
  }
}

describe('browser-core hot-path optimizations & equivalence', () => {
  it('URL fast paths match WHATWG URL bit-for-bit across tricky edge cases', () => {
    const samples = [
      'https://example.com',
      'https://example.com/',
      'https://example.com/a/b?c=1&d=2#sec',
      '  https://Example.COM:443/path/to/page?x=1  ',
      'http://example.com:80/a',
      'https://example.com:8443/a',
      'https://example.com/?',
      'https://example.com/#',
      'https://example.com/?#',
      'https://example.com/a/./b/../c',
      'https://example.com/x/%2e%2e/admin',
      'https://example.com/{id}/a^b|c%7B',
      'https://xn--fiqs8s.example.com/path',
      'http://127.0.0.1:3000/api',
      'https://foo.123/bar',
      'https://example.com/back\\slash',
      'https://example.com/quote"here',
      'https://example.com/中文?q=测试',
      'javascript:alert(1)',
      'file:///etc/passwd',
      'not a url',
      '',
    ]
    for (const raw of samples) {
      expect(normalizeUrlForCompare(raw)).toBe(referenceWhatwgNormalizeForCompare(raw))
      expect(tryNormalizeOrigin(raw)).toBe(referenceWhatwgTryOrigin(raw))
      const refOrigin = referenceWhatwgTryOrigin(raw)
      expect(isAllowedNavigationUrl(raw)).toBe(refOrigin !== null)
      if (refOrigin !== null) {
        expect(normalizeOrigin(raw)).toBe(refOrigin)
      }
      const fast = tryFastCanonicalHttpUrl(raw)
      if (fast !== null) {
        expect(fast).toBe(referenceWhatwgNormalizeForCompare(raw))
      }
    }
  })

  it('ULID PAIR_TABLE & high-38-bit timestamp cache preserve lexical ordering across 1024ms boundaries and pool refills', () => {
    const boundaryTimes = [0, 1, 1023, 1024, 1025, 2047, 2048, 1_700_000_000_000, 1_700_000_001_024, 1_700_000_002_049]
    const timePrefixes: string[] = []
    for (const t of boundaryTimes) {
      const id = newId('evt', t)
      expect(isValidId('evt', id)).toBe(true)
      timePrefixes.push(id.slice(4, 14))
    }
    const sorted = [...timePrefixes].sort()
    expect(timePrefixes).toEqual(sorted)

    // Cross 2,048-entry CSPRNG pool boundary
    const seen = new Set<string>()
    for (let i = 0; i < 2_600; i += 1) {
      const id = newId('call', 1_700_000_000_000 + i)
      expect(isValidId('call', id)).toBe(true)
      seen.add(id)
    }
    expect(seen.size).toBe(2_600)
  })

  it('flattenBookmarkNodes & planBookmarkTreeImport handle >48 URLs per folder, duplicate folder names, and non-canonical URLs', () => {
    const sid = newId('ses', 1_700_000_000_000)
    // Two distinct folder nodes with identical title "Shared" under toolbar -> must merge & sort by position
    const nodes: BookmarkNode[] = [
      {
        id: 'f_a',
        scope: 'session',
        sessionId: sid,
        parentId: '',
        root: 'toolbar',
        kind: 'folder',
        title: 'Shared',
        url: null,
        position: 0,
        createdAt: 100,
        updatedAt: 100,
      },
      {
        id: 'f_b',
        scope: 'session',
        sessionId: sid,
        parentId: '',
        root: 'toolbar',
        kind: 'folder',
        title: 'Shared',
        url: null,
        position: 1,
        createdAt: 101,
        updatedAt: 101,
      },
      {
        id: 'u_2',
        scope: 'session',
        sessionId: sid,
        parentId: 'f_b',
        root: 'toolbar',
        kind: 'url',
        title: 'Second',
        url: 'https://example.com/2',
        position: 5,
        createdAt: 100,
        updatedAt: 100,
      },
      {
        id: 'u_1',
        scope: 'session',
        sessionId: sid,
        parentId: 'f_a',
        root: 'toolbar',
        kind: 'url',
        title: 'First',
        url: 'https://example.com/1',
        position: 1,
        createdAt: 100,
        updatedAt: 100,
      },
    ]
    const flat = flattenBookmarkNodes(nodes, sid)
    expect(flat.map((r) => r.id)).toEqual(['u_1', 'u_2'])

    // >48 URLs in a single folder crosses SMALL_URL_CAP Set upgrade + deduplicates non-canonical URLs
    const children: unknown[] = []
    for (let i = 0; i < 65; i += 1) {
      children.push({
        type: 'url',
        name: `Item & Co #${i}`,
        url: `https://portal.example.com/item/${i}`,
        date_added: '13350000000000000',
      })
    }
    // Duplicate of item 60 with uppercase host and default :443 port
    children.push({
      type: 'url',
      name: 'Dup 60',
      url: 'https://PORTAL.example.com:443/item/60',
      date_added: '13350000000000000',
    })
    const parsed = parseChromeBookmarksJson({
      roots: {
        bookmark_bar: {
          type: 'folder',
          name: 'Bar',
          children: [{ type: 'folder', name: 'BigFolder', children }],
        },
      },
    })
    const plan = planBookmarkTreeImport({ parsed, sessionId: sid, now: 1_700_000_000_000 })
    expect(plan.urlCount).toBe(65)
    expect(plan.duplicates).toBe(1)
  })

  it('MemoryBrowserStore nested COW transactions roll back primary tables and secondary indexes accurately', () => {
    const store = new MemoryBrowserStore()
    const sid = newId('ses', 1_700_000_000_000)
    store.insertSession({
      id: sid,
      name: 'Test',
      color: 'crimson',
      platform: 'generic',
      proxy: { mode: 'system' },
      partitionKey: `session:${sid}`,
      storagePath: `/app/Partitions/session/${sid}`,
      health: 'unknown',
      identityFingerprint: 'generic',
      identityEpoch: 0,
      policy: createDefaultSessionPolicy(),
      createdAt: 1_000,
      lastUsedAt: 1_000,
      pinned: false,
      position: 0,
    })

    store.insertBookmark({
      id: newId('bm', 1_000),
      sessionId: sid,
      folder: '',
      title: 'Base',
      url: 'https://base.example.com/',
      position: 0,
      createdAt: 1_000,
    })
    store.insertHistoryEntry({
      sessionId: sid,
      url: 'https://hist-base.example.com/alpha',
      title: 'Base Alpha',
      visitedAt: 1_000,
    })
    const revBefore = store.grantsRevision

    // Inner transaction commits, then outer transaction throws -> both must roll back!
    expect(() =>
      store.transaction(() => {
        store.transaction(() => {
          store.insertBookmark({
            id: newId('bm', 2_000),
            sessionId: sid,
            folder: '',
            title: 'Inner',
            url: 'https://inner.example.com/',
            position: 1,
            createdAt: 2_000,
          })
          store.insertHistoryEntry({
            sessionId: sid,
            url: 'https://inner-hist.example.com/beta',
            title: 'Inner Beta',
            visitedAt: 2_000,
          })
          store.insertGrant({
            id: 'grant_inner',
            clientId: 'c1',
            scopeJson: '{}',
            capabilitiesJson: '[]',
            constraintsJson: '{}',
            presence: 'none',
            expiresAt: null,
            source: 'manual',
            createdAt: 2_000,
            revokedAt: null,
          })
        })
        expect(store.isUrlBookmarked(sid, 'https://inner.example.com/')).toBe(true)
        throw new GinkoError('INVALID_INPUT', 'abort outer')
      }),
    ).toThrow('abort outer')

    expect(store.isUrlBookmarked(sid, 'https://base.example.com/')).toBe(true)
    expect(store.isUrlBookmarked(sid, 'https://inner.example.com/')).toBe(false)
    expect(store.searchHistory({ sessionId: sid, query: 'beta' })).toEqual([])
    expect(store.searchHistory({ sessionId: sid, query: 'alpha' })).toHaveLength(1)
    expect(store.listGrants('c1')).toEqual([])
    expect(store.grantsRevision).toBeGreaterThan(revBefore)

    // 128-bit bloom searchHistory: 1-char, Unicode, title update, and out-of-order visitedAt
    const h2 = store.insertHistoryEntry({
      sessionId: sid,
      url: 'https://unicode.example.com/page',
      title: '银杏浏览器性能测试',
      visitedAt: 500, // older than 1_000 (out-of-order insertion)
    })
    expect(store.searchHistory({ sessionId: sid, query: '银杏' }).map((e) => e.id)).toEqual([h2])
    expect(store.searchHistory({ sessionId: sid, query: 'p' })).toHaveLength(2)
    store.updateHistoryEntry(h2, { title: 'Updated Title XYZ', visitedAt: 3_000 })
    expect(store.searchHistory({ sessionId: sid, query: '银杏' })).toEqual([])
    expect(store.searchHistory({ sessionId: sid }).map((e) => e.id)[0]).toBe(h2)
  })
})

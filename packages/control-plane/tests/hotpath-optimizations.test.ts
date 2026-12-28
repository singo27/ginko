import { createHash, createHmac } from 'node:crypto'
import { getPreparedHmacKey } from '../src/fast-sha256'
import { ManualClock, MemoryBrowserStore, GinkoError } from '@ginko/browser-core'
import type { BrowserStore, GrantRecord } from '@ginko/browser-core'
import type { JsonSchema } from '@ginko/desktop-contracts'
import { describe, expect, it } from 'vitest'
import {
  AuditLog,
  canonicalJson,
  EntityWriteLockRegistry,
  evaluatePolicy,
  GrantService,
  hmacSensitiveParam,
  matchWriteGateRule,
  normalizeRequest,
  paramsHashOf,
  projectFrozenParams,
  sha256HexOf,
  validateAgainstJsonSchema,
  type AuditWriter,
  type WriteGateRule,
} from '../src'

function createMemAuditWriter(): AuditWriter {
  const files = new Map<string, string[]>()
  return {
    ensureDir() {},
    appendLine(filePath, line) {
      const arr = files.get(filePath) ?? []
      arr.push(line)
      files.set(filePath, arr)
    },
    appendLinesDurably(filePath, lines) {
      const arr = files.get(filePath) ?? []
      for (const l of lines) arr.push(l)
      files.set(filePath, arr)
      return Promise.resolve()
    },
    readFile(filePath) {
      return (files.get(filePath) ?? []).join('')
    },
    readTailLines(filePath, maxLines) {
      return (files.get(filePath) ?? [])
        .slice(-maxLines)
        .map((s) => s.trim())
        .filter(Boolean)
    },
    readdir() {
      return [...files.keys()].map((p) => p.split('/').pop()!)
    },
    exists(filePath) {
      return files.has(filePath)
    },
  }
}

describe('control-plane hot-path optimizations & cryptographic equivalence', () => {
  it('fast-sha256 & domain HMAC match node:crypto bit-for-bit across all block boundaries, UTF-8, and mutated Buffer keys', () => {
    const lengths = [0, 1, 27, 54, 55, 56, 57, 63, 64, 65, 92, 93, 94, 118, 119, 120, 127, 128, 129, 512, 1500, 3000]
    for (const len of lengths) {
      const ascii = 'a'.repeat(len)
      expect(sha256HexOf(ascii)).toBe(createHash('sha256').update(ascii, 'utf8').digest('hex'))
    }
    const unicodeSamples = ['银杏浏览器🚀', 'hello\0world\n😀🎉', '中文'.repeat(600)]
    for (const s of unicodeSamples) {
      expect(sha256HexOf(s)).toBe(createHash('sha256').update(s, 'utf8').digest('hex'))
    }

    const keys: Array<Buffer | string> = [
      Buffer.alloc(16, 0x11),
      Buffer.alloc(32, 0xab),
      Buffer.alloc(64, 0xcd),
      Buffer.alloc(100, 0xef), // > 64 bytes key hashing branch
      'string-secret-key-with-unicode-密钥',
    ]
    for (const key of keys) {
      for (const msg of ['', 'short-pw', 'x'.repeat(30), 'y'.repeat(95), 'z'.repeat(300), '密码😀'.repeat(20)]) {
        const expected = createHmac('sha256', key)
          .update('ginko:sensitive-param:v1\0', 'utf8')
          .update(msg, 'utf8')
          .digest('hex')
        expect(hmacSensitiveParam(key, msg)).toBe(expected)
      }
    }

    // Mutating a Buffer key in-place must invalidate cached midstate/memo immediately
    const mutableKey = Buffer.alloc(32, 0x01)
    const h1 = hmacSensitiveParam(mutableKey, 'secret')
    mutableKey[0] = 0xfe
    const h2 = hmacSensitiveParam(mutableKey, 'secret')
    expect(h1).not.toBe(h2)
    expect(h2).toBe(
      createHmac('sha256', mutableKey)
        .update('ginko:sensitive-param:v1\0', 'utf8')
        .update('secret', 'utf8')
        .digest('hex'),
    )

    // paramsHashOf strips confirmationId and matches reference canonicalJson HMAC
    const target = { sessionId: 'ses_1', tabId: 'tab_1', origin: 'https://example.com' }
    const hWithConf = paramsHashOf(
      'page_act',
      { tabId: 'tab_1', kind: 'click', confirmationId: 'conf_1' },
      target,
      mutableKey,
    )
    const hWithoutConf = paramsHashOf('page_act', { kind: 'click', tabId: 'tab_1' }, target, mutableKey)
    expect(hWithConf).toBe(hWithoutConf)
    expect(hWithoutConf).toBe(
      createHmac('sha256', mutableKey)
        .update('ginko:params-hash:v1\0', 'utf8')
        .update(canonicalJson({ capability: 'page_act', args: { tabId: 'tab_1', kind: 'click' }, target }), 'utf8')
        .digest('hex'),
    )

    // projectFrozenParams only hashes own redacted fields
    const frozen = projectFrozenParams(
      { tabId: 'tab_1', password: 'pw' },
      { tabId: 'tab_1', password: '[REDACTED]' },
      mutableKey,
    )
    expect(frozen.tabId).toBe('tab_1')
    expect(frozen.password).toEqual({
      redacted: '[REDACTED]',
      hmac: hmacSensitiveParam(mutableKey, 'pw'),
    })
  })

  it('compiled validateAgainstJsonSchema enforces Object.prototype safety and unknown-field error precedence', () => {
    const properties: JsonSchema['properties'] = {
      items: { type: 'array', items: { type: 'integer', minimum: 1 } },
    }
    properties['toString'] = { type: 'string' }
    const schema: JsonSchema = {
      type: 'object',
      additionalProperties: false,
      required: ['toString', 'items'],
      properties,
    }

    // Inherited Object.prototype.toString must NOT satisfy required 'toString'
    expect(() => validateAgainstJsonSchema(schema, { items: [1, 2] })).toThrow('缺少必填字段：toString')

    // Unknown field error must take precedence even when a declared field also has a type mismatch
    const badBoth: Record<string, unknown> = { items: [1], undeclaredExtra: true }
    badBoth['toString'] = 123
    expect(() => validateAgainstJsonSchema(schema, badBoth)).toThrow('未声明字段：undeclaredExtra')

    // Array fast-item predicate failure reports exact index path
    const badArr: Record<string, unknown> = { items: [1, 2, 0, 4] }
    badArr['toString'] = 'ok'
    expect(() => validateAgainstJsonSchema(schema, badArr)).toThrow('字段 items[2] 小于最小值 1')

    const validObj: Record<string, unknown> = { items: [1, 2, 3] }
    validObj['toString'] = 'ok'
    expect(() => validateAgainstJsonSchema(schema, validObj)).not.toThrow()
  })

  it('GrantService & evaluatePolicy stay coherent across direct store revoke and custom non-revision stores', () => {
    for (const hideRevision of [false, true]) {
      const memStore = new MemoryBrowserStore()
      const clock = new ManualClock(1_000)
      const store: BrowserStore = hideRevision
        ? (new Proxy(memStore, {
            get(target, prop, receiver) {
              if (prop === 'grantsRevision') return undefined
              const val = Reflect.get(target, prop, receiver)
              return typeof val === 'function' ? val.bind(target) : val
            },
          }) as BrowserStore)
        : memStore

      const grants = new GrantService({ store, clock })
      const created = grants.createFromRequest({
        clientId: 'harness:c1',
        capabilities: ['page_act'],
        sessions: ['ses_1'],
        origins: ['https://*.example.com'],
        expiresAt: 5_000,
      })

      const check = (now: number) =>
        evaluatePolicy(
          {
            clientId: 'harness:c1',
            clientKind: 'harness',
            capability: 'page_act',
            tier: 'act',
            requiresTarget: true,
            target: { sessionId: 'ses_1', origin: 'https://app.example.com' },
            now,
          },
          grants.listForClient('harness:c1'),
        )

      expect(check(2_000).decision).toBe('allow')

      // Direct store mutation bypassing GrantService.revoke
      store.revokeGrant(created.id, 2_500)
      expect(grants.listForClient('harness:c1')).toEqual([])
      expect(check(2_600).decision).toBe('confirmation')

      // Expiry coherence via clock advance
      const g2: GrantRecord = {
        ...store.getGrant(created.id)!,
        id: `${created.id}_2`,
        revokedAt: null,
        expiresAt: 4_000,
      }
      store.insertGrant(g2)
      expect(grants.listForClient('harness:c1')).toHaveLength(1)
      clock.advance(5_000)
      expect(grants.listForClient('harness:c1')).toEqual([])
    }
  })

  it('AuditLog head-indexed ring buffer wraps >2,000 lines cleanly while preserving hash chain and extra-hash protection', async () => {
    const clock = new ManualClock(1_700_000_000_000)
    const audit = new AuditLog({
      dir: '/virtual/audit-ring',
      clock,
      writer: createMemAuditWriter(),
    })

    for (let i = 0; i < 2_350; i += 1) {
      if (i % 500 === 0) {
        await audit.appendIntentAsync({
          clientId: 'c1',
          capability: 'page_act',
          tier: 'act',
          paramsRedacted: { kind: 'click' },
          extra: { hash: 'malicious_override_attempt', step: i },
        })
      } else {
        audit.appendEvent({
          clientId: 'c1',
          capability: 'page_snapshot',
          tier: i % 2 === 0 ? 'read' : 'act',
        })
      }
    }

    expect(audit.verifyChain()).toEqual({ ok: true, brokenAtSeq: null })
    await expect(audit.verifyChainAsync()).resolves.toEqual({ ok: true, brokenAtSeq: null })

    const recent10 = audit.readRecent(10)
    expect(recent10).toHaveLength(10)
    expect(recent10[0]!.auditSeq).toBe(2_341)
    expect(recent10[9]!.auditSeq).toBe(2_350)

    const filtered = audit.readPage(5, { beforeSeq: 2_345, tier: 'act' })
    expect(filtered.lines.every((l) => l.tier === 'act' && l.auditSeq < 2_345)).toBe(true)
    audit.close()
  })

  it('WriteGate fast query normalizer, mutated rule invalidation, and EntityWriteLockRegistry TTL sweep stay exact', () => {
    const referenceNormalize = (rawUrl: string, method: string, postData = '') => {
      let url: URL
      try {
        url = new URL(rawUrl)
      } catch {
        return null
      }
      if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
      const stripped = url.pathname.replace(/\/+$/, '')
      const path = stripped === '' ? '/' : stripped
      const query =
        url.search === '' || url.search === '?'
          ? ''
          : [...url.searchParams.entries()]
              .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
              .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
              .join('&')
      const bodyHash = createHash('sha256')
        .update(`${Buffer.byteLength(postData, 'utf8')}:${postData}\n${query}`)
        .digest('hex')
      return { method: method.toUpperCase(), origin: url.origin, path, bodyHash, resourceType: 'fetch' }
    }

    const edgeUrls = [
      'https://a.com/{a}',
      'https://a.com/a^b',
      'https://a.com/a|b',
      'https://a.com/a%7Bb',
      'https://a.com/x/%2e%2e/admin',
      'https://a.com/p?a=b=c',
      'https://a.com/p?x=1&a=b=c',
      'https://a.com/a;b',
      'https://a.com/a%2fb',
      'https://trade.example.com/api/v1/submit/?z=9&a=2&a=1&empty#frag',
    ]
    for (const u of edgeUrls) {
      expect(
        normalizeRequest({ requestId: 'r', method: 'post', url: u, resourceType: 'fetch', postData: 'x' }),
      ).toEqual(referenceNormalize(u, 'post', 'x'))
    }

    // I20: PreparedHmacKey never retains plaintext secret memo entries or unscrubbed scratch bytes
    const secretKey = Buffer.alloc(32, 0x77)
    hmacSensitiveParam(secretKey, 'SuperSecretOtp_991122!')
    hmacSensitiveParam(secretKey, 'SuperSecretLongUnicodePass_密码_'.repeat(8))
    const prepared = getPreparedHmacKey(secretKey) as Record<string, unknown>
    expect(prepared['memoByDomain']).toBeUndefined()
    expect(prepared['ipadScratch'] instanceof Buffer && prepared['ipadScratch'].includes('SuperSecret')).toBe(false)

    const urls = [
      'https://trade.example.com/api/v1/submit/',
      'https://trade.example.com/api/v1/submit/?z=9&a=2&a=1&empty#frag',
      'https://TRADE.example.com:443/api/v1/submit?q=hello+world%20!&a=%E4%B8%AD%E6%96%87',
    ]
    for (const u of urls) {
      const norm = normalizeRequest({
        requestId: 'r1',
        method: 'post',
        url: u,
        resourceType: 'fetch',
        postData: '{"x":1}',
      })
      expect(norm).not.toBeNull()
      expect(norm!.method).toBe('POST')
      expect(norm!.origin).toBe('https://trade.example.com')
      expect(norm!.path).toBe('/api/v1/submit')
    }

    // Duplicate query keys preserve relative order ('a=2' before 'a=1')
    const dupA = normalizeRequest({
      requestId: 'r1',
      method: 'POST',
      url: 'https://a.example.com/p?b=1&a=2&a=1',
      resourceType: 'fetch',
    })
    const dupB = normalizeRequest({
      requestId: 'r2',
      method: 'POST',
      url: 'https://a.example.com/p?a=2&a=1&b=1',
      resourceType: 'fetch',
    })
    expect(dupA!.bodyHash).toBe(dupB!.bodyHash)

    // In-place rule mutation invalidates compiled rule cache
    const rule: WriteGateRule = {
      capability: 'endpoint:pkg.w',
      endpointId: 'w',
      methods: ['PUT'],
      originPatterns: ['https://a.example.com'],
    }
    expect(matchWriteGateRule([rule], dupA!)).toBeNull()
    rule.methods.push('POST')
    expect(matchWriteGateRule([rule], dupA!)).toBe(rule)

    // EntityWriteLockRegistry fast 2-key sorting & TTL expiry
    const locks = new EntityWriteLockRegistry()
    const h = locks.acquireOrThrow({ sessionId: 'ses_1', entityRef: 'ent_1' }, { now: 1_000, ttlMs: 500 })
    expect(h.keys).toEqual(['entity:ent_1', 'session:ses_1'])
    expect(() => locks.acquireOrThrow({ sessionId: 'ses_1' }, { now: 1_200 })).toThrow(GinkoError)
    // After TTL (1_500), sweep releases expired lock
    const h2 = locks.acquireOrThrow({ sessionId: 'ses_1' }, { now: 1_501 })
    h2.release()
    h.release()
    expect(locks.activeLockCount(1_600)).toBe(0)
  })
})

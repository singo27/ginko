import { describe, expect, it } from 'vitest'
import {
  MemoryBrowserStore,
  SCHEMA_VERSION,
  newId,
  normalizeCredentialOrigin,
  normalizeImportedCredentialOrigin,
  parseChromePasswordsCsv,
  partitionKeyForSession,
} from '../src'

describe('browser-core 密码解析与双作用域存储', () => {
  it('origin 归一化过滤非 http(s) 与 android://', () => {
    expect(normalizeCredentialOrigin('https://GitHub.com/login?next=/')).toBe('https://github.com')
    expect(normalizeCredentialOrigin('example.com/auth')).toBe('https://example.com')
    expect(normalizeCredentialOrigin('http://localhost:8080/signin')).toBe('http://localhost:8080')
    expect(normalizeCredentialOrigin('chrome://settings')).toBeNull()
    expect(normalizeCredentialOrigin('javascript:alert(1)')).toBeNull()

    expect(normalizeImportedCredentialOrigin('android://com.example.app')).toBeNull()
    expect(normalizeImportedCredentialOrigin('https://accounts.google.com/v3/signin')).toBe(
      'https://accounts.google.com',
    )
  })

  it('parseChromePasswordsCsv 兼容引号、BOM、去重与跳空', () => {
    const csv = [
      '\uFEFFname,url,username,password,note',
      'GitHub,https://github.com/login,alice@example.com,"p@ss,""comma"",1",ok',
      'GitHubDup,https://github.com/session,alice@example.com,newer-secret,dup',
      'Android,android://hash@pkg,bob,secret,skip',
      'EmptyPwd,https://empty.test,bob,,skip',
    ].join('\r\n')
    const parsed = parseChromePasswordsCsv(csv)
    expect(parsed.entries).toEqual([
      { origin: 'https://github.com', username: 'alice@example.com', password: 'newer-secret' },
    ])
    expect(parsed.duplicates).toBe(1)
    expect(parsed.skipped).toBe(2)

    // 缺少 username 表头列时明确拒收，避免把同站点多账号静默折叠为空账号覆盖
    const missingUserHeader = parseChromePasswordsCsv('url,custom_col,password\nhttps://a.test,u1,p1\n')
    expect(missingUserHeader.entries).toEqual([])
    expect(missingUserHeader.errors[0]).toContain('url / username / password')

    // 表头含 username 列但某行无用户名（如纯管理口令）仍正常保留空串账号
    const passwordOnlyRow = parseChromePasswordsCsv('url,username,password\nhttps://router.local,,admin123\n')
    expect(passwordOnlyRow.entries).toEqual([{ origin: 'https://router.local', username: '', password: 'admin123' }])
  })

  it('MemoryBrowserStore 支持 global/session 双作用域并在删身份时只级联 session 凭据', () => {
    const store = new MemoryBrowserStore()
    expect(store.schemaVersion).toBe(SCHEMA_VERSION)
    const sesA = newId('ses', 1000)
    const sesB = newId('ses', 1001)
    for (const [id, name] of [
      [sesA, '身份A'],
      [sesB, '身份B'],
    ] as const) {
      store.insertSession({
        id,
        name,
        color: 'crimson',
        platform: 'generic',
        proxy: { mode: 'direct' },
        partitionKey: partitionKeyForSession(id),
        storagePath: `/tmp/${id}`,
        health: 'unknown',
        identityEpoch: 0,
        identityFingerprint: '',
        policy: { downloads: true, devicePermissions: {}, evaluate: false },
        createdAt: 1000,
        lastUsedAt: 1000,
        pinned: false,
        position: 0,
      })
    }

    const globalRes = store.upsertSavedCredential({
      id: newId('pwd', 2000),
      scope: 'global',
      sessionId: null,
      origin: 'https://github.com',
      username: 'shared',
      passwordCiphertext: 'v1:cipher:global',
      createdAt: 2000,
      updatedAt: 2000,
    })
    expect(globalRes.updated).toBe(false)

    const sessionRes = store.upsertSavedCredential({
      id: newId('pwd', 2001),
      scope: 'session',
      sessionId: sesA,
      origin: 'https://github.com',
      username: 'shopA',
      passwordCiphertext: 'v1:cipher:sesA',
      createdAt: 2001,
      updatedAt: 2001,
    })
    expect(sessionRes.updated).toBe(false)

    expect(store.listSavedCredentials({ scope: 'all', sessionId: sesA })).toHaveLength(2)
    expect(store.listSavedCredentials({ scope: 'all', sessionId: sesB })).toHaveLength(1)
    expect(store.listSavedCredentials({ query: 'shopa' })).toHaveLength(1)

    store.deleteSessionWithTombstone(sesA, {
      sessionId: sesA,
      partitionKey: partitionKeyForSession(sesA),
      storagePath: `/tmp/${sesA}`,
      deletedAt: 3000,
      purgedAt: null,
    })

    // session 凭据随身份删除，global 凭据保留给全部其余身份
    expect(store.getSavedCredential(sessionRes.record.id)).toBeNull()
    expect(store.getSavedCredential(globalRes.record.id)).not.toBeNull()
    expect(store.listSavedCredentials({ scope: 'all', sessionId: sesB })).toHaveLength(1)
  })
})

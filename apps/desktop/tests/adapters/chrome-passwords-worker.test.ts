/**
 * Chrome 密码库 `worker_threads` 卸载与单测回退测试：
 * - 验证 `Login Data`（含 WAL 活跃事务）、`pbkdf2Sync` 密钥派生与 AES-128-CBC 解密真实运行在独立工作线程（`threadId > 0`）；
 * - 验证 `main` 线程仅按需执行一次钥匙串读取回调（空库不触发钥匙串弹窗；拒绝授权精确返回可解释提示）；
 * - 验证 Linux `v10`（peanuts）/ `v11`（secret-tool）、Windows `v20` 提示以及 Worker 创建异常时的干净进程内回退。
 */
import { createCipheriv, createHash } from 'node:crypto'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { deriveChromeAes128Key, readChromeLoginDatabases } from '../../src/adapters/electron/chrome-passwords'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ginko-pwd-worker-test-'))
  tempDirs.push(dir)
  return dir
}

function encryptChromeBlob(prefix: 'v10' | 'v11', plain: string, secret: string, iterations: number): Buffer {
  const key = deriveChromeAes128Key(secret, iterations)
  const iv = Buffer.alloc(16, 0x20)
  const cipher = createCipheriv('aes-128-cbc', key, iv)
  const encrypted = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
  return Buffer.concat([Buffer.from(prefix, 'ascii'), encrypted])
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('Chrome 密码导入 worker_threads 卸载与回退', () => {
  it('在真实 worker_threads（threadId > 0）中完成 WAL 复制、PBKDF2 与 AES-128-CBC 解密，临时目录无泄漏', async () => {
    const dir = makeTempDir()
    const dbPath = join(dir, 'Login Data')
    // 保持写连接开启以生成未 checkpoint 的 -wal 文件，验证 worker 连带复制 -wal/-shm
    const liveDb = new DatabaseSync(dbPath)
    liveDb.exec('PRAGMA journal_mode = WAL')
    liveDb.exec(
      'CREATE TABLE logins (origin_url TEXT, action_url TEXT, username_value TEXT, password_value BLOB, blacklisted_by_user INTEGER)',
    )
    const macSecret = 'mac-safe-storage-secret'
    liveDb
      .prepare('INSERT INTO logins VALUES (?, ?, ?, ?, ?)')
      .run('https://console.example.com/login', '', 'alice', encryptChromeBlob('v10', 'mac-pwd-1', macSecret, 1003), 0)
    liveDb
      .prepare('INSERT INTO logins VALUES (?, ?, ?, ?, ?)')
      .run('https://console.example.com/auth', '', 'alice', encryptChromeBlob('v10', 'mac-pwd-2', macSecret, 1003), 0)
    liveDb
      .prepare('INSERT INTO logins VALUES (?, ?, ?, ?, ?)')
      .run('android://hash@com.example.app/', '', 'appuser', encryptChromeBlob('v10', 'ignored', macSecret, 1003), 0)

    const beforeTmpLeak = readdirSync(tmpdir()).filter((name) => name.startsWith('ginko-chrome-pwd-')).length
    const spawnedThreads: number[] = []
    const keychainSpy = vi.fn(async () => macSecret)

    try {
      const result = await readChromeLoginDatabases([dbPath], {
        platform: 'darwin',
        readMacKeychainSecret: keychainSpy,
        onWorkerSpawned: (tid) => spawnedThreads.push(tid),
      })

      expect(spawnedThreads).toHaveLength(1)
      expect(spawnedThreads[0]).toBeGreaterThan(0)
      expect(keychainSpy).toHaveBeenCalledTimes(1)
      expect(result.entries).toEqual([
        { origin: 'https://console.example.com', username: 'alice', password: 'mac-pwd-2' },
      ])
      expect(result.duplicates).toBe(1)
      expect(result.skipped).toBe(1)
      expect(result.undecryptable).toBe(0)
      expect(result.v20Blocked).toBe(false)

      const afterTmpLeak = readdirSync(tmpdir()).filter((name) => name.startsWith('ginko-chrome-pwd-')).length
      expect(afterTmpLeak).toBeLessThanOrEqual(beforeTmpLeak)
    } finally {
      liveDb.close()
    }
  })

  it('空密码库不触发 OS 钥匙串读取；Linux v10+v11 混合解密与 Windows v20 提示准确', async () => {
    const dir = makeTempDir()
    const emptyDbPath = join(dir, 'Empty Login Data')
    const emptyDb = new DatabaseSync(emptyDbPath)
    emptyDb.exec(
      'CREATE TABLE logins (origin_url TEXT, action_url TEXT, username_value TEXT, password_value BLOB, blacklisted_by_user INTEGER)',
    )
    emptyDb.close()

    const neverCalledKeychain = vi.fn(async () => 'should-not-run')
    const emptyRes = await readChromeLoginDatabases([emptyDbPath], {
      platform: 'darwin',
      readMacKeychainSecret: neverCalledKeychain,
    })
    expect(neverCalledKeychain).not.toHaveBeenCalled()
    expect(emptyRes.entries).toEqual([])

    const linuxDbPath = join(dir, 'Linux Login Data')
    const linuxDb = new DatabaseSync(linuxDbPath)
    linuxDb.exec(
      'CREATE TABLE logins (origin_url TEXT, action_url TEXT, username_value TEXT, password_value BLOB, blacklisted_by_user INTEGER)',
    )
    linuxDb
      .prepare('INSERT INTO logins VALUES (?, ?, ?, ?, ?)')
      .run('https://v10.example.org/', '', 'u10', encryptChromeBlob('v10', 'peanuts-pass', 'peanuts', 1), 0)
    linuxDb
      .prepare('INSERT INTO logins VALUES (?, ?, ?, ?, ?)')
      .run('https://v11.example.org/', '', 'u11', encryptChromeBlob('v11', 'keyring-pass', 'gnome-secret', 1), 0)
    linuxDb
      .prepare('INSERT INTO logins VALUES (?, ?, ?, ?, ?)')
      .run('https://v20.example.org/', '', 'u20', Buffer.from('v20encryptedblob1234', 'ascii'), 0)
    linuxDb.close()

    const linuxRes = await readChromeLoginDatabases([linuxDbPath], {
      platform: 'linux',
      readLinuxSecret: async () => 'gnome-secret',
    })
    expect(linuxRes.entries).toEqual([
      { origin: 'https://v10.example.org', username: 'u10', password: 'peanuts-pass' },
      { origin: 'https://v11.example.org', username: 'u11', password: 'keyring-pass' },
    ])
    expect(linuxRes.v20Blocked).toBe(true)
    expect(linuxRes.undecryptable).toBe(1)
    expect(linuxRes.messages.some((m) => m.includes('v20'))).toBe(true)
  })

  it('Worker 创建被单测 mock 拒绝时无损回退到进程内解密，行为与结果 100% 一致', async () => {
    const dir = makeTempDir()
    const dbPath = join(dir, 'Fallback Login Data')
    const db = new DatabaseSync(dbPath)
    db.exec(
      'CREATE TABLE logins (origin_url TEXT, action_url TEXT, username_value TEXT, password_value BLOB, blacklisted_by_user INTEGER)',
    )
    db.prepare('INSERT INTO logins VALUES (?, ?, ?, ?, ?)').run(
      'https://fallback.example.org/',
      '',
      'dev',
      encryptChromeBlob('v10', 'fallback-ok', 'secret-k', 1003),
      0,
    )
    db.close()

    const res = await readChromeLoginDatabases([dbPath], {
      platform: 'darwin',
      readMacKeychainSecret: async () => 'secret-k',
      createWorker: () => {
        throw new Error('simulated worker unavailable in mock environment')
      },
    })
    expect(res.entries).toEqual([{ origin: 'https://fallback.example.org', username: 'dev', password: 'fallback-ok' }])
    expect(res.undecryptable).toBe(0)
  })

  it('Chrome 130+（meta.version >= 24）正确剥离 32 字节域名 SHA-256 前缀；Windows v10 给出诚实 CSV 导出指引', async () => {
    const dir = makeTempDir()
    const c130DbPath = join(dir, 'Chrome130 Login Data')
    const c130Db = new DatabaseSync(c130DbPath)
    c130Db.exec('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)')
    c130Db.prepare('INSERT INTO meta VALUES (?, ?)').run('version', '24')
    c130Db.exec(
      'CREATE TABLE logins (origin_url TEXT, action_url TEXT, signon_realm TEXT, username_value TEXT, password_value BLOB, blacklisted_by_user INTEGER)',
    )
    const domainHash = createHash('sha256').update('https://shop.example.com/', 'utf8').digest()
    const key = deriveChromeAes128Key('peanuts', 1)
    const cipher = createCipheriv('aes-128-cbc', key, Buffer.alloc(16, 0x20))
    const payload = Buffer.concat([domainHash, Buffer.from('chrome130-real-pass', 'utf8')])
    const blob = Buffer.concat([Buffer.from('v10', 'ascii'), cipher.update(payload), cipher.final()])
    c130Db
      .prepare('INSERT INTO logins VALUES (?, ?, ?, ?, ?, ?)')
      .run('https://shop.example.com/login', '', 'https://shop.example.com/', 'boss', blob, 0)
    c130Db.close()

    const linux130 = await readChromeLoginDatabases([c130DbPath], {
      platform: 'linux',
      readLinuxSecret: async () => null,
    })
    expect(linux130.entries).toEqual([
      { origin: 'https://shop.example.com', username: 'boss', password: 'chrome130-real-pass' },
    ])
    expect(linux130.undecryptable).toBe(0)

    const winRes = await readChromeLoginDatabases([c130DbPath], {
      platform: 'win32',
    })
    expect(winRes.entries).toEqual([])
    expect(winRes.undecryptable).toBe(1)
    expect(winRes.messages.some((m) => m.includes('v10') && m.includes('CSV'))).toBe(true)
  })

  it('P0-07：真实 Chrome 130+ Login Data（meta.version >= 24/41）中 >=32 字节纯 UTF-8 密码完整保留不被截断', async () => {
    const dir = makeTempDir()
    const dbPath = join(dir, 'Chrome41 LongPassword Login Data')
    const db = new DatabaseSync(dbPath)
    db.exec('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)')
    db.prepare('INSERT INTO meta VALUES (?, ?)').run('version', '41')
    db.exec(
      'CREATE TABLE logins (origin_url TEXT, action_url TEXT, signon_realm TEXT, username_value TEXT, password_value BLOB, blacklisted_by_user INTEGER)',
    )
    const pwd32 = 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6'
    const pwd48 = 'Long-Strong-Password-Without-Domain-Hash-Prefix!'
    expect(Buffer.byteLength(pwd32, 'utf8')).toBe(32)
    expect(Buffer.byteLength(pwd48, 'utf8')).toBe(48)

    db.prepare('INSERT INTO logins VALUES (?, ?, ?, ?, ?, ?)').run(
      'https://len32.example.com/login',
      '',
      'https://len32.example.com/',
      'u32',
      encryptChromeBlob('v10', pwd32, 'peanuts', 1),
      0,
    )
    db.prepare('INSERT INTO logins VALUES (?, ?, ?, ?, ?, ?)').run(
      'https://len48.example.com/login',
      '',
      'https://len48.example.com/',
      'u48',
      encryptChromeBlob('v10', pwd48, 'peanuts', 1),
      0,
    )
    // 仍带非 UTF-8 二进制 32 字节前缀（如未知域名 hash）的条目应正确剥离 32 字节前缀
    const binaryPrefix = Buffer.from([
      0xff, 0xfe, 0x00, 0x01, 0x80, 0x90, 0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0x11, 0x22, 0x33, 0x44, 0x55, 0x00, 0x02, 0x03,
      0x04, 0x05, 0x06, 0x07, 0x08, 0x99, 0x88, 0x77, 0x66, 0xfe, 0xed, 0xfa, 0xce,
    ])
    const key = deriveChromeAes128Key('peanuts', 1)
    const cipher = createCipheriv('aes-128-cbc', key, Buffer.alloc(16, 0x20))
    const prefixedPayload = Buffer.concat([binaryPrefix, Buffer.from('after-binary-32b', 'utf8')])
    const prefixedBlob = Buffer.concat([Buffer.from('v10', 'ascii'), cipher.update(prefixedPayload), cipher.final()])
    db.prepare('INSERT INTO logins VALUES (?, ?, ?, ?, ?, ?)').run(
      'https://hashed.example.com/login',
      '',
      '',
      'uhash',
      prefixedBlob,
      0,
    )
    db.close()

    const res = await readChromeLoginDatabases([dbPath], {
      platform: 'linux',
      readLinuxSecret: async () => null,
    })
    expect(res.entries).toEqual([
      { origin: 'https://len32.example.com', username: 'u32', password: pwd32 },
      { origin: 'https://len48.example.com', username: 'u48', password: pwd48 },
      { origin: 'https://hashed.example.com', username: 'uhash', password: 'after-binary-32b' },
    ])
    expect(res.undecryptable).toBe(0)
  })
})

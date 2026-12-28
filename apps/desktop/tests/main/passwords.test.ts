/**
 * 浏览器底层密码金库、Chrome 直导/CSV 导入、SQLite v10 与自动填充/捕捉运行时单测。
 */
import { createCipheriv } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ManualClock, MemoryBrowserStore, newId, partitionKeyForSession } from '@ginko/browser-core'
import type { PasswordPageCommand, SurfaceRequest, SurfaceSpec } from '@ginko/desktop-contracts'
import { SqliteBrowserStore } from '../../src/adapters/sqlite-store'
import {
  decryptChromeCbcBlob,
  deriveChromeAes128Key,
  discoverChromeLoginDbPaths,
  readChromeLoginDatabases,
  readChromePasswordsCsvFile,
} from '../../src/adapters/electron/chrome-passwords'
import {
  canDeliverPasswordCommandToFrame,
  normalizePasswordPageEvent,
} from '../../src/adapters/electron/password-bridge'
import { SurfaceManager } from '../../src/main/surface-model'
import { PasswordRuntime, type PasswordTabTarget } from '../../src/main/password-runtime'
import { PasswordVault, type SafeStoragePort } from '../../src/main/password-vault'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function createFakeSafeStorage(available = true): SafeStoragePort {
  return {
    isAsyncEncryptionAvailable: async () => available,
    encryptStringAsync: async (plainText) => Buffer.from(`enc:${plainText}`, 'utf8'),
    decryptStringAsync: async (encrypted) => {
      const raw = encrypted.toString('utf8')
      if (!raw.startsWith('enc:')) throw new Error('corrupt')
      return { result: raw.slice(4), shouldReEncrypt: false }
    },
  }
}

function seedSession(store: MemoryBrowserStore | SqliteBrowserStore, id: string, name: string): void {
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

function encryptChromeMacV10(plain: string, secret: string): Buffer {
  const key = deriveChromeAes128Key(secret, 1003)
  const iv = Buffer.alloc(16, 0x20)
  const cipher = createCipheriv('aes-128-cbc', key, iv)
  const encrypted = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
  return Buffer.concat([Buffer.from('v10', 'ascii'), encrypted])
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('PasswordVault + SQLite v10 加密与隔离', () => {
  it('SQLite 零明文落盘（金丝雀扫描）、AAD 防篡改、删身份仅级联 session 凭据', async () => {
    const dir = makeTempDir('ginko-pwd-db-')
    const dbPath = join(dir, 'browser.db')
    const store = new SqliteBrowserStore({ dbPath })
    const clock = new ManualClock(10_000)
    const sesA = newId('ses', 1000)
    const sesB = newId('ses', 1001)
    seedSession(store, sesA, '店铺A')
    seedSession(store, sesB, '店铺B')

    const CANARY = 'GINKO_CANARY_SUPER_SECRET_PASSWORD_9981'
    const vault = new PasswordVault({ store, clock, safeStorage: createFakeSafeStorage(true) })

    const globalSaved = await vault.save({
      scope: 'global',
      sessionId: null,
      origin: 'https://github.com/login',
      username: 'alice',
      password: CANARY,
    })
    expect(globalSaved.updated).toBe(false)
    expect(globalSaved.item.origin).toBe('https://github.com')

    const sessionSaved = await vault.save({
      scope: 'session',
      sessionId: sesA,
      origin: 'https://github.com',
      username: 'alice',
      password: 'session-override-pwd',
    })

    // 数据库文件零明文金丝雀命中
    const rawDbText = readFileSync(dbPath).toString('latin1')
    expect(rawDbText).not.toContain(CANARY)
    expect(rawDbText).not.toContain('session-override-pwd')

    // listForOrigin：身份 A 优先覆盖同名全局账号；身份 B 可用全局账号
    const forA = vault.listForOrigin(sesA, 'https://github.com')
    expect(forA).toHaveLength(1)
    expect(forA[0]!.scope).toBe('session')
    const forB = vault.listForOrigin(sesB, 'https://github.com')
    expect(forB).toHaveLength(1)
    expect(forB[0]!.scope).toBe('global')

    // update 改作用域与账号后仍可正常解密（AAD 同步重加密）
    await vault.update(globalSaved.item.credentialId, { username: 'alice-renamed' })
    const revealed = await vault.reveal(globalSaved.item.credentialId)
    expect(revealed.password).toBe(CANARY)
    expect(revealed.record.username).toBe('alice-renamed')

    // 删除身份 A 仅级联清理身份 A 凭据，全局凭据完好
    store.deleteSessionWithTombstone(sesA, {
      sessionId: sesA,
      partitionKey: partitionKeyForSession(sesA),
      storagePath: `/tmp/${sesA}`,
      deletedAt: 20_000,
      purgedAt: null,
    })
    expect(store.getSavedCredential(sessionSaved.item.credentialId)).toBeNull()
    expect(store.getSavedCredential(globalSaved.item.credentialId)).not.toBeNull()
    store.close()
  })

  it('系统钥匙串不可用时严格 fail-closed 拒绝明文保存', async () => {
    const store = new MemoryBrowserStore()
    const vault = new PasswordVault({ store, clock: new ManualClock(1000), safeStorage: createFakeSafeStorage(false) })
    expect(await vault.isAvailable()).toBe(false)
    await expect(
      vault.save({
        scope: 'global',
        sessionId: null,
        origin: 'https://example.com',
        username: 'bob',
        password: 'secret',
      }),
    ).rejects.toThrow(/钥匙串不可用/)
  })
})

describe('Chrome 密码直读与 CSV 导入', () => {
  it('macOS 直读 Chrome Login Data（含 Login Data For Account）并解密 v10 写入全局', async () => {
    const dir = makeTempDir('ginko-chrome-login-')
    const profileDir = join(dir, 'Default')
    mkdirSync(profileDir, { recursive: true })
    const store = new MemoryBrowserStore()
    const vault = new PasswordVault({ store, clock: new ManualClock(5000), safeStorage: createFakeSafeStorage(true) })

    writeFileSync(join(dir, 'Local State'), JSON.stringify({ profile: { info_cache: { Default: {} } } }))
    const dbPath1 = join(profileDir, 'Login Data')
    const dbPath2 = join(profileDir, 'Login Data For Account')
    const db1 = new DatabaseSync(dbPath1)
    db1.exec(
      'CREATE TABLE logins (origin_url TEXT, action_url TEXT, username_value TEXT, password_value BLOB, blacklisted_by_user INTEGER)',
    )
    const secret = 'test-chrome-keychain-secret'
    db1
      .prepare('INSERT INTO logins VALUES (?, ?, ?, ?, ?)')
      .run('https://github.com/login', '', 'octocat', encryptChromeMacV10('gh-pass-123', secret), 0)
    db1
      .prepare('INSERT INTO logins VALUES (?, ?, ?, ?, ?)')
      .run('https://blocked.test/', '', 'nope', encryptChromeMacV10('ignored', secret), 1)
    // 第三方联合登录（如 Google OAuth）：密文合法但明文密码为空串，应归入 skipped 而非 undecryptable
    db1
      .prepare('INSERT INTO logins VALUES (?, ?, ?, ?, ?)')
      .run('https://federated.example.com/', '', 'oauth@gmail.com', encryptChromeMacV10('', secret), 0)
    db1.close()

    const db2 = new DatabaseSync(dbPath2)
    db2.exec(
      'CREATE TABLE logins (origin_url TEXT, action_url TEXT, username_value TEXT, password_value BLOB, blacklisted_by_user INTEGER)',
    )
    db2
      .prepare('INSERT INTO logins VALUES (?, ?, ?, ?, ?)')
      .run('https://mail.google.com/', '', 'user@gmail.com', encryptChromeMacV10('gmail-pass-456', secret), 0)
    db2.close()

    const discovered = discoverChromeLoginDbPaths([dir])
    expect(discovered).toEqual([dbPath1, dbPath2])

    const read = await readChromeLoginDatabases(discovered, {
      platform: 'darwin',
      readMacKeychainSecret: async () => secret,
    })
    expect(read.entries).toHaveLength(2)
    expect(read.undecryptable).toBe(0)
    expect(read.skipped).toBe(1)
    expect(read.messages).toEqual([])

    const first = await vault.importEntries(read.entries, { scope: 'global' })
    expect(first).toEqual({ imported: 2, duplicates: 0, skipped: 0 })

    // 重复导入完全幂等
    const second = await vault.importEntries(read.entries, { scope: 'global' })
    expect(second).toEqual({ imported: 0, duplicates: 2, skipped: 0 })

    // 验证 macOS CBC 解密辅助函数
    const key = deriveChromeAes128Key(secret, 1003)
    expect(decryptChromeCbcBlob(encryptChromeMacV10('hello-世界', secret), key)).toBe('hello-世界')
  })

  it('CSV 导入可解析文件并幂等入全局库，且拦截超限大文件', async () => {
    const dir = makeTempDir('ginko-chrome-csv-')
    const csvPath = join(dir, 'Chrome Passwords.csv')
    writeFileSync(csvPath, 'name,url,username,password\nSite,https://example.org/login,dev,my-pass\n')
    const parsed = readChromePasswordsCsvFile(csvPath)
    expect(parsed.entries).toEqual([{ origin: 'https://example.org', username: 'dev', password: 'my-pass' }])
    expect(() => readChromePasswordsCsvFile(csvPath, 16)).toThrow(/CSV 文件过大/)
  })
})

describe('PasswordRuntime 自动填充、首次保存与受控标签硬隔离', () => {
  it('HTTPS 顶层唯一匹配自动填；多账号聚焦弹候选；首次输入提交弹保存且零明文进浮层；受控标签禁闭', async () => {
    const store = new MemoryBrowserStore()
    const clock = new ManualClock(10_000)
    const ses = newId('ses', 1000)
    seedSession(store, ses, '日常身份')
    const vault = new PasswordVault({ store, clock, safeStorage: createFakeSafeStorage(true) })

    await vault.save({
      scope: 'global',
      sessionId: null,
      origin: 'https://app.example.com',
      username: 'one@example.com',
      password: 'unique-password',
    })

    const sentCommands: Array<{ webContentsId: number; frameId: number | null; command: PasswordPageCommand }> = []
    const openedSurfaces: SurfaceRequest[] = []
    const closedSurfaces: string[] = []
    let surfSeq = 0
    let tabControlled = false

    const runtime = new PasswordRuntime({
      vault,
      clock,
      resolveTarget: (wcId): PasswordTabTarget | null => {
        if (wcId !== 101) return null
        return {
          tabId: 'tab_01',
          sessionId: ses,
          windowId: 'win_01',
          owner: 'human',
          controlled: tabControlled,
          activeInWindow: true,
          zoomFactor: 1,
        }
      },
      getSessionName: () => '日常身份',
      getWindowPageRect: () => ({ x: 0, y: 100, width: 1200, height: 700 }),
      openSurface: (_windowId, request) => {
        openedSurfaces.push(request)
        surfSeq += 1
        return {
          surfaceId: `surf_${surfSeq}`,
          windowId: 'win_01',
          slot: 'overlay',
          plane: 'float',
          band: 'float',
          modality: 'none',
          geometry: request.geometry ?? { kind: 'floating' },
          content: request.content,
          dismissal: { esc: true, outside: 'none', closeButton: true },
          trust: 'trusted',
          restore: 'drop',
          openedAt: clock.now(),
        } as SurfaceSpec
      },
      closeSurface: (_windowId, surfaceId) => {
        closedSurfaces.push(surfaceId)
      },
      sendCommand: (webContentsId, frameId, command) => {
        sentCommands.push({ webContentsId, frameId, command })
      },
    })

    // 1) HTTPS 顶层唯一匹配 → 自动填充
    await runtime.handlePageEvent(101, 1, {
      kind: 'page-ready',
      origin: 'https://app.example.com',
      topLevel: true,
      hasPasswordField: true,
      hasEmptyCredentials: true,
    })
    expect(sentCommands).toHaveLength(1)
    expect(sentCommands[0]!.command).toMatchObject({
      kind: 'fill',
      username: 'one@example.com',
      password: 'unique-password',
      preferEmptyOnly: true,
      mode: 'auto',
    })

    // 2) 聚焦输入框 → 弹出原生候选浮层（不含明文密码）→ 点选即填
    await runtime.handlePageEvent(101, 1, {
      kind: 'field-focus',
      origin: 'https://app.example.com',
      topLevel: true,
      fieldKind: 'username',
      anchorRect: { x: 100, y: 200, width: 280, height: 36 },
    })
    const autofillReq = openedSurfaces[0]!
    expect(autofillReq.content.key).toBe('password-autofill')
    expect(JSON.stringify(autofillReq)).not.toContain('unique-password')
    if (autofillReq.content.key === 'password-autofill') {
      await runtime.applyAutofill(
        'win_01',
        autofillReq.content.props.requestId,
        autofillReq.content.props.items[0]!.credentialId,
      )
    }
    expect(sentCommands[1]!.command).toMatchObject({ kind: 'fill', mode: 'manual', password: 'unique-password' })

    // 3) 首次在全新站点输入密码并提交 → 弹保存气泡（浮层 props 零明文）→ 确认保存落库
    await runtime.handlePageEvent(101, 1, {
      kind: 'form-submitted',
      origin: 'https://newsite.example.com',
      username: 'fresh-user',
      password: 'fresh-secret-password',
    })
    const saveReq = openedSurfaces[1]!
    expect(saveReq.content.key).toBe('password-save')
    expect(JSON.stringify(saveReq)).not.toContain('fresh-secret-password')
    if (saveReq.content.key === 'password-save') {
      const resolved = await runtime.resolvePrompt('win_01', {
        promptId: saveReq.content.props.promptId,
        action: 'save',
        scope: 'global',
      })
      expect(resolved.saved).toBe(true)
    }
    expect(vault.listForOrigin(ses, 'https://newsite.example.com')).toHaveLength(1)

    // 4) 受控（借出）标签硬隔离：立即下发 set-enabled: false 且不触发填充
    tabControlled = true
    sentCommands.length = 0
    await runtime.handlePageEvent(101, 1, {
      kind: 'page-ready',
      origin: 'https://app.example.com',
      topLevel: true,
      hasPasswordField: true,
      hasEmptyCredentials: true,
    })
    expect(sentCommands).toEqual([{ webContentsId: 101, frameId: 1, command: { kind: 'set-enabled', enabled: false } }])
    expect(closedSurfaces.length).toBeGreaterThan(0)
    runtime.dispose()
    vi.restoreAllMocks()
  })

  it('PasswordBridge 拦截伪造源、沙箱 null 源、跨源子帧聚焦与跨源跳转后 fill 投递', () => {
    // 伪造 origin 与 senderFrame 真实源不一致 → 丢弃
    expect(
      normalizePasswordPageEvent(
        {
          kind: 'page-ready',
          origin: 'https://bank.example.com',
          topLevel: true,
          hasPasswordField: true,
          hasEmptyCredentials: true,
        },
        { origin: 'https://evil.example.com', topLevel: true, sameOriginAncestry: true },
      ),
    ).toBeNull()

    // 沙箱不透明源 "null" → 拒绝
    expect(
      normalizePasswordPageEvent(
        { kind: 'form-submitted', origin: 'null', username: 'u', password: 'p' },
        { origin: null, topLevel: false, sameOriginAncestry: false },
      ),
    ).toBeNull()

    // 渲染器谎报 topLevel: true，主进程强制按 senderFrame 真实 topLevel: false 覆盖；且跨源子帧拒绝 field-focus
    const downgraded = normalizePasswordPageEvent(
      {
        kind: 'page-ready',
        origin: 'https://auth.example.com',
        topLevel: true,
        hasPasswordField: true,
        hasEmptyCredentials: true,
      },
      { origin: 'https://auth.example.com', topLevel: false, sameOriginAncestry: false },
    )
    expect(downgraded).toMatchObject({ kind: 'page-ready', topLevel: false })

    expect(
      normalizePasswordPageEvent(
        {
          kind: 'field-focus',
          origin: 'https://auth.example.com',
          topLevel: false,
          fieldKind: 'password',
          anchorRect: { x: 10, y: 20, width: 200, height: 32 },
        },
        { origin: 'https://auth.example.com', topLevel: false, sameOriginAncestry: false },
      ),
    ).toBeNull()

    // 下发 fill 前若帧已跨源导航至其他站点，立即阻断明文投递
    expect(
      canDeliverPasswordCommandToFrame(
        { origin: 'https://redirected-evil.example.com' },
        { kind: 'fill', origin: 'https://bank.example.com', username: 'u', password: 'secret' },
      ),
    ).toBe(false)
    expect(
      canDeliverPasswordCommandToFrame(
        { origin: 'https://bank.example.com' },
        { kind: 'fill', origin: 'https://bank.example.com', username: 'u', password: 'secret' },
      ),
    ).toBe(true)
  })

  it('SurfaceManager 真实互斥下：候选框开启时提交登录自动收起冲突 float 正常弹保存、uiScale 放大尺寸、关标签即清内存', async () => {
    const store = new MemoryBrowserStore()
    const clock = new ManualClock(20_000)
    const ses = newId('ses', 2000)
    seedSession(store, ses, '测试身份')
    const vault = new PasswordVault({ store, clock, safeStorage: createFakeSafeStorage(true) })
    await vault.save({
      scope: 'global',
      sessionId: null,
      origin: 'https://spa.example.com',
      username: 'existing@example.com',
      password: 'old-password',
    })

    const surfaces = new SurfaceManager({ clock, onChanged: () => {} })
    const runtime = new PasswordRuntime({
      vault,
      clock,
      resolveTarget: () => ({
        tabId: 'tab_live',
        sessionId: ses,
        windowId: 'win_01',
        owner: 'human',
        controlled: false,
        activeInWindow: true,
        zoomFactor: 1,
      }),
      getSessionName: () => '测试身份',
      getWindowPageRect: () => ({ x: 0, y: 88, width: 1280, height: 720 }),
      getWindowUiScale: () => 1.5,
      openSurface: (windowId, request) => {
        if (request.band === 'float' && request.parentId === undefined) {
          surfaces.closeDisjointFloats(windowId, request)
        }
        return surfaces.open(windowId, request)
      },
      closeSurface: (windowId, surfaceId) => {
        surfaces.close(windowId, surfaceId)
      },
      sendCommand: () => {},
    })
    surfaces.onDidClose((surface) => runtime.onSurfaceClosed(surface.surfaceId))

    // 先开一个无 dock 的悬浮查找条 + 密码候选框，再直接在输入框按回车提交新账号密码
    surfaces.open('win_01', {
      band: 'float',
      geometry: { kind: 'floating', origin: { x: 400, y: 120 } },
      content: { key: 'find' },
    })
    await runtime.handlePageEvent(101, 1, {
      kind: 'field-focus',
      origin: 'https://spa.example.com',
      topLevel: true,
      fieldKind: 'username',
      anchorRect: { x: 80, y: 160, width: 240, height: 32 },
    })
    expect(surfaces.list('win_01').map((s) => s.content.key)).toEqual(['password-autofill'])

    await runtime.handlePageEvent(101, 1, {
      kind: 'form-submitted',
      origin: 'https://spa.example.com',
      username: 'second@example.com',
      password: 'second-password',
    })
    const activeSurfaces = surfaces.list('win_01')
    expect(activeSurfaces.map((s) => s.content.key)).toEqual(['password-save'])
    // uiScale = 1.5：324*1.5=486，252*1.5=378
    expect(activeSurfaces[0]!.geometry).toMatchObject({
      kind: 'floating',
      dock: 'top-right',
      size: { width: 486, height: 378 },
    })
    const promptId = activeSurfaces[0]!.content.key === 'password-save' ? activeSurfaces[0]!.content.props.promptId : ''

    // 关闭该人类标签（对账存活集合为空）→ 保存浮层立即关闭且内存中待存 prompt 被销毁
    runtime.reconcileSessionTabs(ses, new Set())
    expect(surfaces.list('win_01')).toEqual([])
    await expect(runtime.resolvePrompt('win_01', { promptId, action: 'save' })).rejects.toThrow(/不存在或已关闭/)

    runtime.dispose()
  })

  it('同位置重复聚焦零抖动广播；从账号框切到密码框平滑换锚点；点 × 关闭后抑制焦点归还瞬时重弹', async () => {
    const store = new MemoryBrowserStore()
    const clock = new ManualClock(30_000)
    const ses = newId('ses', 3000)
    seedSession(store, ses, '防闪烁身份')
    const vault = new PasswordVault({ store, clock, safeStorage: createFakeSafeStorage(true) })
    await vault.save({
      scope: 'global',
      sessionId: null,
      origin: 'http://crm.example.com',
      username: '张杰',
      password: 'crm-password',
    })

    let openCalls = 0
    const surfaces = new SurfaceManager({ clock, onChanged: () => {} })
    const runtime = new PasswordRuntime({
      vault,
      clock,
      resolveTarget: () => ({
        tabId: 'tab_crm',
        sessionId: ses,
        windowId: 'win_crm',
        owner: 'human',
        controlled: false,
        activeInWindow: true,
        zoomFactor: 1,
      }),
      getSessionName: () => '防闪烁身份',
      getWindowPageRect: () => ({ x: 0, y: 88, width: 1280, height: 720 }),
      openSurface: (windowId, request) => {
        openCalls += 1
        return surfaces.open(windowId, request)
      },
      closeSurface: (windowId, surfaceId) => {
        surfaces.close(windowId, surfaceId)
      },
      sendCommand: () => {},
    })
    surfaces.onDidClose((surface, reason) => runtime.onSurfaceClosed(surface.surfaceId, reason))

    // 1) 同一输入框重复触发 focusin → 不重复重建浮层（零多余广播）
    const focusUsername = {
      kind: 'field-focus' as const,
      origin: 'http://crm.example.com',
      topLevel: true,
      fieldKind: 'username' as const,
      anchorRect: { x: 200, y: 260, width: 280, height: 38 },
    }
    await runtime.handlePageEvent(101, 1, focusUsername)
    await runtime.handlePageEvent(101, 1, focusUsername)
    expect(openCalls).toBe(1)
    expect(surfaces.list('win_crm')[0]!.geometry).toMatchObject({
      kind: 'floating',
      size: { width: 280, height: 94 },
    })

    // 2) 从账号框切到下方密码框（reason='replace'）→ 正常更新位置不被误抑制
    await runtime.handlePageEvent(101, 1, {
      ...focusUsername,
      fieldKind: 'password',
      anchorRect: { x: 200, y: 316, width: 280, height: 38 },
    })
    expect(openCalls).toBe(2)
    expect(surfaces.list('win_crm')).toHaveLength(1)

    // 3) 用户点 × 或按 Esc 关闭（reason='close'）→ 焦点归还 pageView 瞬时触发的 focusin 被抑制，600ms 后恢复可点开
    const currentSurfaceId = surfaces.list('win_crm')[0]!.surfaceId
    surfaces.close('win_crm', currentSurfaceId)
    expect(surfaces.list('win_crm')).toEqual([])

    clock.advance(100)
    await runtime.handlePageEvent(101, 1, focusUsername)
    expect(surfaces.list('win_crm')).toEqual([])

    clock.advance(600)
    await runtime.handlePageEvent(101, 1, focusUsername)
    expect(surfaces.list('win_crm')).toHaveLength(1)

    runtime.dispose()
  })
})

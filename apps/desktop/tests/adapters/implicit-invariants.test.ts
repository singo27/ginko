/**
 * Section 3 适配器隐式不变量回归测试：
 * BR-SH4 (WindowHost), BR-WM3, BR-WM7, BR-DB1 (BC-15 SQLite), BR-TP1, BR-PT1,
 * BR-S5-1, BR-IMG1, BR-PLG1, BR-PLG2, BR-CDP1, BR-PRB1。
 */
import * as nodeFs from 'node:fs'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer, createConnection, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  BOOKMARK_MAX_NESTING,
  GinkoError,
  ManualClock,
  MemoryBrowserStore,
  createDefaultSessionPolicy,
  partitionKeyForSession,
  type Session,
} from '@ginko/browser-core'
import { PROBE_RESPONSE_CHANNEL, type ProbeResponse, type ShellSnapshot, type ViewPlan } from '@ginko/desktop-contracts'
import type { WebContents, WebContentsView } from 'electron'

const { ipcListeners, createdFakeViews, fakeWindows, EE } = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { EventEmitter: NodeEventEmitter } = require('node:events') as typeof import('node:events')
  return {
    ipcListeners: new Map<string, Set<(...args: unknown[]) => void>>(),
    createdFakeViews: [] as Array<{
      webContents: EventEmitter & {
        id: number
        isDestroyed: () => boolean
        isFocused: () => boolean
        focus: ReturnType<typeof vi.fn>
        close: ReturnType<typeof vi.fn>
        loadURL: ReturnType<typeof vi.fn>
        loadFile: ReturnType<typeof vi.fn>
        send: ReturnType<typeof vi.fn>
        setWindowOpenHandler: ReturnType<typeof vi.fn>
        setBackgroundThrottling: ReturnType<typeof vi.fn>
        setZoomFactor: ReturnType<typeof vi.fn>
        setVisualZoomLevelLimits: ReturnType<typeof vi.fn>
        destroy: () => void
      }
      setBackgroundColor: ReturnType<typeof vi.fn>
      setBounds: ReturnType<typeof vi.fn>
      getBounds: ReturnType<typeof vi.fn>
      setVisible: ReturnType<typeof vi.fn>
      setBorderRadius: ReturnType<typeof vi.fn>
    }>,
    fakeWindows: [] as Array<EventEmitter & Record<string, unknown>>,
    EE: NodeEventEmitter,
  }
})

let nextWcId = 100

function makeFakeView() {
  const wc = Object.assign(new EE(), {
    id: nextWcId++,
    _destroyed: false,
    isDestroyed() {
      return this._destroyed
    },
    isFocused: () => false,
    focus: vi.fn(),
    close: vi.fn(function (this: { _destroyed: boolean; emit: (ev: string) => void }) {
      // 由测试手动或延时触发 destroyed，便于验证 BR-WM7 异步销毁顺序
    }),
    loadURL: vi.fn(async () => undefined),
    loadFile: vi.fn(async () => undefined),
    send: vi.fn(),
    setWindowOpenHandler: vi.fn(),
    setBackgroundThrottling: vi.fn(),
    setZoomFactor: vi.fn(),
    setVisualZoomLevelLimits: vi.fn(),
    destroy() {
      this._destroyed = true
      this.emit('destroyed')
    },
  })
  const view = {
    webContents: wc,
    setBackgroundColor: vi.fn(),
    setBounds: vi.fn(),
    getBounds: vi.fn(() => ({ x: 0, y: 0, width: 800, height: 600 })),
    setVisible: vi.fn(),
    setBorderRadius: vi.fn(),
  }
  createdFakeViews.push(view as never)
  return view
}

vi.mock('electron', () => {
  class FakeBaseWindow extends EE {
    contentView = {
      children: [] as unknown[],
      addChildView: vi.fn(function (this: { children: unknown[] }, v: unknown) {
        this.children.push(v)
      }),
      removeChildView: vi.fn(function (this: { children: unknown[] }, v: unknown) {
        this.children = this.children.filter((x) => x !== v)
      }),
    }
    _destroyed = false
    _focused = true
    constructor() {
      super()
      fakeWindows.push(this as never)
    }
    isDestroyed = () => this._destroyed
    isFocused = () => this._focused
    isVisible = () => true
    isMaximized = () => false
    isFullScreen = () => false
    getBounds = () => ({ x: 0, y: 0, width: 1200, height: 800 })
    getContentBounds = () => ({ x: 0, y: 0, width: 1200, height: 800 })
    setTitle = vi.fn()
    setTitleBarOverlay = vi.fn()
    setWindowButtonPosition = vi.fn()
    setBackgroundColor = vi.fn()
    show = vi.fn()
    focus = vi.fn()
    close = vi.fn()
  }
  class FakeWebContentsView {
    constructor() {
      return makeFakeView()
    }
  }
  return {
    BaseWindow: FakeBaseWindow,
    WebContentsView: FakeWebContentsView,
    nativeTheme: { shouldUseDarkColors: false },
    app: { getPath: () => tmpdir() },
    session: { fromPartition: vi.fn() },
    dialog: { showOpenDialog: vi.fn() },
    ipcMain: {
      on: (channel: string, fn: (...args: unknown[]) => void) => {
        let set = ipcListeners.get(channel)
        if (!set) {
          set = new Set()
          ipcListeners.set(channel, set)
        }
        set.add(fn)
      },
      removeListener: (channel: string, fn: (...args: unknown[]) => void) => {
        ipcListeners.get(channel)?.delete(fn)
      },
    },
  }
})

import { CdpSession } from '../../src/adapters/electron/cdp-session'
import { handlePluginInvoke, type PluginIpcRuntimePort } from '../../src/adapters/electron/plugin-ipc'
import { resolvePluginUiRoot, servePluginProtocolRequest } from '../../src/adapters/electron/plugin-protocol'
import { ProbeBridge } from '../../src/adapters/electron/probe-bridge'
import { WindowHost } from '../../src/adapters/electron/window-host'
import {
  disposeImageCodecWorker,
  maskAndEncodePngBase64OffThread,
  maskAndEncodePngBase64Sync,
} from '../../src/adapters/image-codec'
import {
  PERMISSION_PROMPT_TIMEOUT_MS,
  SessionPartitionHost,
  type ElectronSessionLike,
} from '../../src/adapters/partition'
import { createInProcessSocks5LoopbackRegistry } from '../../src/adapters/socks5-loopback'
import { SqliteBrowserStore } from '../../src/adapters/sqlite-store'
import { purgePendingTombstones } from '../../src/adapters/tombstone-purge'

const tempDirs: string[] = []
function makeTempDir(prefix = 'ginko-inv-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  await disposeImageCodecWorker()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
  vi.useRealTimers()
})

function makeBasicPlan(overrides?: Partial<ViewPlan>): ViewPlan {
  const rect = { x: 200, y: 80, width: 1000, height: 720 }
  return {
    layers: [
      { slot: 'chrome', rect: { x: 0, y: 0, width: 1200, height: 800 }, visible: true },
      { slot: 'page', rect, visible: true },
      { slot: 'shield', rect: { x: 0, y: 0, width: 0, height: 0 }, visible: false },
      { slot: 'overlay', rect: { x: 0, y: 0, width: 0, height: 0 }, visible: false },
      { slot: 'notice', rect: { x: 0, y: 0, width: 0, height: 0 }, visible: false },
      { slot: 'devtools', rect: { x: 0, y: 0, width: 0, height: 0 }, visible: false },
      { slot: 'plugin', rect: { x: 0, y: 0, width: 0, height: 0 }, visible: false },
    ],
    overlay: { rect: null, catcher: null, order: [], surfaceRects: {} },
    notice: { rect: null, visible: false },
    pageVisibility: { visible: true, occludedRatio: 0, modalBlocked: false },
    focusOwner: 'page',
    generation: 1,
    ...overrides,
  }
}

describe('Section 3 适配器隐式不变量回归', () => {
  it('BR-WM3 & BR-SH4 (WindowHost)：detachPage 摘除 pageView 输入监听防跨窗泄漏；page focus 更新 lastFocusedContents 且 attachShield 立即显盾', () => {
    const prevSilent = process.env.GINKO_SELF_TEST
    delete process.env.GINKO_SELF_TEST
    try {
      const copies: string[] = []
      const w1 = new WindowHost({
        shellEntry: { kind: 'url', url: 'http://127.0.0.1:1' },
        preloadPath: '/tmp/preload.js',
        shieldPreloadPath: '/tmp/shield.js',
        title: 'W1',
        onClosed: () => {},
        onRendererGone: () => {},
        onCopyShortcut: (wid) => copies.push(wid),
      })
      const w2 = new WindowHost({
        shellEntry: { kind: 'url', url: 'http://127.0.0.1:1' },
        preloadPath: '/tmp/preload.js',
        shieldPreloadPath: '/tmp/shield.js',
        title: 'W2',
        onClosed: () => {},
        onRendererGone: () => {},
        onCopyShortcut: (wid) => copies.push(wid),
      })

      const pageView = makeFakeView() as unknown as WebContentsView
      w1.attachPage(pageView)
      w1.detachPage()
      w2.attachPage(pageView)

      // 触发 Ctrl/Cmd+C：只能路由到 W2，绝不泄漏到 W1（BR-WM3）
      ;(pageView.webContents as unknown as EventEmitter).emit(
        'before-input-event',
        { preventDefault: vi.fn() },
        {
          type: 'keyDown',
          key: 'c',
          alt: false,
          control: process.platform !== 'darwin',
          meta: process.platform === 'darwin',
        },
      )
      expect(copies).toEqual([w2.windowId])

      // BR-SH4：先应用无 shield 的 plan，再 attachShield → shield 必须立即可见并聚焦，而非回放 shield.visible=false
      w2.applyViewPlan(makeBasicPlan())
      w2.attachShield('tab_lent')
      const shieldWc = w2.shieldWebContents as unknown as { focus: ReturnType<typeof vi.fn> }
      expect(shieldWc).not.toBeNull()
      expect(shieldWc.focus).toHaveBeenCalledTimes(1)

      // 若 pageView 触发原生 focus，WindowHost 同步 lastFocusedContents，后续 applyFocus('shield') 必须重新抢回焦点
      ;(pageView.webContents as unknown as EventEmitter).emit('focus')
      w2.applyViewPlan(
        makeBasicPlan({
          layers: makeBasicPlan().layers.map((l) =>
            l.slot === 'shield' ? { ...l, rect: { x: 200, y: 80, width: 1000, height: 720 }, visible: true } : l,
          ),
          focusOwner: 'shield',
        }),
      )
      expect(shieldWc.focus).toHaveBeenCalledTimes(2)
    } finally {
      if (prevSilent !== undefined) process.env.GINKO_SELF_TEST = prevSilent
    }
  })

  it('BR-WM7：attachDevToolsView 等待旧 devtoolsView 彻底销毁后再调用 setDevToolsWebContents', async () => {
    const host = new WindowHost({
      shellEntry: { kind: 'url', url: 'http://127.0.0.1:1' },
      preloadPath: '/tmp/preload.js',
      title: 'DevToolsTest',
      onClosed: () => {},
      onRendererGone: () => {},
    })
    const events: string[] = []
    const target = {
      isDestroyed: () => false,
      closeDevTools: vi.fn(() => events.push('closeDevTools')),
      setDevToolsWebContents: vi.fn((wc: { id: number }) => events.push(`setDevTools:${wc.id}`)),
    } as unknown as WebContents

    const firstView = host.attachDevToolsView(target) as unknown as ReturnType<typeof makeFakeView>
    expect(events).toEqual([`setDevTools:${firstView.webContents.id}`])

    // 立即再次 attachDevToolsView：旧视图尚未发出 destroyed，此时绝不能同步调用第二次 setDevToolsWebContents
    const secondView = host.attachDevToolsView(target) as unknown as ReturnType<typeof makeFakeView>
    expect(events).toEqual([`setDevTools:${firstView.webContents.id}`, 'closeDevTools'])

    // 旧视图完成销毁后，经过宏任务才绑定新 devtoolsView
    firstView.webContents.destroy()
    await new Promise((r) => setTimeout(r, 20))
    expect(events).toEqual([
      `setDevTools:${firstView.webContents.id}`,
      'closeDevTools',
      `setDevTools:${secondView.webContents.id}`,
    ])
  })

  it('BR-DB1 (BC-15 SQLite)：moveBookmarkNode 计入子树高度，createBookmarkFolder 与 insertImportedTree 严守 64 层上限', () => {
    const dir = makeTempDir('ginko-sqlite-bm-')
    const store = new SqliteBrowserStore({ dbPath: join(dir, 'ginko.db'), clock: new ManualClock(1000) })
    try {
      // 建一条 40 层链路 A1..A40
      let parentA = ''
      for (let i = 1; i <= 40; i += 1) {
        const f = store.createBookmarkFolder({
          scope: 'global',
          sessionId: null,
          parentId: parentA,
          root: 'toolbar',
          title: `A${i}`,
          kind: 'folder',
        })
        parentA = f.id
      }
      // 再建一条 25 层链路 B1..B25（子树高度 = 24）
      let rootB = ''
      let parentB = ''
      for (let i = 1; i <= 25; i += 1) {
        const f = store.createBookmarkFolder({
          scope: 'global',
          sessionId: null,
          parentId: parentB,
          root: 'toolbar',
          title: `B${i}`,
          kind: 'folder',
        })
        if (i === 1) rootB = f.id
        parentB = f.id
      }
      // 把 25 层高的 B1 移到深度 40 的 A40 下 → 41 + 24 = 65 > 64，必须拒绝
      expect(() => store.moveBookmarkNode(rootB, { root: 'toolbar', parentId: parentA }, 2000)).toThrow(GinkoError)

      // 继续把 A 延长到精确 64 层，第 65 层 createBookmarkFolder 必须拒绝
      for (let i = 41; i <= BOOKMARK_MAX_NESTING; i += 1) {
        const f = store.createBookmarkFolder({
          scope: 'global',
          sessionId: null,
          parentId: parentA,
          root: 'toolbar',
          title: `A${i}`,
          kind: 'folder',
        })
        parentA = f.id
      }
      expect(() =>
        store.createBookmarkFolder({
          scope: 'global',
          sessionId: null,
          parentId: parentA,
          root: 'toolbar',
          title: 'TooDeep',
          kind: 'folder',
        }),
      ).toThrow(GinkoError)

      // insertImportedTree 挂到第 64 层下（深度 65）必须拒绝且原子回滚
      expect(() =>
        store.insertImportedTree([
          {
            scope: 'global',
            sessionId: null,
            parentId: parentA,
            root: 'toolbar',
            kind: 'url',
            title: 'DeepUrl',
            url: 'https://deep.test',
          },
        ]),
      ).toThrow(GinkoError)
    } finally {
      store.close()
    }
  })

  it('BR-TP1：tombstone-purge 通过 realpathSync 阻断父目录符号链接逃逸，并通过 lstatSync 清理悬空符号链接', async () => {
    const root = makeTempDir('ginko-tp-')
    const sessionDataDir = join(root, 'userdata')
    const outsideVictimDir = join(root, 'outside-victim')
    const sesEscape = 'ses_01jz5r2k7m8n9p0q1r2s3t4v5a'
    const sesBroken = 'ses_01jz5r2k7m8n9p0q1r2s3t4v5b'

    mkdirSync(join(outsideVictimDir, sesEscape), { recursive: true })
    mkdirSync(join(sessionDataDir, 'Partitions'), { recursive: true })
    // 1) 父目录 Partitions/session 为指向外部目录的符号链接 → 必须 skipped 且不删除外部目录
    symlinkSync(outsideVictimDir, join(sessionDataDir, 'Partitions', 'session'))

    const store1 = new MemoryBrowserStore()
    store1.insertTombstone({
      sessionId: sesEscape,
      partitionKey: partitionKeyForSession(sesEscape),
      storagePath: join(sessionDataDir, 'Partitions', 'session', sesEscape),
      deletedAt: 1000,
      purgedAt: null,
    })
    const res1 = await purgePendingTombstones({
      store: store1,
      clock: new ManualClock(2000),
      sessionDataDir,
      fs: nodeFs,
    })
    expect(res1.skipped).toHaveLength(1)
    expect(res1.purged).toHaveLength(0)
    expect(nodeFs.existsSync(join(outsideVictimDir, sesEscape))).toBe(true)

    // 2) 正常目录内的悬空符号链接（broken symlink）→ lstatSync 发现并 rmSync 清除，不误判 alreadyMissing
    const sessionDataDir2 = join(root, 'userdata2')
    const sessionsDir2 = join(sessionDataDir2, 'Partitions', 'session')
    mkdirSync(sessionsDir2, { recursive: true })
    const brokenPath = join(sessionsDir2, sesBroken)
    symlinkSync(join(root, 'does-not-exist-target'), brokenPath)
    expect(nodeFs.existsSync(brokenPath)).toBe(false)

    const store2 = new MemoryBrowserStore()
    store2.insertTombstone({
      sessionId: sesBroken,
      partitionKey: partitionKeyForSession(sesBroken),
      storagePath: brokenPath,
      deletedAt: 1000,
      purgedAt: null,
    })
    const res2 = await purgePendingTombstones({
      store: store2,
      clock: new ManualClock(3000),
      sessionDataDir: sessionDataDir2,
      fs: nodeFs,
    })
    expect(res2.purged).toEqual([sesBroken])
    expect(res2.alreadyMissing).toEqual([])
    expect(() => nodeFs.lstatSync(brokenPath)).toThrow()
  })

  it('BR-PT1：多权限请求超时落定后，首个权限迟到返回 true 绝不弹出后续僵尸权限框', async () => {
    vi.useFakeTimers()
    let permHandler!: (contents: unknown, permission: string, cb: (granted: boolean) => void, details: unknown) => void
    const fakeSession: ElectronSessionLike = {
      getStoragePath: () => '/tmp/Partitions/session/ses_01jz5r2k7m8n9p0q1r2s3t4v5a',
      clearData: async () => {},
      clearAuthCache: async () => {},
      setProxy: async () => {},
      setUserAgent: () => {},
      getUserAgent: () => 'Mozilla/5.0 Chrome/120.0.0.0',
      setPermissionRequestHandler: (h) => {
        permHandler = h
      },
      setPermissionCheckHandler: () => {},
    }
    const prompted: string[] = []
    let resolveFirst!: (allow: boolean) => void
    const host = new SessionPartitionHost({
      sessionDataDir: '/tmp',
      factory: { fromPath: () => fakeSession },
      isPermissionAllowed: () => false,
      requestPermission: (args) => {
        prompted.push(args.permission)
        if (args.permission === 'camera') {
          return new Promise<boolean>((r) => {
            resolveFirst = r
          })
        }
        return Promise.resolve(true)
      },
    })
    const ses: Session = {
      id: 'ses_01jz5r2k7m8n9p0q1r2s3t4v5a',
      name: 'S',
      color: 'crimson',
      platform: 'generic',
      proxy: { mode: 'direct' },
      partitionKey: partitionKeyForSession('ses_01jz5r2k7m8n9p0q1r2s3t4v5a'),
      storagePath: '/tmp/Partitions/session/ses_01jz5r2k7m8n9p0q1r2s3t4v5a',
      health: 'unknown',
      identityFingerprint: 'generic',
      identityEpoch: 0,
      policy: createDefaultSessionPolicy(),
      createdAt: 1,
      lastUsedAt: 1,
    }
    await host.mount(ses)

    const cb = vi.fn()
    permHandler({}, 'media', cb, {
      requestingUrl: 'https://meet.example',
      mediaTypes: ['video', 'audio'],
    })
    expect(prompted).toEqual(['camera'])

    // 推进到超时 → cb(false) 落定
    await vi.advanceTimersByTimeAsync(PERMISSION_PROMPT_TIMEOUT_MS * 2 + 10)
    expect(cb).toHaveBeenCalledTimes(1)
    expect(cb).toHaveBeenCalledWith(false)

    // 迟到的 camera 批准不得触发 microphone 僵尸询问
    resolveFirst(true)
    await Promise.resolve()
    await Promise.resolve()
    expect(prompted).toEqual(['camera'])
  })

  it('BR-S5-1：SOCKS5 loopback closeServer 销毁客户端时同步关闭对端上游 TCP socket，零上游泄漏', async () => {
    const upstreamSockets = new Set<Socket>()
    const upstreamClosed = new Promise<void>((resolve) => {
      // 由下方监听解析
      void resolve
    })
    void upstreamClosed
    let onUpstreamClosed!: () => void
    const upstreamClosedP = new Promise<void>((r) => {
      onUpstreamClosed = r
    })
    const upstreamServer = createServer((sock) => {
      upstreamSockets.add(sock)
      sock.on('close', () => {
        upstreamSockets.delete(sock)
        if (upstreamSockets.size === 0) onUpstreamClosed()
      })
      let stage = 0
      sock.on('data', () => {
        if (stage === 0) {
          stage = 1
          sock.write(Buffer.from([0x05, 0x02]))
        } else if (stage === 1) {
          stage = 2
          sock.write(Buffer.from([0x01, 0x00]))
        } else if (stage === 2) {
          stage = 3
          sock.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 80]))
        }
      })
    })
    await new Promise<void>((resolve) => upstreamServer.listen(0, '127.0.0.1', resolve))
    const upstreamPort = (upstreamServer.address() as { port: number }).port

    const registry = createInProcessSocks5LoopbackRegistry()
    try {
      const handle = await registry.ensure('pxp_1', {
        host: '127.0.0.1',
        port: upstreamPort,
        username: 'u',
        password: 'p',
      })
      const client = createConnection({ host: '127.0.0.1', port: handle.localPort })
      await new Promise<void>((resolve, reject) => {
        client.once('error', reject)
        client.once('connect', () => {
          const auth = Buffer.from(`${handle.localAuth.username}:${handle.localAuth.password}`, 'utf8').toString(
            'base64',
          )
          client.write(
            `CONNECT 127.0.0.1:80 HTTP/1.1\r\nHost: 127.0.0.1:80\r\nProxy-Authorization: Basic ${auth}\r\n\r\n`,
          )
          let head = ''
          client.on('data', (chunk) => {
            head += chunk.toString('latin1')
            if (head.includes('\r\n\r\n')) {
              if (head.startsWith('HTTP/1.1 200 ')) resolve()
              else reject(new Error(`unexpected proxy response: ${head}`))
            }
          })
        })
      })
      expect(upstreamSockets.size).toBe(1)
      // 关闭 loopback server：client socket 销毁时必须连带销毁上游 socket
      await registry.close('pxp_1')
      await Promise.race([
        upstreamClosedP,
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error('upstream socket leaked')), 1500)),
      ])
      expect(upstreamSockets.size).toBe(0)
      client.destroy()
    } finally {
      await registry.closeAll()
      await new Promise<void>((resolve) => upstreamServer.close(() => resolve()))
    }
  })

  it('BR-IMG1：maskAndEncodePngBase64OffThread 不 detach 调用方 bitmap buffer，同步降级可用', async () => {
    const bitmap = new Uint8Array(4 * 4 * 4)
    bitmap.fill(255)
    const b64 = await maskAndEncodePngBase64OffThread({
      bitmap,
      width: 4,
      height: 4,
      rects: [{ x: 0, y: 0, width: 2, height: 2 }],
    })
    expect(b64.length).toBeGreaterThan(0)
    // 原 buffer 必须仍完好（byteLength === 64），同步降级可正常编码
    expect(bitmap.byteLength).toBe(64)
    const syncB64 = maskAndEncodePngBase64Sync({
      bitmap,
      width: 4,
      height: 4,
      rects: [{ x: 0, y: 0, width: 2, height: 2 }],
    })
    expect(syncB64).toBe(b64)
  })

  it('BR-PLG1：ginko-pkg:// 拒绝越界符号链接文件，且 resolvePluginUiRoot 拒绝含 / 或 .. 的恶意 activeVersion', async () => {
    const root = makeTempDir('ginko-plg1-')
    const userDataDir = join(root, 'user-data')
    const uiDir = join(userDataDir, 'packages', 'alpha@1.0.0', 'ui')
    mkdirSync(uiDir, { recursive: true })
    const secretFile = join(root, 'host-secret.txt')
    writeFileSync(secretFile, 'SUPER_SECRET')
    writeFileSync(join(uiDir, 'index.html'), '<h1>ok</h1>')
    symlinkSync(secretFile, join(uiDir, 'leak.txt'))

    // 符号链接指向 ui 根目录外部 → 必须 403
    const leakRes = await servePluginProtocolRequest('alpha', 'ginko-pkg://alpha/leak.txt', () => uiDir)
    expect(leakRes.status).toBe(403)
    expect(await leakRes.text()).not.toContain('SUPER_SECRET')

    // registry.json 含恶意 activeVersion（../../outside）→ 打包态 fail-closed 返回 null，开发态绝不逃逸解析到外部目录
    const outsideUi = join(root, 'evil', 'ui')
    mkdirSync(outsideUi, { recursive: true })
    writeFileSync(
      join(userDataDir, 'packages', 'registry.json'),
      JSON.stringify({ activeVersions: { alpha: '../../evil' } }),
    )
    const resolvedProd = resolvePluginUiRoot('alpha', { userDataDir, env: {} })
    expect(resolvedProd).toBeNull()
    const resolvedDev = resolvePluginUiRoot('alpha', { userDataDir, isPackaged: false, env: {} })
    expect(resolvedDev).toBe(uiDir)
    expect(resolvedDev).not.toBe(outsideUi)
  })

  it('BR-PLG2：未启动插件被 isPackageStarted 门禁拒绝；已安装本地包不并入远端 catalog latestVer origins', async () => {
    const snap = {
      revision: 1,
      app: {
        installedPackages: [
          {
            id: 'alpha',
            origins: ['https://fxg.portal-alpha.com'],
          },
        ],
        packageStore: {
          catalog: {
            packages: [
              {
                id: 'alpha',
                latest: '2.0.0',
                versions: [
                  {
                    version: '2.0.0',
                    summary: { origins: ['https://fxg.portal-alpha.com', 'https://untrusted-new.example'] },
                  },
                ],
              },
            ],
          },
        },
      },
      sessions: [],
      windows: [],
      window: { surfaces: [], viewMode: { kind: 'browse' } },
    } as unknown as ShellSnapshot

    let started = false
    const invokeHuman = vi.fn(async () => ({ ok: true as const, data: {} }))
    const port: PluginIpcRuntimePort = {
      resolveSender: () => ({ windowId: 'w1', packageId: 'alpha' }),
      snapshotFor: () => snap,
      isCapabilityBound: () => true,
      isPackageStarted: () => started,
      invokeHuman,
      windowHandleFor: () => null,
    }
    const binding = { windowId: 'w1', packageId: 'alpha' }

    // 1) 未启动插件调用 SAFE_BROWSER_CAPABILITIES / tab_open / platform.* → 一律 GRANT_DENIED
    const stoppedRes = await handlePluginInvoke(port, binding, 'tab_close', { tabId: 't1' })
    expect(stoppedRes.ok).toBe(false)
    if (!stoppedRes.ok) expect(stoppedRes.error.code).toBe('GRANT_DENIED')
    expect(invokeHuman).not.toHaveBeenCalled()

    // 2) 启动后：本地已安装包不并入远端 catalog latestVer 的 untrusted-new.example
    started = true
    const remoteOriginTab = await handlePluginInvoke(port, binding, 'tab_open', {
      sessionId: 'ses_1',
      url: 'https://untrusted-new.example/admin',
    })
    expect(remoteOriginTab.ok).toBe(false)
    if (!remoteOriginTab.ok) expect(remoteOriginTab.error.code).toBe('GRANT_DENIED')
  })

  it('BR-CDP1：写端点拦截覆盖已有与新附加 OOPIF 子目标，透传 sessionId 放行/拒绝，且 failAllPausedRequests 并发执行', async () => {
    const messageListeners = new Set<(ev: unknown, method: string, params: unknown, sessionId?: string) => void>()
    const commands: Array<{ method: string; params: Record<string, unknown>; sessionId?: string }> = []
    let concurrentFails = 0
    let maxConcurrentFails = 0

    const fakeWc = {
      debugger: {
        attach: vi.fn(),
        detach: vi.fn(),
        on: (ev: string, fn: never) => {
          if (ev === 'message') messageListeners.add(fn)
        },
        removeListener: (ev: string, fn: never) => {
          if (ev === 'message') messageListeners.delete(fn)
        },
        sendCommand: vi.fn(async (method: string, params: Record<string, unknown> = {}, sessionId?: string) => {
          commands.push({ method, params, ...(sessionId !== undefined ? { sessionId } : {}) })
          if (method === 'Fetch.failRequest') {
            concurrentFails += 1
            maxConcurrentFails = Math.max(maxConcurrentFails, concurrentFails)
            await new Promise((r) => setTimeout(r, 20))
            concurrentFails -= 1
          }
          return {}
        }),
      },
    } as unknown as WebContents

    const emitMsg = (method: string, params: unknown, sessionId?: string) => {
      for (const fn of [...messageListeners]) fn({}, method, params, sessionId)
    }

    const cdp = new CdpSession(fakeWc)
    cdp.attach()
    await cdp.enableRequestInterception(async (details) => (details.url.includes('/hold') ? 'hold' : 'continue'))

    // 新附加跨源 OOPIF iframe → 自动下发 Fetch.enable(childSessionId)
    emitMsg('Target.attachedToTarget', {
      sessionId: 'oopif_sid_1',
      targetInfo: { targetId: 'tgt_1', type: 'iframe', url: 'https://pay.cross-origin.test/checkout' },
    })
    await Promise.resolve()
    expect(commands).toContainEqual({
      method: 'Fetch.enable',
      params: { patterns: [{ urlPattern: '*', requestStage: 'Request' }] },
      sessionId: 'oopif_sid_1',
    })

    // OOPIF 发出写请求（continue）→ Fetch.continueRequest 必须携带 sessionId: 'oopif_sid_1'
    emitMsg(
      'Fetch.requestPaused',
      {
        requestId: 'req_oopif_ok',
        request: { url: 'https://pay.cross-origin.test/ping', method: 'POST' },
        resourceType: 'Fetch',
      },
      'oopif_sid_1',
    )
    await new Promise((r) => setTimeout(r, 10))
    expect(commands).toContainEqual({
      method: 'Fetch.continueRequest',
      params: { requestId: 'req_oopif_ok' },
      sessionId: 'oopif_sid_1',
    })

    // 多个挂起请求（含 OOPIF）→ failAllPausedRequests 必须并发 fail 且透传 sessionId
    emitMsg(
      'Fetch.requestPaused',
      {
        requestId: 'req_h1',
        request: { url: 'https://pay.cross-origin.test/hold/1', method: 'POST' },
        resourceType: 'Fetch',
      },
      'oopif_sid_1',
    )
    emitMsg('Fetch.requestPaused', {
      requestId: 'req_h2',
      request: { url: 'https://main.test/hold/2', method: 'POST' },
      resourceType: 'Fetch',
    })
    await new Promise((r) => setTimeout(r, 10))
    await cdp.failAllPausedRequests('BlockedByClient')
    expect(maxConcurrentFails).toBe(2)
    expect(commands).toContainEqual({
      method: 'Fetch.failRequest',
      params: { requestId: 'req_h1', errorReason: 'BlockedByClient' },
      sessionId: 'oopif_sid_1',
    })
    expect(commands).toContainEqual({
      method: 'Fetch.failRequest',
      params: { requestId: 'req_h2', errorReason: 'BlockedByClient' },
    })

    // 未导航离屏 WebContents（getURL() === ''）：enableRequestInterception 推迟 Target.setAutoAttach 到首次 did-navigate
    const blankCommands: string[] = []
    const blankWc = Object.assign(new EE(), {
      getURL: () => '',
      debugger: {
        attach: vi.fn(),
        detach: vi.fn(),
        on: vi.fn(),
        removeListener: vi.fn(),
        sendCommand: vi.fn(async (method: string) => {
          blankCommands.push(method)
          return {}
        }),
      },
    }) as unknown as WebContents
    const blankCdp = new CdpSession(blankWc)
    blankCdp.attach()
    await blankCdp.enableRequestInterception(async () => 'continue')
    expect(blankCommands).toContain('Fetch.enable')
    expect(blankCommands).not.toContain('Target.setAutoAttach')
    ;(blankWc as unknown as EventEmitter).emit('did-navigate')
    await new Promise((r) => setTimeout(r, 5))
    expect(blankCommands).toContain('Target.setAutoAttach')
    blankCdp.detach()
  })

  it('BR-PRB1：ProbeBridge 在 mainFrame 为 null / undefined / detached 时 fail-closed，且拒绝伪造 senderFrame 响应', async () => {
    const bridge = new ProbeBridge({ clock: new ManualClock(1000), timeoutMs: 80 })
    try {
      const wcNull = { id: 1, isDestroyed: () => false, mainFrame: null, send: vi.fn() } as unknown as WebContents
      const wcUndef = { id: 2, isDestroyed: () => false, mainFrame: undefined, send: vi.fn() } as unknown as WebContents
      await expect(bridge.ping(wcNull)).rejects.toMatchObject({ code: 'STAGE_UNAVAILABLE' })
      await expect(bridge.ping(wcUndef)).rejects.toMatchObject({ code: 'STAGE_UNAVAILABLE' })

      // 即便在纯 Node 无 mainFrame 桩下，带伪造 senderFrame.frameTreeNodeId 的响应也必须被忽略
      let capturedReqId = ''
      const wcBare = {
        id: 3,
        isDestroyed: () => false,
        send: (_ch: string, payload: { requestId: string }) => {
          capturedReqId = payload.requestId
        },
      } as unknown as WebContents
      const p = bridge.ping(wcBare)
      const spoofed: ProbeResponse = { requestId: capturedReqId, ok: true, result: { docGen: 'evil' } }
      for (const fn of [...(ipcListeners.get(PROBE_RESPONSE_CHANNEL) ?? [])]) {
        fn({ sender: { id: 3 }, senderFrame: { frameTreeNodeId: 999 } }, spoofed)
      }
      await expect(p).rejects.toMatchObject({ code: 'STAGE_UNAVAILABLE' })
    } finally {
      bridge.dispose()
    }
  })
})

/**
 * `ginko-pkg://` 协议静态资源防穿越/CSP 与 `IPC_PLUGIN_*` 窄白名单/冷启动就绪等待单测。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ShellSnapshot } from '@ginko/desktop-contracts'
import {
  buildPluginHostState,
  handlePluginInvoke,
  handlePluginPickFile,
  handlePluginToggleInbox,
  type PluginIpcRuntimePort,
} from '../../src/adapters/electron/plugin-ipc'
import {
  PLUGIN_CSP,
  resolvePluginUiRoot,
  servePluginProtocolRequest,
} from '../../src/adapters/electron/plugin-protocol'

vi.mock('electron', () => ({
  session: { fromPartition: vi.fn() },
  dialog: { showOpenDialog: vi.fn() },
}))

const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ginko-pkg-proto-'))
  tempDirs.push(dir)
  return dir
}

function makeSnapshot(overrides?: Partial<ShellSnapshot['app']>): ShellSnapshot {
  return {
    revision: 1,
    app: {
      name: 'Ginko',
      version: '0.2.1',
      platform: 'linux',
      effectiveTheme: 'dark',
      isDefaultBrowser: false,
      defaultBrowserPrompted: true,
      preferences: {
        themePreference: 'dark',
        uiScale: 1,
        bookmarkBarVisible: false,
        defaultBookmarkScope: 'global',
        defaultSearchEngine: 'bing',
        closeBehavior: 'quit',
        addressBarPins: [],
      },
      startedPackageIds: ['alpha'],
      installedPackages: [
        {
          id: 'alpha',
          version: 'alpha@1.3.0',
          activeVersion: '1.3.0',
          availableLocalVersions: ['1.3.0'],
          hash: 'sha256:abc',
          source: 'official-store',
          installedAt: '2026-12-15T00:00:00Z',
          name: '示例甲工作台',
          shortBadge: '甲',
          accent: 'rose',
          badgeClass: 'shell-package-badge-rose',
          description: '示例甲协同工作台',
          category: 'tools',
          portals: [{ name: '甲工作台后台', url: 'https://console.alpha.example', desc: '管理后台' }],
          scripts: [],
          origins: ['https://console.alpha.example', 'https://analytics.alpha.example'],
          permissions: [],
          hasUpdate: false,
        },
      ],
      companionStates: [
        {
          companionId: 'alpha-rpa',
          packageId: 'alpha',
          version: '1.3.0',
          processState: 'running',
          online: true,
          heartbeatAt: 1000,
          restarts: 0,
          plans: [],
          registeredTools: ['alpha_query'],
        },
      ],
      mcpSocketPath: '',
      mcpBridgePath: '',
      lastRunClean: true,
      trayAvailable: false,
      ...overrides,
    },
    sessions: [
      {
        id: 'ses_1',
        name: '示例甲主账号',
        color: 'jade',
        platform: 'alpha',
        health: 'ok',
        lastUsedAt: 100,
        pinned: false,
        pendingCount: 0,
      },
    ],
    windows: [],
    window: {
      windowId: 'win_1',
      activeSessionId: 'ses_1',
      tabs: [],
      activeTabId: null,
      maxVisibleTabsPerSession: 50,
      activeTabBookmarked: false,
      viewMode: { kind: 'workspace', packageId: 'alpha', panel: 'overview' },
      surfaces: [],
      loading: false,
      canGoBack: false,
      canGoForward: false,
      find: { open: false, query: '', matches: 0, activeMatchOrdinal: 0 },
      agentTabs: [],
      downloads: [],
      bookmarksRevision: 0,
      mirroringTabId: null,
      inboxCount: 3,
      runningCount: 0,
      decisions: [],
    },
  }
}

describe('ginko-pkg:// 协议静态资源解析、CSP 与路径穿越防御', () => {
  it('开发态按 env → 已安装包 activeVersion → 开发态 plugins/<id>/dist/ui 解析；生产态 fail-closed 仅允许已安装包并忽略环境变量', () => {
    const root = makeTempDir()
    const userDataDir = join(root, 'user-data')
    const appPath = join(root, 'repo', 'apps', 'desktop')
    const devUi = join(root, 'repo', 'plugins', 'alpha', 'dist', 'ui')
    const installedUi = join(userDataDir, 'packages', 'alpha@1.3.0', 'ui')
    const envUi = join(root, 'env-override-ui')

    mkdirSync(devUi, { recursive: true })
    expect(resolvePluginUiRoot('alpha', { userDataDir, isPackaged: false, appPath, env: {} })).toBe(devUi)
    // 生产打包态（缺省 isPackaged !== false）必须拒绝加载未验签开发目录
    expect(resolvePluginUiRoot('alpha', { userDataDir, appPath, env: {} })).toBeNull()

    mkdirSync(installedUi, { recursive: true })
    writeFileSync(
      join(userDataDir, 'packages', 'registry.json'),
      JSON.stringify({ activeVersions: { alpha: '1.3.0' } }),
    )
    expect(resolvePluginUiRoot('alpha', { userDataDir, isPackaged: false, appPath, env: {} })).toBe(installedUi)

    mkdirSync(envUi, { recursive: true })
    expect(
      resolvePluginUiRoot('alpha', {
        userDataDir,
        isPackaged: false,
        appPath,
        env: { GINKO_PLUGIN_UI_DIR_ALPHA: envUi },
      }),
    ).toBe(envUi)
    // 生产打包态必须硬忽略 GINKO_PLUGIN_UI_DIR_<ID> 环境变量劫持，仅返回已验签目录
    expect(
      resolvePluginUiRoot('alpha', {
        userDataDir,
        isPackaged: true,
        appPath,
        env: { GINKO_PLUGIN_UI_DIR_ALPHA: envUi },
      }),
    ).toBe(installedUi)
    expect(resolvePluginUiRoot('../evil', { userDataDir, isPackaged: false, env: {} })).toBeNull()
  })

  it('返回正确 MIME 与严格 CSP，拒绝跨包 hostname 与 .. 路径穿越', async () => {
    const uiDir = makeTempDir()
    mkdirSync(join(uiDir, 'assets'), { recursive: true })
    writeFileSync(join(uiDir, 'index.html'), '<!doctype html><title>Alpha</title>')
    writeFileSync(join(uiDir, 'assets', 'app.js'), 'console.log("ok")')
    writeFileSync(join(uiDir, '..', 'secret-outside.txt'), 'top-secret')

    const okHtml = await servePluginProtocolRequest('alpha', 'ginko-pkg://alpha/', () => uiDir)
    expect(okHtml.status).toBe(200)
    expect(okHtml.headers.get('content-type')).toBe('text/html; charset=utf-8')
    expect(okHtml.headers.get('content-security-policy')).toBe(PLUGIN_CSP)
    expect(await okHtml.text()).toContain('<title>Alpha</title>')

    const okJs = await servePluginProtocolRequest('alpha', 'ginko-pkg://alpha/assets/app.js', () => uiDir)
    expect(okJs.status).toBe(200)
    expect(okJs.headers.get('content-type')).toBe('text/javascript; charset=utf-8')

    // 跨包 hostname 越权访问 → 403
    const crossPkg = await servePluginProtocolRequest('alpha', 'ginko-pkg://mentor/index.html', () => uiDir)
    expect(crossPkg.status).toBe(403)

    // 编码绕过 .. 路径穿越 → 403 / 无法跳出根目录
    const traversal = await servePluginProtocolRequest(
      'alpha',
      'ginko-pkg://alpha/%2e%2e/secret-outside.txt',
      () => uiDir,
    )
    expect(traversal.status).toBe(403)
  })
})

describe('IPC_PLUGIN_* 窄桥白名单、冷启等待与宿主状态投影', () => {
  it('buildPluginHostState 准确投影主题、身份色、收件箱计数与当前激活路由', () => {
    const snap = makeSnapshot()
    const state = buildPluginHostState(snap, 'alpha')
    expect(state).toMatchObject({
      packageId: 'alpha',
      theme: 'dark',
      identityColor: 'jade',
      inboxCount: 3,
      inboxOpen: false,
      activeRoute: 'overview',
    })
    expect(state.display?.name).toBe('示例甲工作台')
    expect(state.companion?.companionId).toBe('alpha-rpa')
    expect(state.sessions).toHaveLength(1)
  })

  it('严格实施五类窄白名单、tab_open origin 校验 + activate 切回浏览态，以及伴生冷启动等待', async () => {
    const humanCalls: Array<{ cap: string; payload: unknown }> = []
    let dynamicBound = false
    const snap = makeSnapshot({
      companionStates: [
        {
          companionId: 'alpha-rpa',
          packageId: 'alpha',
          version: '1.3.0',
          processState: 'starting',
          online: false,
          restarts: 0,
          plans: [],
        },
      ],
    })
    const port: PluginIpcRuntimePort = {
      resolveSender: () => ({ windowId: 'win_1', packageId: 'alpha' }),
      snapshotFor: () => snap,
      isCapabilityBound: (id) => id === 'alpha_query' && dynamicBound,
      isPackageStarted: (pkg) => pkg === 'alpha',
      invokeHuman: async (cap, payload) => {
        humanCalls.push({ cap, payload })
        if (cap === 'tab_open') return { ok: true, data: { tabId: 'tab_99' } }
        return { ok: true, data: { executed: cap } }
      },
      windowHandleFor: () => null,
      showOpenDialog: async () => ({ canceled: false, filePaths: ['/tmp/收支分析.xlsx'] }),
      coldStartWaitMs: 500,
    }
    const binding = { windowId: 'win_1', packageId: 'alpha' }

    // 1) 冷启动等待：120ms 后伴生注册 alpha_query，调用零报错等待就绪后直通
    setTimeout(() => {
      dynamicBound = true
    }, 100)
    const coldRes = await handlePluginInvoke(port, binding, 'alpha_query', { entityRef: 'workspace.shop:1' })
    expect(coldRes).toEqual({ ok: true, data: { executed: 'alpha_query' } })

    // 2) 越权调用其他包动态工具 / 高危宿主能力 → 一律 GRANT_DENIED
    const otherPkg = await handlePluginInvoke(port, binding, 'mentor.query', {})
    expect(otherPkg.ok).toBe(false)
    if (!otherPkg.ok) expect(otherPkg.error.code).toBe('GRANT_DENIED')

    const evalDenied = await handlePluginInvoke(port, binding, 'page_evaluate', { expression: '1+1' })
    expect(evalDenied.ok).toBe(false)
    if (!evalDenied.ok) expect(evalDenied.error.code).toBe('GRANT_DENIED')

    const settingsDenied = await handlePluginInvoke(port, binding, 'settings_update', {})
    expect(settingsDenied.ok).toBe(false)

    // 3) platform.* 必须锁定 packageId === 'alpha'
    const probeWrongPkg = await handlePluginInvoke(port, binding, 'platform_identityProbe', {
      packageId: 'mentor',
      sessionId: 'ses_1',
      platformId: 'mentor',
    })
    expect(probeWrongPkg.ok).toBe(false)
    const probeRightPkg = await handlePluginInvoke(port, binding, 'platform_identityProbe', {
      packageId: 'alpha',
      sessionId: 'ses_1',
      platformId: 'alpha',
    })
    expect(probeRightPkg.ok).toBe(true)

    // 4) tab_open 强制校验 manifest.origins 白名单；activate: true 时自动切回 browse 视图
    const evilTab = await handlePluginInvoke(port, binding, 'tab_open', {
      sessionId: 'ses_1',
      url: 'https://evil.example.com/phish',
      activate: true,
    })
    expect(evilTab.ok).toBe(false)

    humanCalls.length = 0
    const goodTab = await handlePluginInvoke(port, binding, 'tab_open', {
      sessionId: 'ses_1',
      url: 'https://console.alpha.example/dashboard',
      activate: true,
    })
    expect(goodTab).toEqual({ ok: true, data: { tabId: 'tab_99' } })
    expect(humanCalls.map((c) => c.cap)).toEqual(['tab_open', 'ui_setViewMode'])
    expect(humanCalls[1]?.payload).toEqual({ mode: { kind: 'browse' } })

    // 5) 安全浏览器联动白名单放行只读 proxy_profile_list（新建身份选代理，零账密字段）
    const proxyRes = await handlePluginInvoke(port, binding, 'proxy_profile_list', {})
    expect(proxyRes).toEqual({ ok: true, data: { executed: 'proxy_profile_list' } })

    // 6) pickFile 与 toggleInbox
    const picked = await handlePluginPickFile(port, binding, {})
    expect(picked).toEqual({ canceled: false, path: '/tmp/收支分析.xlsx', name: '收支分析.xlsx' })

    humanCalls.length = 0
    await handlePluginToggleInbox(port, binding)
    expect(humanCalls[0]?.cap).toBe('ui_openSurface')
  })
})

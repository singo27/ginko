/**
 * Wave 1A 安全审计持久化、写闸门 OPTIONS 放行与 grant_request 防提权单测。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '../../src/main/bedrock/api'
import { GinkoError, ManualClock, MemoryBrowserStore } from '@ginko/browser-core'
import { PLUGIN_READ_CAPABILITY } from '@ginko/control-plane'
import { ChromeImporter } from '../../src/adapters/electron/chrome-import'
import { SessionPartitionHost } from '../../src/adapters/partition'
import { createBedrockContext } from '../../src/main/bedrock/context'
import { requestGrant } from '../../src/main/plugins/control-mcp/grants'
import { createWriteGateResolver, type GatePending } from '../../src/main/plugins/write-gate/resolver'

vi.mock('electron', () => {
  const nativeTheme = {
    shouldUseDarkColors: false,
    themeSource: 'system' as string,
    on: () => nativeTheme,
    off: () => nativeTheme,
  }
  const ipcBus = {
    on: () => ipcBus,
    off: () => ipcBus,
    once: () => ipcBus,
    removeListener: () => ipcBus,
    handle: () => {},
    removeHandler: () => {},
  }
  return {
    app: { getPath: () => '/tmp', getVersion: () => '0.0.0-test', setName: () => {} },
    ipcMain: ipcBus,
    nativeTheme,
    nativeImage: { createEmpty: () => ({ isEmpty: () => true }) },
    Menu: { buildFromTemplate: () => ({ popup: () => {} }) },
    clipboard: { readText: () => '', writeText: () => {} },
  }
})

const cleanupDirs: string[] = []

afterEach(() => {
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

describe('安全审计持久化白名单、写闸门 OPTIONS 放行与 grant_request 防提权', () => {
  it('PERSISTED_SECURITY_AUDITS 将 page_console_read / page_network_read / lend.cross_origin_reclaimed 落盘进审计链', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ginko-sec-audit-'))
    cleanupDirs.push(dir)
    const clock = new ManualClock(1_700_000_000_000)
    const store = new MemoryBrowserStore()
    const partitions = new SessionPartitionHost({
      sessionDataDir: dir,
      factory: { fromPath: () => ({}) as never },
      isPermissionAllowed: () => false,
    })
    const handle = createBedrockContext({
      store,
      clock,
      partitions,
      paths: {
        userDataDir: dir,
        sessionDataDir: dir,
        shellEntry: { type: 'file', path: join(dir, 'index.html') },
        preloadPath: join(dir, 'preload.cjs'),
        mcpSocketPath: '',
        mcpBridgePath: '',
        trayIconPath: join(dir, 'tray.png'),
      },
      bootFlags: { lastRunClean: true, bookmarksTreeUpgraded: false },
      chromeImporter: new ChromeImporter({ store, clock }),
      auditDir: join(dir, 'audit'),
    })

    handle.core.onAudit({
      type: 'page_console_read',
      clientId: 'harness:1',
      sessionId: 'ses_1',
      tabId: 'tab_1',
      count: 3,
    })
    handle.core.onAudit({
      type: 'page_network_read',
      clientId: 'harness:1',
      sessionId: 'ses_1',
      tabId: 'tab_1',
      count: 5,
    })
    handle.core.onAudit({
      type: 'lend.cross_origin_reclaimed',
      clientId: 'harness:1',
      sessionId: 'ses_1',
      tabId: 'tab_1',
      fromOrigin: 'https://shop.example.com',
      toOrigin: 'https://evil.example.com',
    })

    const rows = handle.core.auditLog.readAll()
    const byCap = new Map(rows.map((row) => [row.capability, row]))
    expect(byCap.get('event.page_console_read')?.tier).toBe('read')
    expect(byCap.get('event.page_network_read')?.tier).toBe('read')
    expect(byCap.get('event.lend.cross_origin_reclaimed')?.tier).toBe('system')
  })

  it('write-gate resolver 对未命中规则的 GET / HEAD / OPTIONS 不记 unclassified_non_get，POST 仍记录', async () => {
    const audits: Array<{ type: string; [key: string]: unknown }> = []
    const ctx = {
      writeGateSource: { getRules: () => [] },
      core: {
        onAudit: (event: { type: string; [key: string]: unknown }) => audits.push(event),
      },
    } as unknown as Context
    const pending: GatePending = new Map()
    const resolver = createWriteGateResolver(ctx, pending)

    for (const method of ['GET', 'HEAD', 'OPTIONS', 'options']) {
      const disposition = await resolver.handleGatedRequest('tab_1', {
        requestId: `req_${method}`,
        method,
        url: 'https://api.example.com/preflight',
        resourceType: 'fetch',
      })
      expect(disposition).toBe('continue')
    }
    expect(audits).toHaveLength(0)

    const postDisposition = await resolver.handleGatedRequest('tab_1', {
      requestId: 'req_post',
      method: 'POST',
      url: 'https://api.example.com/orders',
      resourceType: 'fetch',
    })
    expect(postDisposition).toBe('continue')
    expect(audits).toHaveLength(1)
    expect(audits[0]).toMatchObject({
      type: 'unclassified_non_get',
      tabId: 'tab_1',
      method: 'POST',
      origin: 'https://api.example.com',
      path: '/orders',
    })
  })

  it('requestGrant 拒绝申请 plugin:*:read 防提权', async () => {
    const ctx = {
      sessionHost: { sessions: { has: () => true } },
    } as unknown as Context

    await expect(
      requestGrant(ctx, 'harness:evil', {
        capabilities: [PLUGIN_READ_CAPABILITY],
        scope: { sessions: ['ses_1'], origins: ['https://example.com'] },
        reason: 'escalate',
      }),
    ).rejects.toThrow(GinkoError)
  })
})

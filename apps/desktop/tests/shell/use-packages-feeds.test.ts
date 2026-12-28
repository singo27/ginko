/**
 * `usePackages` 官方多源订阅 CRUD + `pkg_store_refresh(feedId)` + `packageDisplay` 安全链接单测（`docs/design/03-packages/packages.md`）。
 */
import { createPinia, setActivePinia } from 'pinia'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_PACKAGE_REGISTRY_URL,
  OFFICIAL_PUBLIC_FEED_ID,
  type PackageFeedConfig,
  type PackageFeedRuntimeStatus,
  type ShellBridge,
} from '@ginko/desktop-contracts'
import {
  isPrivateShowcaseEntry,
  resolveAuthorContact,
  safeAuthorHref,
  safeExternalHttpUrl,
} from '../../src/shell/composables/packageDisplay'
import { resetAllShellComposables } from '../../src/shell/composables/reset'
import { usePackages } from '../../src/shell/composables/usePackages'

const OFFICIAL_FEED: PackageFeedConfig = {
  id: OFFICIAL_PUBLIC_FEED_ID,
  name: '官方公开源',
  url: DEFAULT_PACKAGE_REGISTRY_URL,
  enabled: true,
  trustMode: 'official',
  builtin: true,
}

describe('usePackages 多签名订阅源管理与安全展示辅助', () => {
  const invokeSpy = vi.fn()
  const fakeBridge: ShellBridge = {
    viewKind: 'chrome',
    hello: () => {},
    invoke: invokeSpy as ShellBridge['invoke'],
    onOutbound: () => () => {},
  }
  ;(globalThis as { ginko?: ShellBridge }).ginko = fakeBridge

  beforeEach(() => {
    setActivePinia(createPinia())
    resetAllShellComposables()
    invokeSpy.mockReset()
    invokeSpy.mockResolvedValue({ ok: true, data: {} })
  })

  afterEach(() => {
    resetAllShellComposables()
  })

  afterAll(() => {
    delete (globalThis as { ginko?: ShellBridge }).ginko
  })

  it('loadFeeds 拉取 pkg_feed_list 并暴露 feeds 与 feedStatuses', async () => {
    const statuses: PackageFeedRuntimeStatus[] = [{ feedId: OFFICIAL_PUBLIC_FEED_ID, status: 'ready', catalogSeq: 12 }]
    invokeSpy.mockImplementation(async (channel: string) => {
      if (channel === 'pkg_feed_list') {
        return { ok: true, data: { feeds: [OFFICIAL_FEED], statuses } }
      }
      return { ok: true, data: {} }
    })

    const pkgs = usePackages()
    const list = await pkgs.loadFeeds()

    expect(invokeSpy).toHaveBeenCalledWith('pkg_feed_list', {})
    expect(list).toEqual([OFFICIAL_FEED])
    expect(pkgs.feeds.value).toEqual([OFFICIAL_FEED])
    expect(pkgs.feedStatuses.value).toEqual(statuses)
    expect(pkgs.findFeedStatus(OFFICIAL_PUBLIC_FEED_ID)?.catalogSeq).toBe(12)
  })

  it('addFeed / updateFeed / removeFeed / resetOfficialFeed 完整闭环且绝不保留 authToken', async () => {
    const privateFeed: PackageFeedConfig = {
      id: 'team-private',
      name: '官方私有源',
      url: 'https://private.example.com/store/v1',
      enabled: true,
      trustMode: 'official',
      hasAuthToken: true,
    }
    const updatedFeed: PackageFeedConfig = {
      ...privateFeed,
      enabled: false,
      hasAuthToken: false,
    }

    invokeSpy.mockImplementation(async (channel: string, payload: unknown) => {
      if (channel === 'pkg_feed_list') return { ok: true, data: { feeds: [OFFICIAL_FEED], statuses: [] } }
      if (channel === 'pkg_feed_add') return { ok: true, data: { feed: privateFeed } }
      if (channel === 'pkg_feed_update') return { ok: true, data: { feed: updatedFeed } }
      if (channel === 'pkg_feed_remove') return { ok: true, data: { ok: true } }
      if (channel === 'pkg_feed_reset_official') return { ok: true, data: { feed: OFFICIAL_FEED } }
      void payload
      return { ok: true, data: {} }
    })

    const pkgs = usePackages()
    await pkgs.loadFeeds()

    const secretToken = 'ginko_secret_bearer_token_do_not_retain'
    const added = await pkgs.addFeed({
      name: '  官方私有源  ',
      url: ' https://private.example.com/store/v1 ',
      trustMode: 'official',
      authToken: ` ${secretToken} `,
    })

    expect(added).toEqual(privateFeed)
    expect(invokeSpy).toHaveBeenCalledWith('pkg_feed_add', {
      name: '官方私有源',
      url: 'https://private.example.com/store/v1',
      trustMode: 'official',
      authToken: secretToken,
    })
    // 响应式状态与通知绝不含明文 Token
    expect(JSON.stringify(pkgs.feeds.value)).not.toContain(secretToken)
    expect(pkgs.feeds.value.find((f) => f.id === 'team-private')?.hasAuthToken).toBe(true)

    const updated = await pkgs.updateFeed('team-private', { enabled: false, authToken: null })
    expect(updated).toEqual(updatedFeed)
    expect(invokeSpy).toHaveBeenCalledWith('pkg_feed_update', {
      feedId: 'team-private',
      patch: { enabled: false, authToken: null },
    })

    // 内置官方公开源禁止调用 pkg_feed_remove
    const removedBuiltin = await pkgs.removeFeed(OFFICIAL_PUBLIC_FEED_ID)
    expect(removedBuiltin).toBe(false)
    expect(invokeSpy).not.toHaveBeenCalledWith('pkg_feed_remove', { feedId: OFFICIAL_PUBLIC_FEED_ID })

    // 自定义源可正常移除
    const removedCustom = await pkgs.removeFeed('team-private')
    expect(removedCustom).toBe(true)
    expect(invokeSpy).toHaveBeenCalledWith('pkg_feed_remove', { feedId: 'team-private' })
    expect(pkgs.feeds.value.some((f) => f.id === 'team-private')).toBe(false)

    // 重置官方默认源
    const reset = await pkgs.resetOfficialFeed()
    expect(reset).toEqual(OFFICIAL_FEED)
    expect(invokeSpy).toHaveBeenCalledWith('pkg_feed_reset_official', {})
  })

  it('refreshStore 支持按 feedId 单源刷新并同步返回的 feeds/feedStatuses', async () => {
    const refreshedStatus: PackageFeedRuntimeStatus = {
      feedId: 'community-feed',
      status: 'ready',
      catalogSeq: 3,
    }
    const communityFeed: PackageFeedConfig = {
      id: 'community-feed',
      name: '社区示例源',
      url: 'https://community.example.com/store/v1',
      enabled: true,
      trustMode: 'custom-key',
      customTrustRoot: {
        keyId: 'community-2026',
        publicKeyPem: '-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAtest\n-----END PUBLIC KEY-----',
      },
    }

    invokeSpy.mockImplementation(async (channel: string) => {
      if (channel === 'pkg_store_refresh') {
        return {
          ok: true,
          data: {
            store: {
              status: 'ready',
              registryUrl: DEFAULT_PACKAGE_REGISTRY_URL,
              webStoreUrl: 'https://ginko.tapi.fun/store',
              updateCount: 0,
              feeds: [OFFICIAL_FEED, communityFeed],
              feedStatuses: [refreshedStatus],
            },
          },
        }
      }
      return { ok: true, data: {} }
    })

    const pkgs = usePackages()
    await pkgs.refreshStore(true, 'community-feed')

    expect(invokeSpy).toHaveBeenCalledWith('pkg_store_refresh', { force: true, feedId: 'community-feed' })
    expect(pkgs.feeds.value).toHaveLength(2)
    expect(pkgs.findFeedStatus('community-feed')?.catalogSeq).toBe(3)
  })

  it('pkg_feed_add 失败时写入 feedError 且不破坏既有订阅源列表', async () => {
    invokeSpy.mockImplementation(async (channel: string) => {
      if (channel === 'pkg_feed_list') return { ok: true, data: { feeds: [OFFICIAL_FEED] } }
      if (channel === 'pkg_feed_add') {
        return { ok: false, error: { code: 'INVALID_INPUT', message: '自定义源禁止覆盖内置官方 keyId' } }
      }
      return { ok: true, data: {} }
    })

    const pkgs = usePackages()
    await pkgs.loadFeeds()
    const created = await pkgs.addFeed({
      name: '非法自定义源',
      url: 'https://bad.example.com/store/v1',
      trustMode: 'custom-key',
      customTrustRoot: {
        keyId: 'ginko-official-v1',
        publicKeyPem: '-----BEGIN PUBLIC KEY-----\n...\n-----END PUBLIC KEY-----',
      },
    })

    expect(created).toBeNull()
    expect(pkgs.feedError.value).toBe('自定义源禁止覆盖内置官方 keyId')
    expect(pkgs.feeds.value).toEqual([OFFICIAL_FEED])
  })

  it('packageDisplay 安全白名单放行 https/http/mailto 并拦截 javascript:/data:/ginko:', () => {
    expect(safeExternalHttpUrl('https://example.com/docs')).toBe('https://example.com/docs')
    expect(safeExternalHttpUrl('javascript:alert(1)')).toBeNull()
    expect(safeExternalHttpUrl('ginko://pkg/install?id=hello')).toBeNull()

    expect(safeAuthorHref('mailto:dev@example.org')).toEqual({ href: 'mailto:dev@example.org', isHttp: false })
    expect(safeAuthorHref('data:text/html,xss')).toBeNull()

    expect(resolveAuthorContact('dev@example.org')).toEqual({
      text: 'dev@example.org',
      href: 'mailto:dev@example.org',
      isHttp: false,
    })
    expect(resolveAuthorContact('javascript:alert(1)')).toEqual({
      text: 'javascript:alert(1)',
      href: null,
      isHttp: false,
    })

    expect(isPrivateShowcaseEntry({ access: 'private', versions: [] })).toBe(true)
    expect(isPrivateShowcaseEntry({ access: 'public', versions: [] })).toBe(false)
  })
})

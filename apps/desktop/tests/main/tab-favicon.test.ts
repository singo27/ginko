import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import { createDefaultSessionPolicy, MemoryBrowserStore } from '@ginko/browser-core'
import {
  fetchFaviconViaSession,
  syncTabCachedFavicon,
  wireTabFaviconEvents,
  type FaviconFetchSession,
} from '../../src/main/session-runtime/tab-favicon'
import type { TabPageHost } from '../../src/main/session-runtime/tab-page-events'
import type { TabViewEntry } from '../../src/main/session-runtime/types'

const { nativeImageMock } = vi.hoisted(() => ({
  nativeImageMock: {
    createFromBuffer: vi.fn((_buf: Buffer) => ({
      isEmpty: () => false,
      getSize: () => ({ width: 64, height: 64 }),
      resize: () => ({
        toPNG: () =>
          Buffer.from(
            'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==',
            'base64',
          ),
      }),
      toPNG: () =>
        Buffer.from(
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==',
          'base64',
        ),
    })),
  },
}))

vi.mock('electron', () => ({
  nativeImage: nativeImageMock,
  clipboard: {},
  Menu: {},
}))

const PNG_1X1_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==',
  'base64',
)
const PNG_1X1_DATA_URL = `data:image/png;base64,${PNG_1X1_BYTES.toString('base64')}`
const ICO_16X16_BYTES = Uint8Array.from([
  0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 16, 16, 0, 0, 1, 0, 32, 0, 0, 0, 0, 0, 22, 0, 0, 0,
])
const PNG_BOMB_BYTES = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x40,
  0x00, 0x00, 0x00, 0x40, 0x00, 0x08, 0x06, 0x00, 0x00, 0x00,
])

describe('fetchFaviconViaSession', () => {
  it('使用指定 session.fetch(redirect: manual, credentials: omit) 并兼容空 response.url', async () => {
    const calls: Array<{ input: string; init: unknown }> = []
    const session: FaviconFetchSession = {
      fetch: async (input, init) => {
        calls.push({ input, init })
        return {
          ok: true,
          status: 200,
          url: '',
          headers: new Headers({ 'content-type': 'image/png' }),
          arrayBuffer: async () =>
            PNG_1X1_BYTES.buffer.slice(PNG_1X1_BYTES.byteOffset, PNG_1X1_BYTES.byteOffset + PNG_1X1_BYTES.byteLength),
        }
      },
    }
    const result = await fetchFaviconViaSession({
      session,
      pageOrigin: 'https://shop.example',
      candidates: ['https://shop.example/favicon.png'],
    })
    expect(result).toBe(PNG_1X1_DATA_URL)
    expect(calls).toHaveLength(1)
    expect(calls[0]?.input).toBe('https://shop.example/favicon.png')
    expect(calls[0]?.init).toMatchObject({ redirect: 'manual', credentials: 'omit' })
  })

  it('拦掉 SVG 响应、超过 maxBytes 的流式响应，并回退到合法 ICO 原始字节', async () => {
    const oversizedChunk = new Uint8Array(1024)
    const oversizedStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(oversizedChunk)
        controller.close()
      },
    })
    const session: FaviconFetchSession = {
      fetch: async (input) => {
        if (input.endsWith('/svg-disguised.png')) {
          const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>')
          return {
            ok: true,
            status: 200,
            url: input,
            arrayBuffer: async () => svg.buffer.slice(svg.byteOffset, svg.byteOffset + svg.byteLength),
          }
        }
        if (input.endsWith('/huge.png')) {
          return {
            ok: true,
            status: 200,
            url: input,
            body: oversizedStream,
            arrayBuffer: async () => oversizedChunk.buffer,
          }
        }
        return {
          ok: true,
          status: 200,
          url: input,
          arrayBuffer: async () => ICO_16X16_BYTES.buffer,
        }
      },
    }
    nativeImageMock.createFromBuffer.mockImplementationOnce(() => ({
      isEmpty: () => true,
      getSize: () => ({ width: 0, height: 0 }),
      resize: () => ({ toPNG: () => Buffer.alloc(0) }),
      toPNG: () => Buffer.alloc(0),
    }))
    const result = await fetchFaviconViaSession({
      session,
      pageOrigin: 'https://shop.example',
      candidates: [
        'https://shop.example/svg-disguised.png',
        'https://shop.example/huge.png',
        'https://shop.example/favicon.ico',
      ],
      maxBytes: 256,
    })
    expect(result).toBe(`data:image/x-icon;base64,${Buffer.from(ICO_16X16_BYTES).toString('base64')}`)
  })

  it('拦截 SSRF 重定向与超跳数重定向、拦截解压缩炸弹并对 data: 候选执行光栅归一化', async () => {
    const fetchedUrls: string[] = []
    const session: FaviconFetchSession = {
      fetch: async (input) => {
        fetchedUrls.push(input)
        if (input === 'https://app.example/redir-ssrf.png') {
          return {
            ok: false,
            status: 302,
            headers: new Headers({ location: 'http://127.0.0.1:47821/mcp' }),
            arrayBuffer: async () => new ArrayBuffer(0),
          }
        }
        if (input === 'https://app.example/redir-loop.png') {
          return {
            ok: false,
            status: 302,
            headers: new Headers({ location: 'https://app.example/redir-loop.png' }),
            arrayBuffer: async () => new ArrayBuffer(0),
          }
        }
        if (input === 'https://app.example/bomb.png') {
          return {
            ok: true,
            status: 200,
            url: input,
            arrayBuffer: async () =>
              PNG_BOMB_BYTES.buffer.slice(
                PNG_BOMB_BYTES.byteOffset,
                PNG_BOMB_BYTES.byteOffset + PNG_BOMB_BYTES.byteLength,
              ),
          }
        }
        if (input === 'https://app.example/redir-ok.png') {
          return {
            ok: false,
            status: 302,
            headers: new Headers({ location: 'https://cdn.app.example/final.png' }),
            arrayBuffer: async () => new ArrayBuffer(0),
          }
        }
        return {
          ok: true,
          status: 200,
          url: input,
          arrayBuffer: async () =>
            PNG_1X1_BYTES.buffer.slice(PNG_1X1_BYTES.byteOffset, PNG_1X1_BYTES.byteOffset + PNG_1X1_BYTES.byteLength),
        }
      },
    }

    const res = await fetchFaviconViaSession({
      session,
      pageOrigin: 'https://app.example',
      candidates: [
        'http://127.0.0.1:47821/favicon.ico',
        'https://app.example/redir-ssrf.png',
        'https://app.example/redir-loop.png',
        'https://app.example/bomb.png',
        'https://app.example/redir-ok.png',
      ],
    })
    expect(res).toBe(PNG_1X1_DATA_URL)
    expect(fetchedUrls).not.toContain('http://127.0.0.1:47821/favicon.ico')
    expect(fetchedUrls).not.toContain('http://127.0.0.1:47821/mcp')
    expect(fetchedUrls).toContain('https://cdn.app.example/final.png')

    const customRaster = vi.fn(() => PNG_1X1_DATA_URL)
    const fromData = await fetchFaviconViaSession({
      session: {},
      candidates: [PNG_1X1_DATA_URL],
      rasterize: customRaster,
    })
    expect(fromData).toBe(PNG_1X1_DATA_URL)
    expect(customRaster).toHaveBeenCalledTimes(1)
  })
})

describe('syncTabCachedFavicon & wireTabFaviconEvents', () => {
  it('syncTabCachedFavicon 按 origin 回填并在起始页清空', () => {
    const store = new MemoryBrowserStore()
    store.insertSession({
      id: 'ses_1',
      name: 'S1',
      color: 'crimson',
      platform: 'generic',
      proxy: { mode: 'system' },
      partitionKey: 'session:ses_1',
      storagePath: '/tmp/ses_1',
      health: 'unknown',
      identityFingerprint: 'generic',
      identityEpoch: 0,
      policy: createDefaultSessionPolicy(),
      createdAt: 1,
      lastUsedAt: 1,
      pinned: false,
      position: 0,
    })
    store.upsertSiteFavicon({
      sessionId: 'ses_1',
      origin: 'https://fxg.portal-alpha.com',
      dataUrl: PNG_1X1_DATA_URL,
      updatedAt: 10,
    })
    const entry = { sessionId: 'ses_1', faviconUrl: null as string | null }
    syncTabCachedFavicon(entry, 'https://fxg.portal-alpha.com/home', store, (u) => u.includes('__start'))
    expect(entry.faviconUrl).toBe(PNG_1X1_DATA_URL)

    syncTabCachedFavicon(entry, 'http://127.0.0.1/__start', store, (u) => u.includes('__start'))
    expect(entry.faviconUrl).toBeNull()
  })

  it('page-favicon-updated 异步返回前切到其他 origin 时丢弃过期结果', async () => {
    const store = new MemoryBrowserStore()
    store.insertSession({
      id: 'ses_1',
      name: 'S1',
      color: 'crimson',
      platform: 'generic',
      proxy: { mode: 'system' },
      partitionKey: 'session:ses_1',
      storagePath: '/tmp/ses_1',
      health: 'unknown',
      identityFingerprint: 'generic',
      identityEpoch: 0,
      policy: createDefaultSessionPolicy(),
      createdAt: 1,
      lastUsedAt: 1,
      pinned: false,
      position: 0,
    })
    const wc = Object.assign(new EventEmitter(), { isDestroyed: () => false })
    const entry: TabViewEntry = {
      tabId: 'tab_1',
      sessionId: 'ses_1',
      owner: 'human',
      render: 'visible',
      view: null,
      osrWindow: null,
      needsHuman: null,
      needsHumanAt: null,
      url: 'https://a.example/page',
      title: 'A',
      loading: false,
      crashed: false,
      audible: false,
      muted: false,
      pinned: false,
      zoomFactor: 1,
      faviconUrl: null,
      createdAt: 1,
    }
    let resolveFetch!: (value: unknown) => void
    const onChanged = vi.fn()
    const onSiteFaviconUpdated = vi.fn()
    const host: TabPageHost = {
      deps: {
        sessionId: 'ses_1',
        store,
        clock: { now: () => 500 },
        sessions: {} as never,
        tabs: {} as never,
        clipboard: {} as never,
        getElectronSession: () =>
          ({
            fetch: () =>
              new Promise((resolve) => {
                resolveFetch = resolve
              }),
          }) as unknown as Electron.Session,
        onChanged,
        onSiteFaviconUpdated,
        openInOtherIdentity: () => undefined,
        openUrlInNewTab: () => undefined,
      },
      boundWindow: null,
      findState: { open: false, query: '', matches: 0, activeMatchOrdinal: 0 },
      activeTabId: 'tab_1',
      disposed: false,
      peekEntry: () => entry,
      webContentsOf: () => wc as unknown as Electron.WebContents,
      persistOpenTabs: () => undefined,
      updateWindowTitle: () => undefined,
      applyZoom: () => undefined,
      setZoom: () => 1,
      markNeedsHuman: () => undefined,
      navigateActive: () => ({ kind: 'url', url: '' }),
      goBack: () => undefined,
      goForward: () => undefined,
      reload: () => undefined,
      getInternalNavigationUrl: () => null,
      setInternalNavigationUrl: () => undefined,
    }

    wireTabFaviconEvents(host, entry)
    wc.emit('page-favicon-updated', {}, ['https://a.example/icon.png'])
    // 在 fetch 返回前导航到了 b.example
    entry.url = 'https://b.example/'
    resolveFetch({
      ok: true,
      url: 'https://a.example/icon.png',
      arrayBuffer: async () =>
        PNG_1X1_BYTES.buffer.slice(PNG_1X1_BYTES.byteOffset, PNG_1X1_BYTES.byteOffset + PNG_1X1_BYTES.byteLength),
    })
    await new Promise((r) => setTimeout(r, 20))
    expect(entry.faviconUrl).toBeNull()
    expect(store.getSiteFavicon('ses_1', 'https://a.example')).toBeNull()
    expect(onSiteFaviconUpdated).not.toHaveBeenCalled()

    // 正常停留在 b.example 并直出 data URL，更新并触发一次 onSiteFaviconUpdated
    wc.emit('page-favicon-updated', {}, [PNG_1X1_DATA_URL])
    await new Promise((r) => setTimeout(r, 20))
    expect(entry.faviconUrl).toBe(PNG_1X1_DATA_URL)
    expect(store.getSiteFavicon('ses_1', 'https://b.example')?.dataUrl).toBe(PNG_1X1_DATA_URL)
    expect(onSiteFaviconUpdated).toHaveBeenCalledWith('https://b.example')

    // 代理阻断（I6）下不发任何拉取请求
    const blockedFetch = vi.fn()
    const blockedHost: TabPageHost = {
      ...host,
      deps: {
        ...host.deps,
        isSessionProxyBlocked: () => true,
        getElectronSession: () => ({ fetch: blockedFetch }) as unknown as Electron.Session,
      },
    }
    const wcBlocked = Object.assign(new EventEmitter(), { isDestroyed: () => false })
    const entryBlocked = { ...entry, tabId: 'tab_blocked', faviconUrl: null }
    blockedHost.webContentsOf = () => wcBlocked as unknown as Electron.WebContents
    wireTabFaviconEvents(blockedHost, entryBlocked)
    wcBlocked.emit('page-favicon-updated', {}, ['https://b.example/icon.png'])
    await new Promise((r) => setTimeout(r, 20))
    expect(blockedFetch).not.toHaveBeenCalled()
    expect(entryBlocked.faviconUrl).toBeNull()
  })
})

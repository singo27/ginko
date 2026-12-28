// @vitest-environment happy-dom
/**
 * `DownloadsDialog.vue` 响应式下载修订与零空闲轮询测试：
 * - 空闲态（无进行中下载）挂载后仅拉取一次 `download_list`，推进时钟 10s 零额外轮询；
 * - `OverlayProjection.downloadsRevision` 变更时按需重拉；
 * - 仅在 `hasActiveDownloads` 为真或列表含 `progressing` 条目时启 800ms 进度轮询，完成后立刻停表。
 */
import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DownloadSummary } from '@ginko/desktop-contracts'
import DownloadsDialog from '../../../src/shell/components/dialogs/DownloadsDialog.vue'
import { useShellStore } from '../../../src/shell/store'
import { installMockShellBridge, makeOverlayProjection, makeSurface, type MockShellEnv } from './helpers'

function makeDownload(state: DownloadSummary['state'], receivedBytes = 512): DownloadSummary {
  return {
    id: 'dl_1',
    sessionId: 'ses_1',
    fileName: 'report.pdf',
    url: 'https://example.com/report.pdf',
    state,
    receivedBytes,
    totalBytes: 1024,
    savePath: '/tmp/report.pdf',
    startedAt: 1_700_000_000_000,
  }
}

describe('DownloadsDialog.vue 零空闲轮询与响应刷新', () => {
  let env: MockShellEnv

  beforeEach(() => {
    vi.useFakeTimers()
    env = installMockShellBridge('overlay')
  })

  afterEach(() => {
    vi.useRealTimers()
    env.cleanup()
    document.body.innerHTML = ''
  })

  it('空闲态零轮询；downloadsRevision 变化时响应刷新；仅进行中下载启 800ms 轮询并完成后停表', async () => {
    const store = useShellStore()
    let currentDownloads: DownloadSummary[] = [makeDownload('completed', 1024)]
    env.invokeSpy.mockImplementation(async (channel: string) => {
      if (channel === 'download_list') return { ok: true, data: { downloads: currentDownloads } }
      return { ok: true, data: {} }
    })

    const surface = makeSurface({
      surfaceId: 'surf_dl',
      band: 'float',
      geometry: { kind: 'anchored', anchor: { x: 100, y: 40, width: 32, height: 32 } },
      content: { key: 'popover:downloads' },
    })
    store.applyProjection(
      makeOverlayProjection({
        revision: 1,
        surfaces: [surface],
        downloadsRevision: 1,
        hasActiveDownloads: false,
        activeDownloadCount: 0,
      }),
    )

    const wrapper = mount(DownloadsDialog, {
      props: { surface },
      global: { plugins: [env.pinia] },
    })
    await Promise.resolve()
    await nextTick()

    const listCalls = () => env.invokeSpy.mock.calls.filter(([ch]) => ch === 'download_list').length
    expect(listCalls()).toBe(1)

    // 空闲态推进 10 秒：零额外 download_list 轮询
    await vi.advanceTimersByTimeAsync(10_000)
    expect(listCalls()).toBe(1)

    // downloadsRevision 递增 + 出现进行中下载 -> 立即响应拉取并开启 800ms 进度轮询
    currentDownloads = [makeDownload('progressing', 256)]
    store.applyProjection(
      makeOverlayProjection({
        revision: 2,
        surfaces: [surface],
        downloadsRevision: 2,
        hasActiveDownloads: true,
        activeDownloadCount: 1,
      }),
    )
    await nextTick()
    await Promise.resolve()
    expect(listCalls()).toBe(2)

    await vi.advanceTimersByTimeAsync(1_650)
    expect(listCalls()).toBe(4)

    // 下载完成 -> downloadsRevision 递增且 hasActiveDownloads=false -> 拉取最终状态并立即停表
    currentDownloads = [makeDownload('completed', 1024)]
    store.applyProjection(
      makeOverlayProjection({
        revision: 3,
        surfaces: [surface],
        downloadsRevision: 3,
        hasActiveDownloads: false,
        activeDownloadCount: 0,
      }),
    )
    await nextTick()
    await Promise.resolve()
    const callsAfterComplete = listCalls()

    await vi.advanceTimersByTimeAsync(5_000)
    expect(listCalls()).toBe(callsAfterComplete)

    wrapper.unmount()
  })
})

import { describe, expect, it } from 'vitest'
import { Context } from '@ginko/cordis'
import { ManualClock, MemoryBrowserStore, newId } from '@ginko/browser-core'
import { CapabilityRegistry, M1_CAPABILITY_SPECS } from '@ginko/control-plane'
import { historyPlugin } from '../../src/main/plugins/history/index'
import { CapabilitiesFacetService } from '../../src/main/bedrock/seams'

describe('historyPlugin：history.search 游标分页回归（0062 / 0021）', () => {
  it('连续翻 3 页零重复，同毫秒时间戳按 beforeId 精准切页', async () => {
    const store = new MemoryBrowserStore()
    const clock = new ManualClock(1_700_000_000_000)
    const sesId = newId('ses', clock.now())
    store.insertSession({
      id: sesId,
      name: '历史分页测试',
      color: 'crimson',
      platform: 'generic',
      proxy: { mode: 'system' },
      partitionKey: `session:${sesId}`,
      storagePath: `/tmp/ginko/${sesId}`,
      health: 'unknown',
      identityEpoch: 0,
      identityFingerprint: 'generic',
      policy: { downloads: true, devicePermissions: {}, evaluate: false },
      createdAt: clock.now(),
      lastUsedAt: clock.now(),
      pinned: false,
      position: 0,
    })

    // 写入 6 条历史：其中 3 条共享完全相同的毫秒时间戳
    const timestamps = [1_000, 2_000, 2_000, 2_000, 3_000, 4_000]
    for (let i = 0; i < timestamps.length; i += 1) {
      store.insertHistoryEntry({
        sessionId: sesId,
        url: `https://page-${i + 1}.example/`,
        title: `Page ${i + 1}`,
        visitedAt: timestamps[i]!,
      })
    }

    const root = new Context()
    const registry = new CapabilityRegistry().loadCatalog(M1_CAPABILITY_SPECS)
    root.provide('core', { store, clock, onAudit: () => {} } as never)
    const capFiber = root.plugin(CapabilitiesFacetService, registry)
    await capFiber.inertia
    root.provide('sessionHost', {
      sessions: { get: (id: string) => store.getSession(id) },
    } as never)
    root.provide('windowManager', {
      windowIdShowingSession: () => null,
      broadcast: () => {},
      broadcastAll: () => {},
    } as never)
    const fiber = root.plugin(historyPlugin)
    await fiber.inertia

    const inv = { clientId: 'human', windowId: 'win_1' }
    const collected: Array<{ id: number; url: string; visitedAt: number }> = []
    let beforeTs: number | undefined
    let beforeId: number | undefined

    for (let page = 0; page < 3; page += 1) {
      const res = await registry.invoke(
        'history.search',
        {
          sessionId: sesId,
          limit: 2,
          ...(beforeTs !== undefined ? { beforeTs } : {}),
          ...(beforeId !== undefined ? { beforeId } : {}),
        },
        inv,
      )
      expect(res.ok).toBe(true)
      if (!res.ok) throw new Error('expected ok')
      const entries = (res.data as { entries: Array<{ id: number; url: string; visitedAt: number }> }).entries
      expect(entries).toHaveLength(2)
      collected.push(...entries)
      const tail = entries[entries.length - 1]!
      beforeTs = tail.visitedAt
      beforeId = tail.id
    }

    // 第 4 页为空
    const page4 = await registry.invoke('history.search', { sessionId: sesId, limit: 2, beforeTs, beforeId }, inv)
    expect(page4.ok).toBe(true)
    if (page4.ok) {
      expect((page4.data as { entries: unknown[] }).entries).toHaveLength(0)
    }

    // 6 条全部覆盖、零重复、严格按 (visitedAt DESC, id DESC)
    const ids = collected.map((item) => item.id)
    expect(new Set(ids).size).toBe(6)
    expect(collected.map((item) => item.url)).toEqual([
      'https://page-6.example/',
      'https://page-5.example/',
      'https://page-4.example/',
      'https://page-3.example/',
      'https://page-2.example/',
      'https://page-1.example/',
    ])
  })
})

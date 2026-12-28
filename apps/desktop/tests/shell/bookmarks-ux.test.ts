/**
 * 书签栏与书签管理器拖拽位置计算、`popover:bookmark-editor` 浮层请求校验及 `UiCommand` 跨视图协同单测。
 */
import { createPinia, setActivePinia } from 'pinia'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BookmarkNodeView, ShellBridge } from '@ginko/desktop-contracts'
import { normalizeSurfaceRequest } from '../../src/main/surface-model'
import {
  computeSiblingMovePosition,
  isFolderSelfOrDescendant,
  readBookmarkDragPayload,
  resolveHorizontalDropPlacement,
  resolveVerticalDropPlacement,
  setActiveShellDragPayload,
  writeBookmarkNodeDragData,
  writeExternalUrlDragData,
} from '../../src/shell/components/bookmarks/bookmark-drag'
import { useShellStore } from '../../src/shell/store'

const invokeSpy = vi.fn()
const fakeBridge: ShellBridge = {
  viewKind: 'chrome',
  hello: () => {},
  invoke: invokeSpy as ShellBridge['invoke'],
  onOutbound: () => () => {},
}
;(globalThis as { ginko?: ShellBridge }).ginko = fakeBridge

describe('书签拖拽三区命中与同级排序下标求解', () => {
  beforeEach(() => {
    setActiveShellDragPayload(null)
  })

  it('水平书签栏与垂直大纲均允许文件夹前后边缘排序 + 中间区域拖入文件夹', () => {
    // 水平胶囊：URL 左右对半，文件夹 24% / 52% / 24%
    expect(resolveHorizontalDropPlacement('url', 10, 100, false)).toBe('before')
    expect(resolveHorizontalDropPlacement('url', 60, 100, false)).toBe('after')
    expect(resolveHorizontalDropPlacement('folder', 15, 100, true)).toBe('before')
    expect(resolveHorizontalDropPlacement('folder', 50, 100, true)).toBe('inside')
    expect(resolveHorizontalDropPlacement('folder', 85, 100, true)).toBe('after')
    // 禁止入夹时（如自身或子孙目录）回退前后排序
    expect(resolveHorizontalDropPlacement('folder', 40, 100, false)).toBe('before')

    // 垂直大纲行：文件夹上 26% before、中 48% inside、下 26% after
    expect(resolveVerticalDropPlacement('folder', 5, 40, true)).toBe('before')
    expect(resolveVerticalDropPlacement('folder', 20, 40, true)).toBe('inside')
    expect(resolveVerticalDropPlacement('folder', 35, 40, true)).toBe('after')
  })

  it('computeSiblingMovePosition 与 store.moveBookmarkNode 先摘除后插入下标严格一致且跳过原地无变化移动', () => {
    const siblings = [{ bookmarkId: 'a' }, { bookmarkId: 'b' }, { bookmarkId: 'c' }, { bookmarkId: 'd' }]

    // 原地无实质变化（a 放到 a 后 / b 前）返回 null 免发请求
    expect(computeSiblingMovePosition(siblings, 'a', 'b', 'before')).toBeNull()
    expect(computeSiblingMovePosition(siblings, 'b', 'a', 'after')).toBeNull()

    // 向后拖：a(0) 拖到 b(1) 之后 -> [b, a, c, d]，在去 a 后的 [b, c, d] 中插入下标应为 1
    expect(computeSiblingMovePosition(siblings, 'a', 'b', 'after')).toBe(1)
    // 向后拖到末尾：a(0) 拖到 d(3) 之后 -> [b, c, d, a]，插入下标应为 3
    expect(computeSiblingMovePosition(siblings, 'a', 'd', 'after')).toBe(3)

    // 向前拖：d(3) 拖到 b(1) 之前 -> [a, d, b, c]，插入下标应为 1
    expect(computeSiblingMovePosition(siblings, 'd', 'b', 'before')).toBe(1)

    // 跨父级或外部新拖入标签：插入到 b(1) 之后 -> rawSlot = 2
    expect(computeSiblingMovePosition(siblings, 'external_bm', 'b', 'after')).toBe(2)
    expect(computeSiblingMovePosition(siblings, null, 'a', 'before')).toBe(0)
  })

  it('isFolderSelfOrDescendant 阻止父文件夹拖入自身或任意深度子文件夹', () => {
    const nodes = [
      { bookmarkId: 'f1', parentId: '' },
      { bookmarkId: 'f2', parentId: 'f1' },
      { bookmarkId: 'f3', parentId: 'f2' },
      { bookmarkId: 'other', parentId: '' },
    ]
    expect(isFolderSelfOrDescendant('f1', 'f1', nodes)).toBe(true)
    expect(isFolderSelfOrDescendant('f1', 'f2', nodes)).toBe(true)
    expect(isFolderSelfOrDescendant('f1', 'f3', nodes)).toBe(true)
    expect(isFolderSelfOrDescendant('f1', 'other', nodes)).toBe(false)
    expect(isFolderSelfOrDescendant('f3', 'f1', nodes)).toBe(false)
  })

  it('支持书签节点与顶部标签/地址栏外部 URL 拖拽载荷读写', () => {
    const sampleNode: BookmarkNodeView = {
      bookmarkId: 'bm_1',
      scope: 'global',
      sessionId: null,
      parentId: '',
      root: 'toolbar',
      kind: 'url',
      title: 'Ginko',
      url: 'https://ginko.tapi.fun',
      position: 0,
    }
    writeBookmarkNodeDragData(null, sampleNode)
    expect(readBookmarkDragPayload(null)).toEqual({
      kind: 'bookmark-node',
      bookmarkId: 'bm_1',
      nodeKind: 'url',
      scope: 'global',
    })

    writeExternalUrlDragData(null, { url: 'https://example.com/docs', title: 'Docs', tabId: 'tab_1' })
    expect(readBookmarkDragPayload(null)).toEqual({
      kind: 'external-url',
      url: 'https://example.com/docs',
      title: 'Docs',
    })

    // 非 http(s) 地址（如 about:blank）不可作为书签拖入载荷
    writeExternalUrlDragData(null, { url: 'about:blank', title: '新标签页' })
    expect(readBookmarkDragPayload(null)).toBeNull()
    setActiveShellDragPayload(null)
  })
})

describe('popover:bookmark-editor 浮层校验与右键 UiCommand 路由', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    invokeSpy.mockReset()
    invokeSpy.mockResolvedValue({ ok: true, data: {} })
  })

  afterAll(() => {
    delete (globalThis as { ginko?: ShellBridge }).ginko
  })

  it('normalizeSurfaceRequest 严格校验 popover:bookmark-editor 的 edit 与 create 模式', () => {
    const editSpec = normalizeSurfaceRequest({
      band: 'float',
      geometry: { kind: 'anchored', anchor: { x: 100, y: 80, width: 64, height: 24 } },
      content: { key: 'popover:bookmark-editor', props: { mode: 'edit', bookmarkId: 'bm_42' } },
    })
    expect(editSpec.content).toEqual({
      key: 'popover:bookmark-editor',
      props: { mode: 'edit', bookmarkId: 'bm_42' },
    })

    const createSpec = normalizeSurfaceRequest({
      band: 'float',
      geometry: { kind: 'anchored', anchor: { x: 120, y: 80, width: 4, height: 30 } },
      content: {
        key: 'popover:bookmark-editor',
        props: { mode: 'create-folder', scope: 'session', root: 'toolbar', parentId: '' },
      },
    })
    expect(createSpec.content).toEqual({
      key: 'popover:bookmark-editor',
      props: { mode: 'create-folder', scope: 'session', root: 'toolbar', parentId: '' },
    })

    expect(() =>
      normalizeSurfaceRequest({
        band: 'float',
        content: { key: 'popover:bookmark-editor', props: { mode: 'edit', bookmarkId: '' } },
      }),
    ).toThrow()
  })

  it('handleUiCommand 正确投递书签管理器定位/编辑、地址栏粘贴与历史重载信号', async () => {
    const store = useShellStore()
    await store.handleUiCommand({ type: 'bookmarks-manager-action', action: 'reveal', bookmarkId: 'bm_target' })
    expect(store.ui.pendingBookmarkManagerCommand?.command).toEqual({
      type: 'bookmarks-manager-action',
      action: 'reveal',
      bookmarkId: 'bm_target',
    })

    store.ui.rightView = 'settings'
    await store.handleUiCommand({ type: 'address-bar-edit', action: 'paste', text: 'https://ginko.tapi.fun' })
    expect(store.ui.rightView).toBe('session')
    expect(store.ui.pendingAddressBarCommand?.command).toEqual({
      type: 'address-bar-edit',
      action: 'paste',
      text: 'https://ginko.tapi.fun',
    })

    const prevToken = store.ui.historyReloadToken
    await store.handleUiCommand({ type: 'history-reload' })
    expect(store.ui.historyReloadToken).toBe(prevToken + 1)
  })
})

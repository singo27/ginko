/**
 * 书签栏原生文件夹菜单图标与递归模板单测。
 */
import type { NativeImage } from 'electron'
import { describe, expect, it, vi } from 'vitest'
import { GinkoError, type BookmarkNode } from '@ginko/browser-core'
import type { Context } from '../../src/main/bedrock/api'
import {
  createBookmarkMenuIconResolver,
  encodeRgbaPng,
  type MenuNativeImageApi,
} from '../../src/main/plugins/bookmarks/menu-icons'
import { buildFolderMenuTemplate, showFolderMenu } from '../../src/main/plugins/bookmarks/tree'

type FakeImage = {
  tag: string
  width: number
  height: number
  template: boolean
  reps: Array<{ scaleFactor: number; width: number; height: number }>
  isEmpty(): boolean
  getSize(): { width: number; height: number }
  resize(options: { width?: number; height?: number }): FakeImage
  toPNG(): Buffer
  addRepresentation(options: { scaleFactor: number; width: number; height: number; buffer: Buffer }): void
  setTemplateImage(value: boolean): void
}

function makeFakeImage(tag: string, width: number, height: number, empty = false): FakeImage {
  const image: FakeImage = {
    tag,
    width,
    height,
    template: false,
    reps: [],
    isEmpty: () => empty,
    getSize: () => ({ width: image.width, height: image.height }),
    resize: (options) =>
      makeFakeImage(
        `${tag}@${options.width ?? width}x${options.height ?? height}`,
        options.width ?? width,
        options.height ?? height,
        empty,
      ),
    toPNG: () => Buffer.from([1, 2, 3, 4]),
    addRepresentation: (options) => {
      image.reps.push({ scaleFactor: options.scaleFactor, width: options.width, height: options.height })
    },
    setTemplateImage: (value) => {
      image.template = value
    },
  }
  return image
}

function makeMockNativeImageApi(knownDataUrls: ReadonlyMap<string, FakeImage>) {
  let emptySeq = 0
  let decodeCount = 0
  const api: MenuNativeImageApi = {
    createEmpty: () => {
      const img = makeFakeImage(`multi_${(emptySeq += 1)}`, 16, 16)
      img.isEmpty = () => img.reps.length === 0
      return img as unknown as NativeImage
    },
    createFromBuffer: (buffer) => makeFakeImage(`buf_${buffer.length}`, 16, 16) as unknown as NativeImage,
    createFromDataURL: (dataUrl) => {
      decodeCount += 1
      return (knownDataUrls.get(dataUrl) ?? makeFakeImage('empty', 0, 0, true)) as unknown as NativeImage
    },
  }
  return { api, getDecodeCount: () => decodeCount }
}

function nodeOf(
  partial: Partial<BookmarkNode> & Pick<BookmarkNode, 'id' | 'parentId' | 'kind' | 'title'>,
): BookmarkNode {
  return {
    sessionId: 'sess_1',
    root: 'toolbar',
    url: null,
    position: 0,
    createdAt: 1000,
    updatedAt: 1000,
    ...partial,
  }
}

describe('bookmark folder menu icons', () => {
  it('encodeRgbaPng 产出合法 PNG 文件头与指定宽高', () => {
    const png = encodeRgbaPng(16, 16, new Uint8Array(16 * 16 * 4))
    expect(png.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
    expect(png.readUInt32BE(16)).toBe(16)
    expect(png.readUInt32BE(20)).toBe(16)
  })

  it('二级及更深子目录的文件夹与 URL 书签均带图标，且同源复用缓存解码', () => {
    const githubDataUrl =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg=='
    const brokenDataUrl =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
    const { api, getDecodeCount } = makeMockNativeImageApi(
      new Map<string, FakeImage>([
        [githubDataUrl, makeFakeImage('github', 32, 32)],
        [brokenDataUrl, makeFakeImage('broken', 0, 0, true)],
      ]),
    )
    const icons = createBookmarkMenuIconResolver(
      {
        'https://github.com': githubDataUrl,
        'https://broken.example': brokenDataUrl,
      },
      api,
    )

    const childrenOf = new Map<string, BookmarkNode[]>([
      [
        'root_folder',
        [
          nodeOf({ id: 'sub_folder', parentId: 'root_folder', kind: 'folder', title: '子目录', position: 0 }),
          nodeOf({
            id: 'bm_1',
            parentId: 'root_folder',
            kind: 'url',
            title: 'GitHub 首页',
            url: 'https://github.com/home',
            position: 1,
          }),
          nodeOf({
            id: 'bm_2',
            parentId: 'root_folder',
            kind: 'url',
            title: 'GitHub Issues',
            url: 'https://github.com/issues',
            position: 2,
          }),
        ],
      ],
      [
        'sub_folder',
        [
          nodeOf({
            id: 'bm_3',
            parentId: 'sub_folder',
            kind: 'url',
            title: '未缓存站点',
            url: 'https://uncached.example/page',
            position: 0,
          }),
          nodeOf({
            id: 'bm_4',
            parentId: 'sub_folder',
            kind: 'url',
            title: '损坏图标站点',
            url: 'https://broken.example/page',
            position: 1,
          }),
          nodeOf({ id: 'empty_sub', parentId: 'sub_folder', kind: 'folder', title: '空子目录', position: 2 }),
        ],
      ],
    ])

    const opened: string[] = []
    const template = buildFolderMenuTemplate({
      folderId: 'root_folder',
      childrenOf,
      openUrl: (url) => opened.push(url),
      icons,
    })

    expect(template).toHaveLength(3)
    const subFolderItem = template[0]!
    const gh1 = template[1]!
    const gh2 = template[2]!

    expect(subFolderItem.label).toBe('子目录')
    expect(subFolderItem.icon).toBeDefined()
    expect(gh1.icon).toBeDefined()
    // 同 origin 命中同一个已转换图标且只解码一次（github.com 1 次 + 子目录 broken.example 1 次 = 2 次）
    expect(gh2.icon).toBe(gh1.icon)
    expect(getDecodeCount()).toBe(2)

    const subMenu = subFolderItem.submenu as Electron.MenuItemConstructorOptions[]
    expect(subMenu).toHaveLength(3)
    const uncached = subMenu[0]!
    const broken = subMenu[1]!
    const emptySub = subMenu[2]!

    // 未缓存和解码失败的 URL 均回退到默认地球图标（且与文件夹图标不同）
    expect(uncached.icon).toBeDefined()
    expect(broken.icon).toBe(uncached.icon)
    expect(uncached.icon).not.toBe(gh1.icon)
    expect(uncached.icon).not.toBe(subFolderItem.icon)
    expect(emptySub.icon).toBe(subFolderItem.icon)
    expect(emptySub.submenu).toEqual([{ label: '（空文件夹）', enabled: false }])
  })

  it('环状书签树不触发递归栈溢出，跨身份打开文件夹菜单被拒绝', () => {
    const icons = createBookmarkMenuIconResolver({})
    const cyclicChildren = new Map<string, BookmarkNode[]>([
      ['folder_a', [nodeOf({ id: 'folder_b', parentId: 'folder_a', kind: 'folder', title: 'B', position: 0 })]],
      ['folder_b', [nodeOf({ id: 'folder_a', parentId: 'folder_b', kind: 'folder', title: 'A', position: 0 })]],
    ])
    const cyclicTemplate = buildFolderMenuTemplate({
      folderId: 'folder_a',
      childrenOf: cyclicChildren,
      openUrl: () => undefined,
      icons,
    })
    expect(cyclicTemplate).toHaveLength(1)
    expect(cyclicTemplate[0]?.submenu).toEqual([{ label: '（空文件夹）', enabled: false }])

    const runHuman = vi.fn()
    const fakeCtx = {
      windowManager: {
        windows: new Map([['win_1', { sessionId: 'ses_active', uiScale: 1, host: { window: {} } }]]),
      },
      core: {
        store: {
          getBookmarkNode: () =>
            nodeOf({ id: 'bm_other', sessionId: 'ses_other', parentId: '', kind: 'folder', title: '他店' }),
        },
        runHuman,
      },
    } as unknown as Context
    expect(() => showFolderMenu(fakeCtx, 'win_1', { bookmarkId: 'bm_other', x: 10, y: 20 })).toThrowError(GinkoError)
    expect(runHuman).not.toHaveBeenCalled()
  })
})

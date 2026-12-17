import { describe, expect, it } from 'vitest'
import { MemoryBrowserStore } from '../src/store/memory-store'
import { flattenBookmarkNodes, nextSiblingPosition } from '../src/store/bookmark-tree'
import { parseChromeBookmarksHtml, planBookmarkTreeImport } from '../src/migration/bookmarks'
import { newId } from '../src/ids'
import { createDefaultSessionPolicy } from '../src/session/types'

const now = 1_700_000_000_000

function storeWithSession(): { store: MemoryBrowserStore; sessionId: string } {
  const store = new MemoryBrowserStore()
  const sessionId = newId('ses', now)
  store.insertSession({
    id: sessionId,
    name: '默认',
    color: 'crimson',
    platform: 'generic',
    proxy: { mode: 'system' },
    partitionKey: `session:${sessionId}`,
    storagePath: `/tmp/${sessionId}`,
    health: 'unknown',
    identityFingerprint: 'generic',
    identityEpoch: 0,
    policy: createDefaultSessionPolicy(),
    createdAt: now,
    lastUsedAt: now,
    pinned: false,
    position: 0,
  })
  return { store, sessionId }
}

describe('bookmark_nodes 树', () => {
  it('导入树按双根落位、other 去前缀、同父去重', () => {
    const html = [
      '<DL><p>',
      '<DT><H3 PERSONAL_TOOLBAR_FOLDER="true">书签栏</H3>',
      '<DL><p><DT><A HREF="https://a.example/">A</A>',
      '<DT><H3>CI/CD</H3><DL><p><DT><A HREF="https://b.example/">B</A></DL><p>',
      '</DL><p>',
      '<DT><H3>其他书签</H3>',
      '<DL><p><DT><A HREF="https://c.example/">C</A></DL><p>',
      '</DL><p>',
    ].join('')
    const parsed = parseChromeBookmarksHtml(html)
    const plan = planBookmarkTreeImport({ parsed, sessionId: 's1', now, idGenerator: () => newId('bm', now) })
    expect(plan.urlCount).toBe(3)
    expect(plan.nodes.filter((node) => node.kind === 'folder').map((node) => node.title)).toEqual(['CI/CD'])
    expect(plan.nodes.filter((node) => node.kind === 'url').map((node) => node.root)).toEqual([
      'toolbar',
      'toolbar',
      'other',
    ])
    const { store, sessionId } = storeWithSession()
    store.insertImportedTree(plan.nodes.map((node) => ({ ...node, sessionId })))
    const tree = store.listBookmarkTree(sessionId)
    expect(tree.filter((node) => node.root === 'toolbar')).toHaveLength(3)
    expect(tree.filter((node) => node.root === 'other')).toHaveLength(1)
    const flat = store.listBookmarks(sessionId)
    expect(flat.map((bookmark) => bookmark.folder).sort()).toEqual(['', 'CI/CD', '其他书签'])
  })

  it('跨身份父节点、自环与子树移动被拒绝；删除文件夹级联', () => {
    const { store, sessionId } = storeWithSession()
    const folder = store.createBookmarkFolder({
      sessionId,
      parentId: '',
      root: 'toolbar',
      kind: 'folder',
      title: 'F',
    })
    const child = store.insertImportedTree([
      {
        sessionId,
        parentId: folder.id,
        root: 'toolbar',
        kind: 'url',
        title: 'A',
        url: 'https://a.example/',
        position: 0,
      },
    ])
    expect(child).toBe(1)
    expect(() => store.moveBookmarkNode(folder.id, { parentId: folder.id, root: 'toolbar' }, now)).toThrow()
    const other = store.createBookmarkFolder({ sessionId, parentId: '', root: 'other', kind: 'folder', title: 'O' })
    expect(() => store.moveBookmarkNode(folder.id, { parentId: other.id, root: 'toolbar' }, now)).toThrow()
    expect(store.removeBookmarkNode(folder.id)).toBe(true)
    expect(store.listBookmarkTree(sessionId).some((node) => node.parentId === folder.id)).toBe(false)
  })

  it('flatten 不按 / 反拆文件夹名', () => {
    const nodes = [
      {
        id: 'f1',
        scope: 'session' as const,
        sessionId: 's',
        parentId: '',
        root: 'toolbar' as const,
        kind: 'folder' as const,
        title: 'CI/CD',
        url: null,
        position: 0,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'u1',
        scope: 'session' as const,
        sessionId: 's',
        parentId: 'f1',
        root: 'toolbar' as const,
        kind: 'url' as const,
        title: 'A',
        url: 'https://a.example/',
        position: 0,
        createdAt: now,
        updatedAt: now,
      },
    ]
    expect(flattenBookmarkNodes(nodes).map((entry) => entry.folder)).toEqual(['CI/CD'])
  })
})

describe('书签树：position 空洞与跨根移动', () => {
  it('删除中间兄弟后，新 position 取 MAX+1 而不是兄弟数', () => {
    expect(nextSiblingPosition([])).toBe(0)
    expect(nextSiblingPosition([{ position: 0 }, { position: 1 }])).toBe(2)
    // 删掉 position=1 后剩 0,2：兄弟数 2 会撞唯一索引，MAX+1 = 3 才对
    expect(nextSiblingPosition([{ position: 0 }, { position: 2 }])).toBe(3)
    expect(nextSiblingPosition([{ position: 0 }, { position: 1.5 }])).toBe(2.5)
  })

  it('文件夹跨根移动时子孙节点的 root 跟着改（否则子树在目标根视图里消失）', () => {
    const { store, sessionId } = storeWithSession()
    const folder = store.createBookmarkFolder({
      sessionId,
      parentId: '',
      root: 'toolbar',
      kind: 'folder',
      title: '待迁移',
    })
    const child = store.createBookmarkFolder({
      sessionId,
      parentId: folder.id,
      root: 'toolbar',
      kind: 'folder',
      title: '子文件夹',
    })
    const urlId = newId('bm', now + 5)
    store.insertImportedTree([
      {
        id: urlId,
        sessionId,
        parentId: child.id,
        root: 'toolbar',
        kind: 'url',
        title: 'A',
        url: 'https://a.example/',
        position: 0,
        createdAt: now,
        updatedAt: now,
      },
    ])
    store.moveBookmarkNode(folder.id, { parentId: '', root: 'other' }, now)
    const other = store.listBookmarkTree(sessionId, 'other')
    expect(other.map((node) => node.id).sort()).toEqual([folder.id, child.id, urlId].sort())
    expect(other.every((node) => node.root === 'other')).toBe(true)
    expect(store.listBookmarkTree(sessionId, 'toolbar')).toHaveLength(0)
  })
})

describe('书签存在性：快照只问布尔，不拉整棵树', () => {
  it('isUrlBookmarked 同时命中树节点与旧扁平行', () => {
    const { store, sessionId } = storeWithSession()
    store.insertImportedTree([
      {
        id: newId('bm', now + 1),
        sessionId,
        parentId: '',
        root: 'toolbar',
        kind: 'url',
        title: 'A',
        url: 'https://a.example/',
        position: 0,
        createdAt: now,
        updatedAt: now,
      },
    ])
    expect(store.isUrlBookmarked(sessionId, 'https://a.example/')).toBe(true)
    expect(store.isUrlBookmarked(sessionId, 'https://b.example/')).toBe(false)
    store.insertBookmark({
      id: newId('bm', now + 2),
      sessionId,
      folder: '',
      title: 'B',
      url: 'https://b.example/',
      position: 0,
      createdAt: now,
    })
    expect(store.isUrlBookmarked(sessionId, 'https://b.example/')).toBe(true)
  })
})

describe('书签树：孤儿与嵌套上限', () => {
  it('导入树拒绝不存在的父节点（不能写孤儿）', () => {
    const { store, sessionId } = storeWithSession()
    expect(() =>
      store.insertImportedTree([
        {
          id: newId('bm', now + 9),
          sessionId,
          parentId: 'bm_missing_parent',
          root: 'toolbar',
          kind: 'url',
          title: 'A',
          url: 'https://a.example/',
          position: 0,
          createdAt: now,
          updatedAt: now,
        },
      ]),
    ).toThrow(/父书签节点不存在/)
  })

  it('移动时拒绝超过 64 层的嵌套', () => {
    const { store, sessionId } = storeWithSession()
    let parentId = ''
    for (let index = 0; index < 64; index += 1) {
      const folder = store.createBookmarkFolder({
        sessionId,
        parentId,
        root: 'toolbar',
        kind: 'folder',
        title: `F${index}`,
      })
      parentId = folder.id
    }
    const mover = store.createBookmarkFolder({
      sessionId,
      parentId: '',
      root: 'toolbar',
      kind: 'folder',
      title: 'mover',
    })
    expect(() => store.moveBookmarkNode(mover.id, { parentId, root: 'toolbar' }, now)).toThrow(/64 层/)
  })
})

describe('书签标题上限', () => {
  it('创建文件夹拒绝超长标题，导入 URL 标题截断到上限', () => {
    const { store, sessionId } = storeWithSession()
    expect(() =>
      store.createBookmarkFolder({
        sessionId,
        parentId: '',
        root: 'toolbar',
        kind: 'folder',
        title: '长'.repeat(600),
      }),
    ).toThrow(/512/)
    store.insertImportedTree([
      {
        id: newId('bm', now + 30),
        sessionId,
        parentId: '',
        root: 'toolbar',
        kind: 'url',
        title: '标'.repeat(600),
        url: 'https://long.example/',
        position: 0,
        createdAt: now,
        updatedAt: now,
      },
    ])
    const nodes = store.listBookmarkTree(sessionId)
    const urlNode = nodes.find((node) => node.url === 'https://long.example/')
    expect(urlNode?.title.length).toBe(512)
  })
})

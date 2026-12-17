import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createDefaultSessionPolicy, MemoryBrowserStore } from '@ginko/browser-core'
import { ChromeImporter } from '../../src/adapters/electron/chrome-import'

vi.mock('electron', () => ({
  app: { getPath: () => tmpdir() },
  dialog: { showOpenDialog: vi.fn() },
}))

const PNG_1X1_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg=='
const PNG_OTHER_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='

describe('ChromeImporter：favicon 导入回填', () => {
  const tempDirs: string[] = []

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('导入 HTML 时回填缺失的站点图标，但不覆盖已存在的缓存图标', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ginko-import-favicon-'))
    tempDirs.push(dir)
    const filePath = join(dir, 'bookmarks.html')
    writeFileSync(
      filePath,
      `<!DOCTYPE NETSCAPE-Bookmark-file-1>
<DL><p>
  <DT><H3 PERSONAL_TOOLBAR_FOLDER="true">书签栏</H3>
  <DL><p>
    <DT><A HREF="https://fresh.example/" ICON="${PNG_1X1_DATA_URL}">Fresh</A>
    <DT><A HREF="https://cached.example/" ICON="${PNG_1X1_DATA_URL}">Cached</A>
  </DL><p>
</DL><p>`,
      'utf8',
    )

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
    })
    store.upsertSiteFavicon({
      sessionId: 'ses_1',
      origin: 'https://cached.example',
      dataUrl: PNG_OTHER_DATA_URL,
      updatedAt: 50,
    })

    const importer = new ChromeImporter({ store, clock: { now: () => 200 } })
    const result = importer.importBookmarksFile('ses_1', filePath, 'html')
    expect(result.ok).toBe(true)
    expect(result.imported).toBe(2)
    expect(store.getSiteFavicon('ses_1', 'https://fresh.example')?.dataUrl).toBe(PNG_1X1_DATA_URL)
    expect(store.getSiteFavicon('ses_1', 'https://cached.example')?.dataUrl).toBe(PNG_OTHER_DATA_URL)
  })

  it('批量导入超过 500 站点图标时不驱逐用户近期实访采集的站点图标', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ginko-import-cap-'))
    tempDirs.push(dir)
    const filePath = join(dir, 'bookmarks-many.html')
    const rows: string[] = []
    for (let i = 0; i < 510; i += 1) {
      rows.push(`<DT><A HREF="https://import-${i}.example/" ICON="${PNG_1X1_DATA_URL}">I${i}</A>`)
    }
    writeFileSync(
      filePath,
      `<!DOCTYPE NETSCAPE-Bookmark-file-1><DL><p><DT><H3 PERSONAL_TOOLBAR_FOLDER="true">书签栏</H3><DL><p>${rows.join('\n')}</DL><p></DL><p>`,
      'utf8',
    )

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
    })
    store.upsertSiteFavicon({
      sessionId: 'ses_1',
      origin: 'https://live-visited.example',
      dataUrl: PNG_OTHER_DATA_URL,
      updatedAt: 50,
    })

    const importer = new ChromeImporter({ store, clock: { now: () => 200 } })
    const result = importer.importBookmarksFile('ses_1', filePath, 'html')
    expect(result.ok).toBe(true)
    expect(store.getSiteFavicon('ses_1', 'https://live-visited.example')?.dataUrl).toBe(PNG_OTHER_DATA_URL)
    expect(Object.keys(store.listSiteFavicons('ses_1'))).toHaveLength(500)
  })
})

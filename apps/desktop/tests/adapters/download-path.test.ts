/** 下载落盘路径：同名不覆盖、预留路径、路径穿越消毒。 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { downloadNameWithSuffix } from '@ginko/browser-core'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { resolveDownloadSavePath } from '../../src/adapters/electron/download-path'

let dir = ''
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ginko-download-path-'))
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe('resolveDownloadSavePath', () => {
  it('不覆盖已存在文件，按 Chrome 习惯加 (n)', () => {
    writeFileSync(join(dir, 'report.pdf'), 'old')
    expect(resolveDownloadSavePath(dir, 'report.pdf')).toBe(join(dir, 'report (1).pdf'))
    writeFileSync(join(dir, 'report (1).pdf'), 'old')
    expect(resolveDownloadSavePath(dir, 'report.pdf')).toBe(join(dir, 'report (2).pdf'))
  })

  it('本进程已预留但尚未落盘的路径同样跳过', () => {
    const reserved = new Set([join(dir, 'a.zip')])
    expect(resolveDownloadSavePath(dir, 'a.zip', reserved)).toBe(join(dir, 'a (1).zip'))
  })

  it('极端同名（1000 个）仍不覆盖，回退到毫秒序号', () => {
    const reserved = new Set<string>()
    for (let index = 0; index < 1_000; index += 1) {
      reserved.add(join(dir, downloadNameWithSuffix('a.zip', index)))
    }
    const path = resolveDownloadSavePath(dir, 'a.zip', reserved)
    expect(reserved.has(path)).toBe(false)
    expect(path.startsWith(join(dir, 'a ('))).toBe(true)
  })

  it('文件名先消毒，挡路径穿越', () => {
    expect(resolveDownloadSavePath(dir, '../../evil.sh')).toBe(join(dir, 'evil.sh'))
    expect(resolveDownloadSavePath(dir, 'C:\\Windows\\x.exe')).toBe(join(dir, 'x.exe'))
  })
})

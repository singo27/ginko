/** 下载落盘路径决策（纯 Node，无 Electron 依赖，便于单测）。 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { downloadNameWithSuffix, sanitizeDownloadFileName } from '@ginko/browser-core'

/**
 * 文件名先消毒（只留基础名，杜绝 `../` 逃逸），同名时按 Chrome 习惯加 ` (n)`，
 * 绝不静默覆盖已存在的文件；`reserved` 用于本进程已分配但尚未落盘的路径（并发同名下载）。
 */
export function resolveDownloadSavePath(
  downloadsDir: string,
  rawFileName: string,
  reserved?: ReadonlySet<string>,
): string {
  const fileName = sanitizeDownloadFileName(rawFileName)
  const taken = (path: string): boolean => existsSync(path) || reserved?.has(path) === true
  let candidate = join(downloadsDir, fileName)
  let index = 1
  while (taken(candidate)) {
    // 极端情况下 1000 个同名文件仍冲突：用毫秒序号兜底，绝不回退到覆盖已有文件。
    if (index > 999) {
      candidate = join(downloadsDir, downloadNameWithSuffix(fileName, Date.now()))
      break
    }
    candidate = join(downloadsDir, downloadNameWithSuffix(fileName, index))
    index += 1
  }
  return candidate
}

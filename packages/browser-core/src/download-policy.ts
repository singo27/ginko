/**
 * 危险文件下载提示策略（M1a 刚需，`decisions/0029` §2.7）。
 *
 * 产品口径：对可执行 / 脚本类扩展名在下载开始前警示并要求确认；
 * **不做杀毒与信誉查询**（这不是安全承诺，只是产品提示）。
 */
const DANGEROUS_EXTENSIONS: ReadonlySet<string> = new Set([
  'exe',
  'dmg',
  'pkg',
  'msi',
  'bat',
  'cmd',
  'ps1',
  'js',
  'vbs',
  'sh',
  'command',
  'app',
  'scr',
  'com',
  'jar',
  'lnk',
])

/** 危险 / 可执行文件扩展名清单（单一真源）。 */
export const DANGEROUS_DOWNLOAD_EXTENSIONS: readonly string[] = [...DANGEROUS_EXTENSIONS]

export type DownloadRisk = {
  /** 是否需要在下载开始前弹确认。 */
  needsConfirmation: boolean
  /** 命中的扩展名（小写，不含点）；未命中为 null。 */
  extension: string | null
}

/** 取文件名扩展名（小写、不含点）；`name.` / 无扩展名返回空串。 */
export function downloadExtension(fileName: string): string {
  const baseName = fileName.split(/[\\/]/).pop() ?? fileName
  const lastDot = baseName.lastIndexOf('.')
  if (lastDot < 0 || lastDot === baseName.length - 1) return ''
  return baseName.slice(lastDot + 1).toLowerCase()
}

/** 判断下载是否需要人工确认（危险扩展名；同时对消毒后落盘名判定，保证单调性）。 */
export function classifyDownloadRisk(fileName: string): DownloadRisk {
  const sanitizedExt = downloadExtension(sanitizeDownloadFileName(fileName))
  if (sanitizedExt !== '' && DANGEROUS_EXTENSIONS.has(sanitizedExt)) {
    return { needsConfirmation: true, extension: sanitizedExt }
  }
  const rawExt = downloadExtension(fileName)
  const dangerous = rawExt !== '' && DANGEROUS_EXTENSIONS.has(rawExt)
  return { needsConfirmation: dangerous, extension: dangerous ? rawExt : null }
}

/** 落盘文件名的最大字符数（保留扩展名），防止异常长的 Content-Disposition 打爆文件系统。 */
export const DOWNLOAD_FILE_NAME_MAX = 180

/**
 * 把服务端给的下载文件名收敛成安全的基础名（落盘前唯一入口）。
 *
 * - 只取路径最后一段：`../../evil.sh` / `C:\Windows\x.exe` → `evil.sh` / `x.exe`；
 * - 去掉 NUL 与控制字符、首尾空白；`.` / `..` / 空串回落为 `download`；
 * - 超长时保留扩展名并截断主名；
 * - 不改变大小写与用户可见文案（危险扩展名判定仍由 `classifyDownloadRisk` 负责）。
 */
export function sanitizeDownloadFileName(fileName: string): string {
  const base = fileName.split(/[\\/]/).pop() ?? ''
  // eslint-disable-next-line no-control-regex -- 这里就是要剔除 NUL 与控制字符
  const withoutControl = base.replace(/[\u0000-\u001f\u007f]/g, '')
  // Windows 非法字符统一替换；末尾的点和空格在 Windows 上会被静默丢弃，先自己收干净。
  const portable = withoutControl
    .replace(/[<>:"|?*]/g, '_')
    .replace(/[. ]+$/, '')
    .trim()
  if (portable === '' || portable === '.' || portable === '..') return 'download'
  const cleaned = portable
  if (cleaned.length <= DOWNLOAD_FILE_NAME_MAX) return cleaned
  const lastDot = cleaned.lastIndexOf('.')
  const hasExtension = lastDot > 0 && cleaned.length - lastDot <= 16
  const extension = hasExtension ? cleaned.slice(lastDot) : ''
  const stem = hasExtension ? cleaned.slice(0, lastDot) : cleaned
  const room = Math.max(1, DOWNLOAD_FILE_NAME_MAX - extension.length)
  return `${stem.slice(0, room)}${extension}`
}

/** 同名冲突时的候选名：`report.pdf` → `report (1).pdf`（严格遵守 `DOWNLOAD_FILE_NAME_MAX` 上限）。 */
export function downloadNameWithSuffix(fileName: string, index: number): string {
  const safe = fileName.length > DOWNLOAD_FILE_NAME_MAX ? sanitizeDownloadFileName(fileName) : fileName
  if (index <= 0) return safe
  const lastDot = safe.lastIndexOf('.')
  const hasExtension = lastDot > 0 && safe.length - lastDot <= 16
  const stem = hasExtension ? safe.slice(0, lastDot) : safe
  const extension = hasExtension ? safe.slice(lastDot) : ''
  const suffix = ` (${index})`
  const room = Math.max(1, DOWNLOAD_FILE_NAME_MAX - suffix.length - extension.length)
  return `${stem.slice(0, room)}${suffix}${extension}`
}

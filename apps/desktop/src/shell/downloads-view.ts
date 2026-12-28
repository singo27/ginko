/** 下载条目展示口径（纯函数）：状态文案、可执行动作、进度百分比。壳层多处复用。 */
import type { DownloadSummary } from '@ginko/desktop-contracts'
import { formatBytes } from './format'

export type DownloadTone = 'active' | 'success' | 'muted' | 'danger'

export type DownloadPresentation = {
  stateLabel: string
  tone: DownloadTone
  /** 进度百分比（0–100）；总量未知或已结束时为 null（不画进度条）。 */
  progressPercent: number | null
  /** 「12.3 MB / 45.6 MB」或「12.3 MB（总大小未知）」。 */
  sizeLabel: string
  canOpen: boolean
  canReveal: boolean
  canCancel: boolean
  canRetry: boolean
}

const STATE_LABELS: Record<DownloadSummary['state'], { label: string; tone: DownloadTone }> = {
  progressing: { label: '下载中', tone: 'active' },
  completed: { label: '已完成', tone: 'success' },
  cancelled: { label: '已取消', tone: 'muted' },
  interrupted: { label: '已中断', tone: 'danger' },
}

export function describeDownload(
  download: Pick<DownloadSummary, 'state' | 'receivedBytes' | 'totalBytes'>,
): DownloadPresentation {
  const meta = STATE_LABELS[download.state]
  const total = download.totalBytes
  const knownTotal = Number.isFinite(total) && total > 0
  const progressPercent = knownTotal
    ? Math.min(100, Math.max(0, Math.round((download.receivedBytes / total) * 100)))
    : download.state === 'completed'
      ? 100
      : null
  const sizeLabel = knownTotal
    ? `${formatBytes(download.receivedBytes)} / ${formatBytes(total)}`
    : `${formatBytes(download.receivedBytes)}（总大小未知）`
  return {
    stateLabel: meta.label,
    tone: meta.tone,
    progressPercent: download.state === 'progressing' ? progressPercent : null,
    sizeLabel,
    canOpen: download.state === 'completed',
    canReveal: download.state === 'completed' || download.state === 'interrupted' || download.state === 'cancelled',
    canCancel: download.state === 'progressing',
    canRetry: download.state === 'interrupted' || download.state === 'cancelled',
  }
}

const FAST_ASCII_HTTP_HOST_RE = /^(https?):\/\/([a-zA-Z0-9.-]+)(?::(\d+))?(?:[/?#]|$)/

/** URL 的主机名（坏 URL 返回空串；仅用于副标题提示，不参与任何判定）。 */
export function downloadHostLabel(url: string): string {
  const fast = FAST_ASCII_HTTP_HOST_RE.exec(url)
  if (fast !== null) {
    const scheme = fast[1]!.toLowerCase()
    const host = fast[2]!.toLowerCase()
    const port = fast[3]
    if (host !== '' && !host.includes('..')) {
      const isDefaultPort = (scheme === 'https' && port === '443') || (scheme === 'http' && port === '80')
      return port !== undefined && !isDefaultPort ? `${host}:${port}` : host
    }
  }
  try {
    return new URL(url).host
  } catch {
    return ''
  }
}

function addStringMasks(s: string, out: Int32Array): void {
  const len = s.length
  if (len === 0) return
  let cLo = out[0]!
  let cHi = out[1]!
  let b0 = out[2]!
  let b1 = out[3]!
  let b2 = out[4]!
  let b3 = out[5]!
  let prev = s.charCodeAt(0)
  const bit0 = ((prev * 2654435761) >>> 26) & 63
  if (bit0 < 32) cLo |= 1 << bit0
  else cHi |= 1 << (bit0 - 32)

  for (let i = 1; i < len; i += 1) {
    const cur = s.charCodeAt(i)
    const cBit = ((cur * 2654435761) >>> 26) & 63
    if (cBit < 32) cLo |= 1 << cBit
    else cHi |= 1 << (cBit - 32)

    const bgHash = (((prev * 131 + cur) * 2654435761) >>> 25) & 127
    if (bgHash < 64) {
      if (bgHash < 32) b0 |= 1 << bgHash
      else b1 |= 1 << (bgHash - 32)
    } else if (bgHash < 96) {
      b2 |= 1 << (bgHash - 64)
    } else {
      b3 |= 1 << (bgHash - 96)
    }
    prev = cur
  }
  out[0] = cLo
  out[1] = cHi
  out[2] = b0
  out[3] = b1
  out[4] = b2
  out[5] = b3
}

const scratchMasks = new Int32Array(6)

type PreparedDownloadsIndex = {
  length: number
  first: DownloadSummary | undefined
  last: DownloadSummary | undefined
  lowerFileNames: string[]
  lowerUrls: string[]
  extraHosts: string[]
  charLo: Int32Array
  charHi: Int32Array
  bg0: Int32Array
  bg1: Int32Array
  bg2: Int32Array
  bg3: Int32Array
}

const downloadsIndexCache = new WeakMap<readonly DownloadSummary[], PreparedDownloadsIndex>()

function getPreparedDownloads(downloads: readonly DownloadSummary[]): PreparedDownloadsIndex {
  const len = downloads.length
  const first = downloads[0]
  const last = len > 0 ? downloads[len - 1] : undefined
  const cached = downloadsIndexCache.get(downloads)
  if (cached !== undefined && cached.length === len && cached.first === first && cached.last === last) {
    return cached
  }

  const lowerFileNames = new Array<string>(len)
  const lowerUrls = new Array<string>(len)
  const extraHosts = new Array<string>(len)
  const charLo = new Int32Array(len)
  const charHi = new Int32Array(len)
  const bg0 = new Int32Array(len)
  const bg1 = new Int32Array(len)
  const bg2 = new Int32Array(len)
  const bg3 = new Int32Array(len)

  for (let i = 0; i < len; i += 1) {
    const dl = downloads[i]!
    const lf = dl.fileName.toLowerCase()
    const lu = dl.url.toLowerCase()
    const host = downloadHostLabel(dl.url).toLowerCase()
    const extra = host !== '' && !lu.includes(host) ? host : ''
    scratchMasks.fill(0)
    addStringMasks(lf, scratchMasks)
    addStringMasks(lu, scratchMasks)
    if (extra !== '') addStringMasks(extra, scratchMasks)
    lowerFileNames[i] = lf
    lowerUrls[i] = lu
    extraHosts[i] = extra
    charLo[i] = scratchMasks[0]!
    charHi[i] = scratchMasks[1]!
    bg0[i] = scratchMasks[2]!
    bg1[i] = scratchMasks[3]!
    bg2[i] = scratchMasks[4]!
    bg3[i] = scratchMasks[5]!
  }

  const built: PreparedDownloadsIndex = {
    length: len,
    first,
    last,
    lowerFileNames,
    lowerUrls,
    extraHosts,
    charLo,
    charHi,
    bg0,
    bg1,
    bg2,
    bg3,
  }
  if (len >= 32) {
    downloadsIndexCache.set(downloads, built)
  }
  return built
}

/** 按关键词过滤下载记录：trim、大小写不敏感，匹配文件名 / 原始 URL / 主机名。 */
export function filterDownloads(downloads: DownloadSummary[], query: string): DownloadSummary[] {
  const keyword = query.trim().toLowerCase()
  if (keyword === '') return downloads
  if (downloads.length === 0) return []
  const prepared = getPreparedDownloads(downloads)
  scratchMasks.fill(0)
  addStringMasks(keyword, scratchMasks)
  const qLo = scratchMasks[0]!
  const qHi = scratchMasks[1]!
  const qb0 = scratchMasks[2]!
  const qb1 = scratchMasks[3]!
  const qb2 = scratchMasks[4]!
  const qb3 = scratchMasks[5]!
  const useBigram = keyword.length >= 2
  const out: DownloadSummary[] = []
  const charLo = prepared.charLo
  const charHi = prepared.charHi
  const bg0 = prepared.bg0
  const bg1 = prepared.bg1
  const bg2 = prepared.bg2
  const bg3 = prepared.bg3
  const lowerFileNames = prepared.lowerFileNames
  const lowerUrls = prepared.lowerUrls
  const extraHosts = prepared.extraHosts

  for (let i = 0; i < downloads.length; i += 1) {
    if (useBigram) {
      if ((bg0[i]! & qb0) !== qb0 || (bg1[i]! & qb1) !== qb1 || (bg2[i]! & qb2) !== qb2 || (bg3[i]! & qb3) !== qb3) {
        continue
      }
    } else if ((charLo[i]! & qLo) !== qLo || (charHi[i]! & qHi) !== qHi) {
      continue
    }
    const extra = extraHosts[i]!
    if (
      lowerFileNames[i]!.includes(keyword) ||
      lowerUrls[i]!.includes(keyword) ||
      (extra !== '' && extra.includes(keyword))
    ) {
      out.push(downloads[i]!)
    }
  }
  return out
}

/** 下载条目展示口径（纯函数）：状态文案、可执行动作、进度百分比。壳层多处复用。 */
import type { DownloadSummary } from '@ginko/contracts'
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

/** URL 的主机名（坏 URL 返回空串；仅用于副标题提示，不参与任何判定）。 */
export function downloadHostLabel(url: string): string {
  try {
    return new URL(url).host
  } catch {
    return ''
  }
}

/** 按关键词过滤下载记录：trim、大小写不敏感，匹配文件名 / 原始 URL / 主机名。 */
export function filterDownloads(downloads: DownloadSummary[], query: string): DownloadSummary[] {
  const keyword = query.trim().toLowerCase()
  if (keyword === '') return downloads
  return downloads.filter((download) => {
    const host = downloadHostLabel(download.url).toLowerCase()
    return (
      download.fileName.toLowerCase().includes(keyword) ||
      download.url.toLowerCase().includes(keyword) ||
      host.includes(keyword)
    )
  })
}

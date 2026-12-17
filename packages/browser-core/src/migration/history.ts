/**
 * Chrome 历史迁移的纯映射层（M1a 步骤 6b）。
 *
 * 职责边界：
 * - 本模块**不读 Chrome 的 SQLite**：Chrome 运行时 `History` 被占用，适配层
 *   必须先把库复制到临时目录再以只读方式打开（`0029` §2 第 2 条）；本模块只接收
 *   已读出的行，把 Chrome/WebKit 时间换算成 Unix 毫秒并映射成待落库形状；
 * - 时间换算要小心：Chrome 时间戳是「1601-01-01 UTC 起的**微秒**」，2026 年的值
 *   约 1.3e16，超过 `Number.MAX_SAFE_INTEGER`（约 9.007e15），因此 number 与
 *   bigint 两条路径都要支持（SQLite 的 `INTEGER` 用 bigint 读才无损）；
 * - 映射失败的行**跳过并计数**，绝不抛错：失败可跳过、不阻塞启动（`0029` §2）。
 *
 * 权威出处：`docs/decisions/01-foundation-and-architecture.md`、
 * `docs/product/product-design.md` §4；存储形状见 `src/core/store/types.ts`。
 */
import type { HistoryEntryRecord } from '../store/types'
import { isAllowedNavigationUrl, normalizeUrlForCompare } from '../url'

/** 从 Chrome `History` 表读出的一行（只保留导入需要的列）。 */
export interface ChromeHistoryRow {
  url: string
  title: string
  /** Chrome/WebKit 时间：1601-01-01 UTC 起的微秒（`History.last_visit_time`）。 */
  last_visit_time: number | bigint
}

/** Chrome 时间原点（1601-01-01T00:00:00Z）与 Unix 原点的毫秒差。 */
export const CHROME_EPOCH_OFFSET_MS = 11_644_473_600_000

/** 历史导入默认条数（首次迁移不淹没有限的历史面板）。 */
export const CHROME_HISTORY_IMPORT_DEFAULT_LIMIT = 5_000
/** 历史导入硬上限（防止把整库几十万行灌进当前身份）。 */
export const CHROME_HISTORY_IMPORT_MAX_LIMIT = 20_000

const CHROME_EPOCH_OFFSET_BIGINT = 11_644_473_600_000n
const MAX_SAFE_INTEGER_BIGINT = BigInt(Number.MAX_SAFE_INTEGER)

/**
 * Chrome/WebKit 时间（1601 起微秒）→ Unix 毫秒。
 *
 * - 毫秒向下取整（微秒余数直接截断，与 Chrome UI 显示精度一致）；
 * - 非法输入（非有限数 / 非正数 / 早于 1601 原点 / 超出安全整数范围）返回 0，
 *   由调用方按「不可用行」处理，不做异常传播；
 * - bigint 路径全程用 BigInt 运算后再收敛为 number，避免 1.3e16 量级的精度丢失。
 */
export function chromeTimeToUnixMs(value: number | bigint): number {
  if (typeof value === 'bigint') {
    if (value <= 0n) return 0
    const millis = value / 1000n - CHROME_EPOCH_OFFSET_BIGINT
    if (millis <= 0n || millis > MAX_SAFE_INTEGER_BIGINT) return 0
    return Number(millis)
  }
  if (!Number.isFinite(value) || value <= 0) return 0
  const millis = Math.trunc(value / 1000) - CHROME_EPOCH_OFFSET_MS
  if (millis <= 0 || !Number.isSafeInteger(millis)) return 0
  return millis
}

/** 待落库的历史行（id 由存储层自增）。 */
export type ChromeHistoryEntry = Omit<HistoryEntryRecord, 'id'>

export type ChromeHistoryImportOptions = {
  /** 导入目标身份。 */
  sessionId: string
  /**
   * 当前时间（毫秒）。预留给导入批次元数据 / 上层 UI 的「本次导入于 …」展示；
   * 映射本身**不改写** Chrome 记录的时间语义（避免时钟漂移把历史排序弄乱）。
   */
  now: number
  /** 最多导入多少条；缺省 `CHROME_HISTORY_IMPORT_DEFAULT_LIMIT`，收敛到 [1, 20000]。 */
  limit?: number
}

export type ChromeHistoryMappingResult = {
  /** 已按 visitedAt 降序排列、可直接逐条 insert 的历史行。 */
  entries: ChromeHistoryEntry[]
  /** 非 http(s) URL 的跳过条数。 */
  skippedNonHttp: number
  /** 不可用行条数：空 / 纯空白 url，或时间无法换算成有效 Unix 毫秒。 */
  skippedEmpty: number
  /** 排序后相邻的重复 URL 跳过条数（只保留最新一条）。 */
  skippedDuplicate: number
}

/** 把外部传入的 limit 收敛到契约范围（非法值退回默认值）。 */
export function clampHistoryImportLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return CHROME_HISTORY_IMPORT_DEFAULT_LIMIT
  const integer = Math.trunc(limit)
  if (integer < 1) return 1
  return Math.min(integer, CHROME_HISTORY_IMPORT_MAX_LIMIT)
}

/**
 * Chrome 历史行 → 待落库历史行。
 *
 * 规则（顺序即计数优先级）：
 * 1. url 为空 / 纯空白 → `skippedEmpty`；
 * 2. 非 `http:` / `https:` → `skippedNonHttp`；
 * 3. 时间换算不出有效毫秒 → `skippedEmpty`（该行没有可用的 visitedAt）；
 * 4. 空 title 用 url 兜底；
 * 5. 按 visitedAt 降序（同一毫秒保持输入顺序，排序稳定），相邻同 URL 只留最新一条
 *    计 `skippedDuplicate`，最多输出 `limit` 条。
 */
export function mapChromeHistoryRows(
  rows: readonly ChromeHistoryRow[],
  options: ChromeHistoryImportOptions,
): ChromeHistoryMappingResult {
  const { sessionId } = options
  const limit = clampHistoryImportLimit(options.limit)

  const candidates: ChromeHistoryEntry[] = []
  let skippedNonHttp = 0
  let skippedEmpty = 0

  for (const row of rows) {
    const url = typeof row.url === 'string' ? row.url.trim() : ''
    if (url === '') {
      skippedEmpty += 1
      continue
    }
    if (!isAllowedNavigationUrl(url)) {
      skippedNonHttp += 1
      continue
    }
    const visitedAt = chromeTimeToUnixMs(row.last_visit_time)
    if (visitedAt <= 0) {
      skippedEmpty += 1
      continue
    }
    const rawTitle = typeof row.title === 'string' ? row.title.trim() : ''
    candidates.push({
      sessionId,
      url,
      title: rawTitle === '' ? url : rawTitle,
      visitedAt,
    })
  }

  // Array.prototype.sort 自 ES2019 起保证稳定：同一 visitedAt 保持输入顺序，结果确定。
  candidates.sort((left, right) => right.visitedAt - left.visitedAt)

  const entries: ChromeHistoryEntry[] = []
  let skippedDuplicate = 0
  let previousCompareKey: string | null = null
  for (const candidate of candidates) {
    const compareKey = normalizeUrlForCompare(candidate.url)
    if (compareKey === previousCompareKey) {
      skippedDuplicate += 1
      continue
    }
    previousCompareKey = compareKey
    entries.push(candidate)
    if (entries.length >= limit) break
  }

  return { entries, skippedNonHttp, skippedEmpty, skippedDuplicate }
}

/** 导入结果面板用的简单汇总（数量与失败项对账）。 */
export type HistoryImportSummary = {
  imported: number
  skippedNonHttp: number
  skippedEmpty: number
}

/**
 * 汇总一次历史导入：`imported` 为实际映射出的条数，另附两类跳过数。
 *
 * 重复项（`skippedDuplicate`）不计入本摘要的「失败项」，因为它是排序后的
 * 同 URL 折叠（上层如需展示可自行读取 `ChromeHistoryMappingResult`）。
 */
export function summarizeHistoryImport(
  rows: readonly ChromeHistoryRow[],
  result: Pick<ChromeHistoryMappingResult, 'entries' | 'skippedNonHttp' | 'skippedEmpty'>,
): HistoryImportSummary {
  // 防御性收敛：映射结果不可能多于输入行数（契约断言，不抛错）。
  const imported = Math.min(result.entries.length, rows.length)
  return { imported, skippedNonHttp: result.skippedNonHttp, skippedEmpty: result.skippedEmpty }
}

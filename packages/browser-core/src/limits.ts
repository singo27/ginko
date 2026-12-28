/**
 * 运行时默认常量（唯一真源，不允许在业务代码里散落魔法数字）。
 *
 * 数值权威出处：
 * - 浏览器并发 / 收回 / 借出生命周期：`docs/design/01-browser/session-model.md` §5.2
 * - 控制面策略（确认卡 / 闸门 / 媒体 / 模板限额等）：`docs/design/02-control/control-plane.md` §9
 * - 后台 OSR 帧率 / 镜像：`docs/design/01-browser/tab-model.md` §5
 *
 * 测试与现场可用 `limitsWithOverrides()` 或 `limitsFromEnv()` 覆盖，不允许改常量本身。
 *
 * 例外：`PAGE_SNAPSHOT_MAX_*` / `PAGE_READ_MAX_CHARS`（探针共享）、`NOTICE_MAX_PER_WINDOW` / `READ_TAB_HINT_MS`（壳层共享）
 * 必须与只依赖 `@ginko/desktop-contracts` 的消费方共享，因此定义在 `@ginko/desktop-contracts`，本文件只汇总导出。
 */
import {
  ACTIVATION_GRACE_MS,
  DEFAULT_UI_SCALE,
  MAX_PROBE_FRAME_DEPTH,
  MAX_PROBE_FRAMES,
  NOTICE_MAX_PER_WINDOW,
  PAGE_READ_MAX_CHARS,
  PAGE_SNAPSHOT_MAX_CHARS,
  PAGE_SNAPSHOT_MAX_NODES,
  READ_TAB_HINT_MS,
  SUBFRAME_PROBE_TIMEOUT_MS,
} from '@ginko/desktop-contracts'

// ── 浏览器并发 / 超时 / 收回 / 借出（session-model §5.2）────────────────────

/** 单次调用租约的崩溃兜底 TTL（调用进行中由 main 心跳续租）。 */
export const LEASE_TTL_MS = 30_000
/** 调用进行中的租约续租间隔。 */
export const LEASE_HEARTBEAT_MS = 10_000
/** 界面整体缩放默认档（`decisions/0039`）。 */
export { DEFAULT_UI_SCALE }
/** 首屏显窗兜底：生产包到点仍未 `ready` 则强制显窗并告警（window-and-surface §3.2）。 */
export const BOOT_REVEAL_DEADLINE_MS = 400
/** 首屏显窗兜底的开发 / 未打包取值（Vite 首帧更慢，避免开发期误报）。 */
export const BOOT_REVEAL_DEADLINE_DEV_MS = 3_000
/** 窗口激活首击宽限（`decisions/0042`；契约常量在 `@ginko/desktop-contracts`）。 */
export { ACTIVATION_GRACE_MS }

/** 单条页面 URL 上限：超过即拒绝导航（防超大 URL 撑爆快照 / 持久化 / IPC）。 */
export const MAX_PAGE_URL_CHARS = 32_768
/** 标签标题上限（页面可控文本，快照 / 窗口标题 / 持久化共用）。 */
export const MAX_TAB_TITLE_CHARS = 1_024

/** 书签标题上限（人手输 / 导入 / MCP 共用；超出截断或拒绝）。 */
export const MAX_BOOKMARK_TITLE_CHARS = 512

/** 书签文件夹最大嵌套层数（导入解析与树操作共用；防深树递归爆栈）。 */
export const BOOKMARK_MAX_NESTING = 64

/** 站点图标缓存：单条 data URL 字符串上限（~18KB 原始字节）。 */
export const FAVICON_MAX_DATA_URL_CHARS = 24_576
/** 站点图标抓取响应体硬上限（256KB）。 */
export const FAVICON_MAX_FETCH_BYTES = 256 * 1024
/** 站点图标单次网络拉取超时。 */
export const FAVICON_FETCH_TIMEOUT_MS = 5_000
/** 站点图标规整目标边长（2× HiDPI 清晰）。 */
export const FAVICON_TARGET_PX = 32
/** 站点图标允许解码的最大宽/高像素（防解压缩炸弹 DoS）。 */
export const FAVICON_MAX_DIMENSION = 1_024
/** 单会话最多保留的站点图标 origin 数（按最近更新淘汰）。 */
export const FAVICON_MAX_ORIGINS_PER_SESSION = 500

// ── 诊断日志容量（control-plane §9；`decisions/0041`）────────────────────

/** 单文件切片上限；写前检查并滚动到 `-1`、`-2`。 */
export const DIAG_LOG_MAX_FILE_BYTES = 10 * 1024 ** 2
/** 日志保留天数（按日文件）。 */
export const DIAG_LOG_RETENTION_DAYS = 14
/** 日志目录总字节上限；超出优先删最旧日。 */
export const DIAG_LOG_TOTAL_MAX_BYTES = 200 * 1024 ** 2
/** 异步批量刷盘间隔。 */
export const DIAG_LOG_FLUSH_INTERVAL_MS = 200
/** 缓冲达到该字节数即提前刷盘。 */
export const DIAG_LOG_FLUSH_BYTES = 64 * 1024
/** 收回第二段等待 `Fetch.failRequest` 全部 settle 的上限；超时保持 CDP 附加并告警。 */
export const RECLAIM_NETSETTLE_MS = 2_000
/** 客户端断连后借出 `suspended` 的宽限；到期转 `expired` 并归还给人。 */
export const LEND_GRACE_MS = 600_000
/** 会话身份锁 / 写锁最大排队等待时长。 */
export const SESSION_LOCK_WAIT_MS = 15_000
/** 观看模式（`watch`）人离开后的最大暂停等待时长（M2 生效）。 */
export const PRESENCE_WAIT_MS = 300_000
/** 单个会话同时存活的可见标签（① 人的标签 + ② 客户端可见标签）硬上限。 */
export const MAX_VISIBLE_TABS_PER_SESSION = 50
/** 全应用未借出 `detached_idle` 人的可见标签同时驻留 `WebContentsView` 的硬上限（超出按 LRU 回收）。 */
export const MAX_LIVE_IDLE_HUMAN_VIEWS = 20
/** 未借出 `detached_idle` 人的可见标签静默回收 TTL（30 分钟）。 */
export const IDLE_TAB_DISCARD_MS = 1_800_000
/** 未借出 `detached_idle` 人的可见标签允许被 LRU 回收的最短冷却时长（60 秒）。 */
export const IDLE_TAB_MIN_COOLDOWN_MS = 60_000
/** 全应用同时存活的后台 OSR 标签硬上限（数值待内存实测）。 */
export const MAX_BACKGROUND_TABS_GLOBAL = 8
/** 全应用同时运行的钉版脚本驱动器硬上限。 */
export const MAX_CONCURRENT_RUNS_GLOBAL = 4
/** 单个会话同时进行的脚本运行上限。 */
export const MAX_CONCURRENT_RUNS_PER_SESSION = 2
/** 单个客户端（harness / 调度器）并发运行上限。 */
export const MAX_CONCURRENT_RUNS_PER_CLIENT = 3

// ── 控制面策略默认值（control-plane §9）────────────────────────────────────

/** 工具确认卡从生卡到过期的上限。 */
export const CONFIRMATION_TTL_MS = 900_000
/** 写端点闸门挂起上限；实际 TTL 取它与页面请求超时的较小值。 */
export const GATE_SUSPEND_TIMEOUT_MS = 60_000
/** MCP 同步响应的短窗口；到点原子 detached 并返回 `CONFIRMATION_REQUIRED`。 */
export const MCP_SHORT_WINDOW_MS = 3_000
/** 审计截图与回放媒体保留天数。 */
export const AUDIT_MEDIA_RETENTION_DAYS = 90
/** `audit/media/` 总目录上限，超出按最早时间滚动清理。 */
export const AUDIT_MEDIA_MAX_BYTES = 5 * 1024 ** 3
/** 四套默认模板生成 Grant 的默认有效期（天）。 */
export const GRANT_TEMPLATE_TTL_DAYS = 30
/** 投放调整类写动作的单次相对变化上限。 */
export const WRITE_MAX_RELATIVE_DELTA = 0.2
/** 每账户每小时写动作次数上限。 */
export const WRITE_MAX_PER_ACCOUNT_PER_HOUR = 5
/** 每身份每小时采集脚本运行次数上限。 */
export const SCRIPT_RUN_MAX_PER_IDENTITY_PER_HOUR = 12
/** 壳层「已被〈客户端名〉读取」轻提示时长（契约常量在 `@ginko/desktop-contracts`）。 */
export { READ_TAB_HINT_MS }
/** 跨身份粘贴来源标记的有效期。 */
export const CLIPBOARD_SOURCE_TTL_MS = 1_800_000
/** 单客户端待决确认卡上限。 */
export const MAX_PENDING_CONFIRMATIONS_PER_CLIENT = 8
/** 单客户端确认卡创建速率上限（次 / 窗口毫秒）。 */
export const CONFIRMATION_CREATE_RATE_PER_CLIENT = 20
/** 确认卡创建速率统计窗口。 */
export const CONFIRMATION_CREATE_RATE_WINDOW_MS = 60_000
/** 每挂载标签的请求摘要审计环形缓冲条数。 */
export const GATE_AUDIT_RING_SIZE = 256
/** 应用未启动错过调度点后，计划启动补跑的最大天数。 */
export const PLAN_CATCHUP_MAX_DAYS = 7
/** `page_wait` `load: 'networkidle'` 要求在途请求归零后持续静默的毫秒数（决策 `0060` / `control-plane.md` §9）。 */
export const NETWORK_IDLE_QUIET_MS = 500
/** 网络静默追踪器的单请求陈旧清理上限毫秒数（防长挂请求死锁，决策 `0060` / `control-plane.md` §9）。 */
export const NETWORK_IDLE_STALE_REQUEST_MS = 30_000

// ── 标签 / 后台 OSR（tab-model §5，M1b 使用）────────────────────────────────

/** 后台 OSR 标签无人查看镜像时的帧率。 */
export const AUTOMATION_IDLE_FPS = 2
/** 人在壳层查看后台标签镜像时的帧率。 */
export const AUTOMATION_WATCH_FPS = 24
/** 后台标签默认视口（DPR 1.0，降低跨进程位图拷贝带宽）。 */
export const OSR_VIEWPORT = { width: 1280, height: 800, deviceScaleFactor: 1 } as const
/** 每个会话「最近关闭的标签」栈上限。 */
export const RECENTLY_CLOSED_MAX_PER_SESSION = 20

// ── 会话 / 壳层（M1a）──────────────────────────────────────────────────────

/** 身份名长度上限（session-model §2.1：1..64 字符）。 */
export const SESSION_NAME_MAX_CHARS = 64
/** 可选整串 UA 覆盖长度上限（防脏数据写库）。 */
export const SESSION_USER_AGENT_MAX_CHARS = 512
/** 身份色板：10 个高辨识度预设 token（UI 名与内部名一致，见 browser-shell §3.1）。 */
export const IDENTITY_COLOR_TOKENS = [
  'crimson',
  'tangerine',
  'amber',
  'lime',
  'jade',
  'teal',
  'azure',
  'indigo',
  'violet',
  'magenta',
] as const

/** 全部默认常量的具名集合；需要整体注入时使用。 */
export const DEFAULT_LIMITS = {
  LEASE_TTL_MS,
  LEASE_HEARTBEAT_MS,
  BOOT_REVEAL_DEADLINE_MS,
  BOOT_REVEAL_DEADLINE_DEV_MS,
  ACTIVATION_GRACE_MS,
  DEFAULT_UI_SCALE,
  DIAG_LOG_MAX_FILE_BYTES,
  DIAG_LOG_RETENTION_DAYS,
  DIAG_LOG_TOTAL_MAX_BYTES,
  DIAG_LOG_FLUSH_INTERVAL_MS,
  DIAG_LOG_FLUSH_BYTES,
  RECLAIM_NETSETTLE_MS,
  LEND_GRACE_MS,
  SESSION_LOCK_WAIT_MS,
  PRESENCE_WAIT_MS,
  MAX_VISIBLE_TABS_PER_SESSION,
  MAX_LIVE_IDLE_HUMAN_VIEWS,
  IDLE_TAB_DISCARD_MS,
  MAX_BACKGROUND_TABS_GLOBAL,
  MAX_CONCURRENT_RUNS_GLOBAL,
  MAX_CONCURRENT_RUNS_PER_SESSION,
  MAX_CONCURRENT_RUNS_PER_CLIENT,
  CONFIRMATION_TTL_MS,
  GATE_SUSPEND_TIMEOUT_MS,
  MCP_SHORT_WINDOW_MS,
  AUDIT_MEDIA_RETENTION_DAYS,
  AUDIT_MEDIA_MAX_BYTES,
  GRANT_TEMPLATE_TTL_DAYS,
  WRITE_MAX_RELATIVE_DELTA,
  WRITE_MAX_PER_ACCOUNT_PER_HOUR,
  SCRIPT_RUN_MAX_PER_IDENTITY_PER_HOUR,
  READ_TAB_HINT_MS,
  NOTICE_MAX_PER_WINDOW,
  CLIPBOARD_SOURCE_TTL_MS,
  MAX_PENDING_CONFIRMATIONS_PER_CLIENT,
  CONFIRMATION_CREATE_RATE_PER_CLIENT,
  CONFIRMATION_CREATE_RATE_WINDOW_MS,
  GATE_AUDIT_RING_SIZE,
  PAGE_SNAPSHOT_MAX_NODES,
  PAGE_SNAPSHOT_MAX_CHARS,
  PAGE_READ_MAX_CHARS,
  MAX_PROBE_FRAMES,
  MAX_PROBE_FRAME_DEPTH,
  SUBFRAME_PROBE_TIMEOUT_MS,
  PLAN_CATCHUP_MAX_DAYS,
  NETWORK_IDLE_QUIET_MS,
  NETWORK_IDLE_STALE_REQUEST_MS,
  AUTOMATION_IDLE_FPS,
  AUTOMATION_WATCH_FPS,
  OSR_VIEWPORT,
  RECENTLY_CLOSED_MAX_PER_SESSION,
  SESSION_NAME_MAX_CHARS,
  SESSION_USER_AGENT_MAX_CHARS,
  FAVICON_MAX_DATA_URL_CHARS,
  FAVICON_MAX_FETCH_BYTES,
  FAVICON_FETCH_TIMEOUT_MS,
  FAVICON_TARGET_PX,
  FAVICON_MAX_DIMENSION,
  FAVICON_MAX_ORIGINS_PER_SESSION,
} as const

/** 数值常量的宽化类型（`as const` 的字面量类型不便于测试覆盖）。 */
type Widen<T> = T extends number ? number : T

export type Limits = {
  -readonly [K in keyof typeof DEFAULT_LIMITS]: Widen<(typeof DEFAULT_LIMITS)[K]>
}

/** 以默认值为基线做局部覆盖（测试或设置页改默认值时使用）。 */
export function limitsWithOverrides(overrides: Partial<Limits>): Limits {
  return { ...DEFAULT_LIMITS, ...overrides }
}

/**
 * 从环境变量读取覆盖：`GINKO_LIMIT_<CONSTANT_NAME>`（仅数字常量，测试用）。
 * 解析失败或非正数时忽略该覆盖，保持默认值。
 */
export function limitsFromEnv(env: Record<string, string | undefined> = process.env): Limits {
  const merged: Record<string, unknown> = { ...DEFAULT_LIMITS }
  for (const key of Object.keys(DEFAULT_LIMITS) as (keyof Limits)[]) {
    const raw = env[`GINKO_LIMIT_${key}`]
    if (raw === undefined || raw === '') continue
    const parsed = Number(raw)
    if (Number.isFinite(parsed) && parsed > 0) merged[key] = parsed
  }
  return merged as Limits
}

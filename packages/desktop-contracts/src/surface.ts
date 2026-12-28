/**
 * 窗口与浮层的声明式契约（Window & Surface，唯一真源）。
 *
 * 权威出处：`docs/design/01-browser/window-and-surface.md` §3–§7。
 *
 * 纪律：
 * - 本文件是纯类型 + 常量（零 node / electron / vue），main 与壳层共用；
 * - 浮层用「平面 × 层带 × 模态 × 几何 × 内容键」描述，main **不得**按内容键分支；
 * - 需要人给结果的一律走 `decisionId` 引用独立决定内核，不再内嵌决定对象。
 */
import type { DecisionAction, DecisionView } from './decision'
import type { OverlayAnchorRect, Size, ViewportRect } from './geometry'
import type { PackageInstallPreview } from './packages'

export type { DecisionAction, DecisionView }

/** 设置页分栏闭集（viewMode、命令面板与 Layer 4 `settings` 模态弹窗共用）。 */
export const SETTINGS_SECTIONS = [
  'identities',
  'appearance',
  'system',
  'pairing',
  'packages',
  'bookmarks',
  'passwords',
  'history',
  'downloads',
  'migration',
  'records',
  'diagnostics',
  'about',
] as const

export type SettingsSectionView = (typeof SETTINGS_SECTIONS)[number]

/** 设置页分栏白名单校验。 */
export function isSettingsSectionView(value: unknown): value is SettingsSectionView {
  return typeof value === 'string' && (SETTINGS_SECTIONS as readonly string[]).includes(value)
}

/** 原生平面（由底向上）：chrome → page → shield → float → modal → notice；os 无视图。 */
export type SurfacePlane = 'chrome' | 'float' | 'modal' | 'notice' | 'os'

/** 浮层所属原生槽位（合并后统一落在 `overlay`）。 */
export type SurfaceSlot = 'overlay'

/** 语义层带：条幅 / 轻浮层 / 模态 / 关键告警。 */
export type SurfaceBand = 'inline' | 'float' | 'modal' | 'critical'

/** 模态语义：`window` 阻断下层全部输入；`pointer` 只吞指针（点外关闭）不夺键盘。 */
export type SurfaceModality = 'none' | 'pointer' | 'window'

/** 几何策略：main 只按它求解原生视图矩形，不解释内容。 */
export type SurfaceGeometry =
  | { kind: 'full' }
  | { kind: 'anchored'; anchor: OverlayAnchorRect }
  | {
      kind: 'floating'
      size?: Size
      origin?: { x: number; y: number }
      dock?: 'top-right'
      /** 仅无 catcher（`outside: 'none'`）的紧凑浮层允许紧贴输入壳下方并局部覆盖书签栏。 */
      allowChromeOverlap?: boolean
    }

/** 身份编辑浮层参数。 */
export type IdentityEditorProps = {
  mode: 'create' | 'edit'
  sessionId?: string
}

/** 身份暴露面自检浮层参数。 */
export type IdentityExposureProps = {
  sessionId: string
}

/** 工具栏按钮右键菜单参数。 */
export type ToolbarItemMenuProps = {
  itemKey: string
}

/** 书签栏 / 书签气泡就地编辑或新建锚定浮层参数（Layer 4 `popover:bookmark-editor`）。 */
export type BookmarkEditorProps =
  | {
      mode: 'edit'
      bookmarkId: string
    }
  | {
      mode: 'create-url' | 'create-folder'
      scope: 'global' | 'session'
      root: 'toolbar' | 'other'
      parentId: string
      initialTitle?: string
      initialUrl?: string
      position?: number
    }

/** 密码保存/更新轻气泡参数（绝不携带明文密码；密码暂存在 main 内存）。 */
export type PasswordSavePromptProps = {
  promptId: string
  origin: string
  username: string
  mode: 'save' | 'update'
  defaultScope: 'global' | 'session'
  existingScope?: 'global' | 'session'
}

/** 自动填充下拉候选项摘要（绝不携带明文密码）。 */
export type PasswordAutofillCandidateView = {
  credentialId: string
  username: string
  scope: 'global' | 'session'
  sessionName?: string
}

/** 密码自动填充浮层参数（锚定在聚焦输入框下方）。 */
export type PasswordAutofillPromptProps = {
  requestId: string
  origin: string
  items: PasswordAutofillCandidateView[]
}

/** 地址栏自动补全候选项（Layer 4 `omnibox` 浮层与 `shell/omnibox.ts` 共用）。 */
export type OmniboxSuggestionItem =
  | {
      id: string
      kind: 'action-url'
      title: string
      subtitle: string
      url: string
      rawInput: string
    }
  | {
      id: string
      kind: 'action-search'
      title: string
      subtitle: string
      query: string
      rawInput: string
    }
  | {
      id: string
      kind: 'tab'
      tabId: string
      sessionId: string
      title: string
      subtitle: string
      url: string
      faviconUrl?: string
    }
  | {
      id: string
      kind: 'bookmark'
      bookmarkId: string
      sessionId: string
      title: string
      subtitle: string
      url: string
      faviconUrl?: string
    }
  | {
      id: string
      kind: 'history'
      historyId: number
      sessionId: string
      title: string
      subtitle: string
      url: string
    }

/** 地址栏自动补全下拉浮层参数（会话严格隔离，不夺键焦）。 */
export type OmniboxDropdownProps = {
  sessionId: string | null
  activeIndex: number
  items: OmniboxSuggestionItem[]
}

/** 插件安装 / 升级权限 Diff 确认浮层参数（Layer 4 `package-install`）。 */
export type PackageInstallProps = {
  packageId: string
  version?: string
  preview?: PackageInstallPreview
}

/** 固定宽高设置中心模态弹窗参数（Layer 4 `settings`）。 */
export type SettingsDialogProps = {
  section: SettingsSectionView
}

/**
 * 内容键 → 强类型 props 映射表（唯一真源）。
 * `undefined` 表示该浮层不接受外部 props。
 */
export type SurfaceContentPropsMap = {
  decision: undefined
  'http-auth': HttpAuthPromptProps
  'password-save': PasswordSavePromptProps
  'password-autofill': PasswordAutofillPromptProps
  omnibox: OmniboxDropdownProps
  inbox: undefined
  find: undefined
  settings: SettingsDialogProps
  'identity-switcher': undefined
  'identity-editor': IdentityEditorProps
  'identity-exposure': IdentityExposureProps
  'package-install': PackageInstallProps
  'popover:agent-tabs': undefined
  'popover:bookmarks': undefined
  'popover:bookmark-star': undefined
  'popover:history': undefined
  'popover:downloads': undefined
  'popover:permissions': undefined
  'popover:toolbar-item-menu': ToolbarItemMenuProps
  'popover:bookmark-editor': BookmarkEditorProps
}

/** 按内容键判别的强类型浮层内容联合；main 只按 key 校验与透传 props。 */
export type SurfaceContentFor<K extends SurfaceContentKey = SurfaceContentKey> = K extends SurfaceContentKey
  ? SurfaceContentPropsMap[K] extends undefined
    ? { key: K; props?: undefined }
    : { key: K; props: SurfaceContentPropsMap[K] }
  : never

export type SurfaceContent = SurfaceContentFor<SurfaceContentKey>

export type SurfaceDismissal = {
  /** Esc 可关闭。 */
  esc: boolean
  /** 点外关闭：`close` 时计划器放置 catcher（仅覆盖 contentRect）。 */
  outside: 'none' | 'close'
  /** 显示关闭按钮。 */
  closeButton: boolean
}

/** 壳层请求打开一个浮层（id / 窗口 / 打开时间由 main 补齐）。 */
export type SurfaceRequest = {
  band: SurfaceBand
  geometry?: SurfaceGeometry
  content: SurfaceContent
  dismissal?: Partial<SurfaceDismissal>
  trust?: 'trusted' | 'untrusted'
  restore?: 'reload' | 'drop'
  parentId?: string
  /** 有决定时只投影 id；不得在请求里内嵌决定对象。 */
  decisionId?: string
}

export type HttpAuthPromptProps = {
  challengeId: string
  url: string
  origin: string
  host: string
  port: number
  scheme: string
  realm: string
  isProxy: boolean
  /** 同标签同站点连续重试次数（>= 1 表示上次提交未通过）。 */
  attempt: number
  /** 明文 HTTP 站点认证（提示账号密码将以非加密方式发送）。 */
  insecure: boolean
}

/**
 * 内容契约单一真源：一个键 = 一套默认 recipe = 一个组件名。
 * props 判别联合由调用方按 key 填写；main / 壳层 / 类型检查同源。
 */
export const SURFACE_CONTENT_MAP = {
  decision: { recipe: 'modal-decision', component: 'DecisionDialog' },
  'http-auth': { recipe: 'modal', component: 'HttpAuthDialog' },
  'password-save': { recipe: 'floating-panel', component: 'PasswordSaveDialog' },
  'password-autofill': { recipe: 'floating-panel', component: 'PasswordAutofillDialog' },
  omnibox: { recipe: 'floating-panel', component: 'OmniboxDropdownDialog' },
  inbox: { recipe: 'floating-panel', component: 'InboxDialog' },
  find: { recipe: 'floating-panel', component: 'FindFloating' },
  settings: { recipe: 'modal', component: 'SettingsDialog' },
  'identity-switcher': { recipe: 'modal', component: 'IdentitySwitcher' },
  'identity-editor': { recipe: 'modal', component: 'IdentityEditor' },
  'identity-exposure': { recipe: 'modal', component: 'IdentityExposureDialog' },
  'package-install': { recipe: 'modal', component: 'PackageInstallDialog' },
  'popover:agent-tabs': { recipe: 'anchored', component: 'AgentTabsDialog' },
  'popover:bookmarks': { recipe: 'anchored', component: 'BookmarksDialog' },
  'popover:bookmark-star': { recipe: 'anchored', component: 'BookmarkStarDialog' },
  'popover:history': { recipe: 'anchored', component: 'HistoryDialog' },
  'popover:downloads': { recipe: 'anchored', component: 'DownloadsDialog' },
  'popover:permissions': { recipe: 'anchored', component: 'PermissionsDialog' },
  'popover:toolbar-item-menu': { recipe: 'anchored', component: 'ToolbarItemMenuDialog' },
  'popover:bookmark-editor': { recipe: 'anchored', component: 'BookmarkEditorDialog' },
} as const

export type SurfaceContentMap = typeof SURFACE_CONTENT_MAP
export type SurfaceContentKey = keyof SurfaceContentMap

export function isSurfaceContentKey(value: string): value is SurfaceContentKey {
  return Object.hasOwn(SURFACE_CONTENT_MAP, value)
}

/** 快照中的浮层（main 权威）。 */
export type SurfaceSpec<K extends SurfaceContentKey = SurfaceContentKey> = {
  surfaceId: string
  windowId: string
  slot: SurfaceSlot
  plane: SurfacePlane
  band: SurfaceBand
  modality: SurfaceModality
  parentId?: string
  geometry: SurfaceGeometry
  intrinsicSize?: Size
  /** main 求解后的窗口坐标矩形（渲染器按 overlay 原点换算）。 */
  rect?: ViewportRect
  content: SurfaceContentFor<K>
  dismissal: SurfaceDismissal
  trust: 'trusted' | 'untrusted'
  restore: 'reload' | 'drop'
  decisionId?: string
  openedAt: number
}

// ── 一次性提示（Flash Notice 语义）─────────────────────────────────────────

export type NoticeSeverity = 'info' | 'success' | 'warning' | 'error'

export type NoticeSpec = {
  noticeId: string
  severity: NoticeSeverity
  message: string
  detail?: string
  at: number
  ttlMs: number
  dedupeKey?: string
  repeatCount?: number
  untrusted?: boolean
  /** 用户点击「更多」原地展开完整文案时为 true（main 同步暂停 TTL 并增高槽位）。 */
  expanded?: boolean
}

/**
 * @deprecated 提示队列进投影后 `notice.show / hide` 仅作可选动画信号；
 * `notice.reset` 已删除。保留该联合供过渡期忽略未知事件。
 */
export type NoticeEvent =
  | { v: 1; type: 'notice.show'; notice: NoticeSpec }
  | { v: 1; type: 'notice.hide'; noticeId: string }

/** 决定单条过期时间（毫秒）。 */
export const SURFACE_DECISION_TTL_MS = 120_000

/** 通知默认存活时间（毫秒）。 */
export const NOTICE_DEFAULT_TTL_MS = 6_000

/** 每窗口同时存活的提示条数上限（超出挤掉最旧）。 */
export const NOTICE_MAX_PER_WINDOW = 3

/** 壳层「已被〈客户端名〉读取」轻提示时长（毫秒）。 */
export const READ_TAB_HINT_MS = 3_000

/** 非模态收件箱默认尺寸。 */
export const SURFACE_DEFAULT_FLOAT_SIZE: Size = { width: 432, height: 472 }

/** 非模态悬浮查找胶囊默认尺寸（`decisions/0056`）。 */
export const SURFACE_DEFAULT_FIND_SIZE: Size = { width: 310, height: 40 }

/** 右上停靠非模态浮层距内容区顶/右的安全间距及纵向堆叠间距（像素）。 */
export const SURFACE_DOCK_TOP_OFFSET_PX = 10
export const SURFACE_DOCK_RIGHT_OFFSET_PX = 12
export const SURFACE_DOCK_STACK_GAP_PX = 8

/** 锚定气泡默认尺寸。 */
export const SURFACE_DEFAULT_POPOVER_SIZE: Size = { width: 360, height: 420 }

/** 浮层求解安全内边距（像素）。 */
export const SURFACE_SAFE_INSET_PX = 8

// ── 通知平面几何常量（main 求解与渲染端 DOM 共用，禁止两套）─────────────────

/** 单条通知折叠态高度（像素）：main 求解通知区高度、渲染端给条目的固定高度（容纳两行文案）。 */
export const NOTICE_ITEM_HEIGHT_PX = 68

/** 单条通知展开态高度（像素）：点击「更多」后原地增高，超长文案在卡片内滚动。 */
export const NOTICE_ITEM_EXPANDED_HEIGHT_PX = 160

/** 相邻通知之间的间距（像素）。 */
export const NOTICE_ITEM_GAP_PX = 8

/** 通知区四周安全内边距（像素，单侧）。 */
export const NOTICE_REGION_INSET_PX = 8

/** 通知区宽度（像素）。 */
export const NOTICE_REGION_WIDTH_PX = 300

/** 通知区高度上限（像素）。 */
export const NOTICE_REGION_MAX_HEIGHT_PX = 340

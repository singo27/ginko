/**
 * 页面探针（isolated world preload）与 main 之间的私有 IPC 契约。
 *
 * 安全边界（`docs/design/02-control/security.md` S5 / `decisions/0014`）：
 * - 探针只运行在标签的**隔离世界**，页面 `window` 上零暴露（禁用 `exposeInMainWorld`）；
 * - 只有 main 能发起请求；探针只回传结构化数据，不执行页面传入的任意代码；
 * - `ProbeSnapshotNode.value` 对敏感元素一律 `[REDACTED]`（control-plane §8）。
 */

/**
 * `page_snapshot` 返回节点数 / 序列化字符数上限。
 *
 * 为什么放在 contracts 而不是 `@ginko/browser-core/limits`：这两个值同时被**沙箱化的页面探针**
 * （`apps/desktop/src/probe/page-probe.ts`）与 main 侧使用，而探针只能依赖 electron 与
 * `@ginko/desktop-contracts`（不得依赖领域层）。权威数值出处仍是
 * `docs/design/02-control/control-plane.md` §9；`browser-core` 的 `DEFAULT_LIMITS` 从这里再导出。
 */
export const PAGE_SNAPSHOT_MAX_NODES = 2_000
/** `page_snapshot` 返回序列化字符数上限（见上方说明与 `control-plane.md` §9）。 */
export const PAGE_SNAPSHOT_MAX_CHARS = 262_144
/**
 * `page_read` 返回正文字符数上限（128 KiB）。
 *
 * 与 `PAGE_SNAPSHOT_MAX_*` 同例：探针与 main 共用；权威数值见
 * `docs/design/02-control/control-plane.md` §9。
 */
export const PAGE_READ_MAX_CHARS = 131_072
/** 单次多帧聚合最多采集帧数（含主帧；决策 `0059` / `control-plane.md` §9）。 */
export const MAX_PROBE_FRAMES = 16
/** 多帧探针最大 iframe 嵌套深度（决策 `0059` / `control-plane.md` §9）。 */
export const MAX_PROBE_FRAME_DEPTH = 4
/** 单子帧最佳努力超时毫秒数（避免慢第三方子帧拖垮整页；决策 `0059` / `control-plane.md` §9）。 */
export const SUBFRAME_PROBE_TIMEOUT_MS = 1_500
/** 单标签 / 单帧增量快照环形缓存最大保留快照数（跨文档导航或标签销毁即清空）。 */
export const SNAPSHOT_RING_CACHE_SIZE = 4

export const PROBE_REQUEST_CHANNEL = 'ginko:probe:request'
export const PROBE_RESPONSE_CHANNEL = 'ginko:probe:response'
export const PASSWORD_EVENT_CHANNEL = 'ginko:password:event'
export const PASSWORD_COMMAND_CHANNEL = 'ginko:password:command'

/** 隔离世界页面密码事件（preload → main；仅未借出人类标签生效）。 */
export type PasswordPageEvent =
  | {
      kind: 'page-ready'
      origin: string
      topLevel: boolean
      hasPasswordField: boolean
      hasEmptyCredentials: boolean
    }
  | {
      kind: 'field-focus'
      origin: string
      topLevel: boolean
      fieldKind: 'username' | 'password'
      anchorRect: { x: number; y: number; width: number; height: number }
    }
  | {
      kind: 'field-blur'
    }
  | {
      kind: 'credentials-typed'
      origin: string
      username: string
      password: string
    }
  | {
      kind: 'form-submitted'
      origin: string
      username: string
      password: string
    }
  | {
      kind: 'form-disappeared'
      origin: string
    }

/** main 下发给隔离世界页面的密码填充/开关指令。 */
export type PasswordPageCommand =
  | {
      kind: 'fill'
      origin: string
      username: string
      password: string
      preferEmptyOnly?: boolean
      mode?: 'auto' | 'manual'
    }
  | {
      kind: 'set-enabled'
      enabled: boolean
    }

export type ProbeSnapshotOptions = {
  maxNodes?: number
  maxChars?: number
  mode?: 'interactive' | 'full'
  /** 可选子树根引用（主帧 `<docGen>:e<N>` 或子帧 `f<id>:<docGen>:e<N>`；无效或过期时返回 `NOT_FOUND` / `STALE_REF`）。 */
  rootRef?: string
  /** 可选子树最大遍历深度（正整数，>= 1）；触顶未展开的直接子元素数记入 `truncatedChildren`。 */
  maxDepth?: number
  /** 可选增量快照基准 ID；同文档代次命中环存时返回紧凑 `diff`（省略未变化节点体），未命中时回退全量并附 `diffFallbackReason`。 */
  sinceSnapshotId?: string
  /** 增量快照守卫（见 `docs/design/02-control/mcp-protocol.md` §3.3）：仅当 `sinceDocGen` 与 `sinceEpoch` 匹配当前帧缓存时返回 `unchanged` / 按需返回 `diff`。 */
  sinceDocGen?: string
  sinceEpoch?: number
  /** 是否在脏 DOM 变更时额外计算并附带 `diff` 字段（默认 `false`，避免全量重扫时经 IPC 重复传输变更节点）。 */
  includeDiff?: boolean
}

export type ProbeRequest =
  | {
      requestId: string
      kind: 'snapshot'
      options?: ProbeSnapshotOptions
    }
  | { requestId: string; kind: 'ping' }
  /**
   * 解析快照元素引用：返回视口矩形与可动作性信息。
   * - `focusMode`：`'none'` 仅定位，`'focus'` 聚焦到末尾（`type`），`'select-all'` 聚焦并全选（`fill`）；
   * - `focus`：兼容旧调用方的可选布尔字段（新调用方统一使用 `focusMode`）；
   * - `allowHeal`：仅无写副作用动作传 `true`，允许同文档唯一 `(role, name, nth)` 自愈。
   */
  | {
      requestId: string
      kind: 'resolve'
      ref: string
      focus?: boolean
      focusMode?: 'none' | 'focus' | 'select-all'
      allowHeal?: boolean
    }
  /** 隔离世界只读正文与标题大纲提取（`page_read`；敏感元素原地脱敏，不挂 CDP）。 */
  | { requestId: string; kind: 'read'; options?: { mode?: 'text' | 'outline'; maxChars?: number } }
  /** 上报敏感元素视口矩形（截图 / 审计媒体遮罩用）。 */
  | { requestId: string; kind: 'sensitive-rects' }
  /** 受控标签策略：阻断拖放 / 外部文件落入页面（tab-model §8）。 */
  | { requestId: string; kind: 'set-controlled'; controlled: boolean }
  /** 只读统计可见文本匹配数（`page_findInPage`；绝不触碰原生查找高亮会话）。 */
  | { requestId: string; kind: 'find-text'; query: string }
  /** 隔离世界只读等待条件检测（`page_wait`：支持出现/消失/开放 Shadow DOM/`refGone`，零 Main World `executeJavaScript`）。 */
  | {
      requestId: string
      kind: 'wait-check'
      text?: string
      textGone?: string
      selector?: string
      selectorGone?: string
      refGone?: string
      /** 可选单次观察窗口（毫秒）：首检未命中时在当前帧挂 `MutationObserver` 事件驱动唤醒，零轮询。 */
      observeMs?: number
    }
  /** `fill` 回读校验（隔离世界比对，敏感值不出探针）。 */
  | { requestId: string; kind: 'verify-value'; ref: string; expected: string }
  /** `select` 下拉选择（按 option.value 或文本匹配并派发 input/change）。 */
  | { requestId: string; kind: 'select-option'; ref: string; value: string }
  /** 子帧元信息：跨源安全求自身在 `window.parent` 中的 `childIndex` 与当前 `docGen`（决策 `0059`）。 */
  | { requestId: string; kind: 'frame-meta' }
  /** 父帧定位子 `<iframe>` 内容盒、缩放与可选父级遮挡检测（决策 `0059`）。 */
  | {
      requestId: string
      kind: 'frame-locate'
      childIndex: number | null
      frameName?: string
      frameUrl?: string
      scrollIntoView?: boolean
      /** 子帧局部 CSS 坐标点；传入时换算到父视口并检测是否被父级弹窗遮挡。 */
      testPoint?: { x: number; y: number }
    }
  /** 多帧延迟聚焦：仅在整条祖先链确认 `!zeroSize && !occluded` 后对目标子帧执行聚焦/选区。 */
  | { requestId: string; kind: 'focus-ref'; ref: string; focusMode: 'focus' | 'select-all' }
  /** 隔离世界闲置丢弃安全检查：是否存在脏用户输入或当前聚焦可编辑控件（零 Main World 污染）。 */
  | { requestId: string; kind: 'discard-check' }

export type ProbeSensitivity = 'password' | 'otp' | 'payment' | 'id' | 'address' | 'secret' | 'none'

export type ProbeSnapshotNode = {
  /** 元素引用（含文档代次前缀由 main 组合，探针只给 `e12`）。 */
  ref: string
  tag: string
  role: string
  name: string
  /** 非敏感值；敏感元素固定为 `[REDACTED]`。 */
  value?: string
  sensitivity: ProbeSensitivity
  href?: string
  disabled?: boolean
  checked?: boolean
  /** 同名 `(role, name)` 冲突时的 0-based 序号（仅冲突时填充，供消歧与同文档自愈）。 */
  nth?: number
  /** 所属子帧标识（主帧省略，子帧为 `f<frameTreeNodeId>`；决策 `0059`）。 */
  frameId?: string
  /** 当 `maxDepth` 限制遍历深度时，该节点下被截断未展开的直接子元素数量（仅 > 0 时填充）。 */
  truncatedChildren?: number
}

/** 多帧聚合结果中的单帧摘要（主帧 + 活子帧 / 跳过子帧；决策 `0059`）。 */
export type ProbeFrameInfo = {
  frameId: string
  parentFrameId?: string
  origin: string
  url: string
  title: string
  skippedReason?: 'timeout' | 'detached' | 'hidden' | 'limit'
}

export type ProbeSnapshotDiffFallbackReason = 'base_not_found' | 'navigated'

export type ProbeSnapshotDiff = {
  baseSnapshotId: string
  added: ProbeSnapshotNode[]
  removed: string[]
  changed: ProbeSnapshotNode[]
  unchangedCount: number
}

export type ProbeSnapshot = {
  /** 单调快照标识（格式 `<docGen>:s<seq>`），供后续 `sinceSnapshotId` 增量对比引用。 */
  snapshotId?: string
  docGen: string
  url: string
  origin: string
  title: string
  nodes: ProbeSnapshotNode[]
  /** 存在子帧时返回帧摘要，单帧页面省略。 */
  frames?: ProbeFrameInfo[]
  truncated: boolean
  omitted: { nodes: number; chars: number }
  /** 当 `maxDepth` 限制遍历深度时，全树触顶未展开的直接子元素总数（仅 > 0 时填充）。 */
  truncatedChildren?: number
  /** 单调快照代次（见 `docs/design/02-control/mcp-protocol.md` §3.3）：DOM 变更产生新快照时递增，供增量缓存校验。 */
  snapshotEpoch?: number
  /** 为 `true` 时表示相对 `sinceDocGen + sinceEpoch` 未变化，`nodes` 省略以节省 IPC 序列化开销。 */
  unchanged?: boolean
  /** 当携带匹配 `sinceSnapshotId`（或内部 `sinceDocGen + sinceEpoch`）时附带的紧凑增量差异。 */
  diff?: ProbeSnapshotDiff
  /** 当携带 `sinceSnapshotId` 但未命中环存（已淘汰或已跨文档导航）时的全量降级原因。 */
  diffFallbackReason?: ProbeSnapshotDiffFallbackReason
}

export type ProbeSensitiveRects = {
  rects: Array<{ x: number; y: number; width: number; height: number }>
}

export type ProbeResolveResult = {
  found: boolean
  rect?: { x: number; y: number; width: number; height: number }
  tag?: string
  editable?: boolean
  zeroSize?: boolean
  occluded?: boolean
  /** 遮挡元素的脱敏摘要（`name` 截断且敏感节点固定 `[REDACTED]`）。 */
  occludedBy?: { tag: string; role: string; name: string }
  /** 是否通过关联 `<label>` 兜底命中（如被样式化替身遮挡的 checkbox / radio）。 */
  viaLabel?: boolean
  /** 是否通过同文档唯一 `(role, name, nth)` 自愈重查命中。 */
  healed?: boolean
  /**
   * 跨源 OOPIF 路由元信息（仅内部 main ↔ ProbeBridge ↔ CdpSession 使用，决策 `0059`）：
   * Electron OSR 下顶层 `Input.dispatchMouseEvent` 不穿透 OOPIF，需经 CDP flattened 子目标 session 以 `localRect` 投递。
   */
  frameTarget?: {
    url: string
    origin: string
    localRect: { x: number; y: number; width: number; height: number }
    frameRect: { x: number; y: number; width: number; height: number }
  }
}

/** `page_read` 的隔离世界正文 / 标题大纲提取结果（敏感元素已原地脱敏为 `[REDACTED]`）。 */
export type ProbeReadResult = {
  docGen: string
  url: string
  origin: string
  title: string
  mode: 'text' | 'outline'
  content: string
  headings?: Array<{ level: number; text: string }>
  /** 存在子帧时返回帧摘要，单帧页面省略。 */
  frames?: ProbeFrameInfo[]
  truncated: boolean
  omittedChars: number
}

/** 子帧 `frame-meta` 返回结果。 */
export type ProbeFrameMetaResult = {
  docGen: string
  childIndex: number | null
  origin: string
  url: string
  title: string
}

/** 父帧 `frame-locate` 返回结果：子 `<iframe>` 内容盒、缩放与父级遮挡状态。 */
export type ProbeFrameLocateResult = {
  found: boolean
  contentRect?: { x: number; y: number; width: number; height: number }
  scaleX?: number
  scaleY?: number
  zeroSize?: boolean
  occluded?: boolean
  occludedBy?: { tag: string; role: string; name: string }
}

/** 子帧 `focus-ref` 延迟聚焦返回结果。 */
export type ProbeFocusResult = { focused: boolean }

/** `page_findInPage` 的隔离世界只读统计结果（不驱动 Chromium 原生查找条）。 */
export type ProbeFindTextResult = { matches: number }

/** `page_wait` / `verify-value` / `select-option` 的隔离世界布尔结果（含多帧聚合分项标志）。 */
export type ProbeWaitCheckResult = {
  matched: boolean
  found?: boolean
  textFound?: boolean
  textGoneOk?: boolean
  selectorFound?: boolean
  selectorGoneOk?: boolean
  refGoneOk?: boolean
}

/** 闲置标签丢弃安全检查结果（任一活帧存在脏用户输入或聚焦可编辑控件时禁止丢弃）。 */
export type ProbeDiscardCheckResult = {
  dirtyUserInput: boolean
  activeEditable: boolean
}

export type ProbeResult =
  | ProbeSnapshot
  | ProbeReadResult
  | ProbeResolveResult
  | ProbeSensitiveRects
  | ProbeFindTextResult
  | ProbeWaitCheckResult
  | ProbeFrameMetaResult
  | ProbeFrameLocateResult
  | ProbeFocusResult
  | ProbeDiscardCheckResult
  | { docGen: string }

export type ProbeErrorCode = 'INVALID_INPUT' | 'NOT_FOUND' | 'STALE_REF' | 'STAGE_UNAVAILABLE'

export type ProbeResponse =
  | {
      requestId: string
      ok: true
      result: ProbeResult
    }
  | { requestId: string; ok: false; error: string; errorCode?: ProbeErrorCode }

const SNAPSHOT_ID_RE = /^([^:\s]+):s([1-9]\d*)$/

/**
 * 从标准 `snapshotId`（`<docGen>:s<seq>`）提取所属文档代次 `docGen`；格式不符返回 `null`。
 */
export function parseSnapshotIdDocGen(snapshotId: string): string | null {
  const match = SNAPSHOT_ID_RE.exec(snapshotId.trim())
  return match?.[1] ?? null
}

/** 比较两个脱敏快照节点在全部可见结构/状态属性上是否恒等。 */
export function sameSnapshotNode(a: ProbeSnapshotNode, b: ProbeSnapshotNode): boolean {
  return (
    a.ref === b.ref &&
    a.tag === b.tag &&
    a.role === b.role &&
    a.name === b.name &&
    a.value === b.value &&
    a.sensitivity === b.sensitivity &&
    a.href === b.href &&
    a.disabled === b.disabled &&
    a.checked === b.checked &&
    a.nth === b.nth &&
    a.frameId === b.frameId &&
    a.truncatedChildren === b.truncatedChildren
  )
}

/**
 * 计算当前完整脱敏节点集相对基准快照 `prevByRef` 的紧凑增量差异。
 * 基准与新快照均已完成 `S1/I20` 敏感输入 `[REDACTED]` 脱敏，绝不透出敏感明文。
 */
export function computeIncrementalSnapshotDiff(
  baseSnapshotId: string,
  prevByRef: ReadonlyMap<string, ProbeSnapshotNode>,
  nextNodes: readonly ProbeSnapshotNode[],
): ProbeSnapshotDiff {
  const added: ProbeSnapshotNode[] = []
  const changed: ProbeSnapshotNode[] = []
  let unchangedCount = 0
  const seen = new Set<string>()
  for (const node of nextNodes) {
    seen.add(node.ref)
    const prev = prevByRef.get(node.ref)
    if (prev === undefined) {
      added.push(node)
    } else if (!sameSnapshotNode(prev, node)) {
      changed.push(node)
    } else {
      unchangedCount += 1
    }
  }
  const removed: string[] = []
  for (const ref of prevByRef.keys()) {
    if (!seen.has(ref)) removed.push(ref)
  }
  return {
    baseSnapshotId,
    added,
    removed,
    changed,
    unchangedCount,
  }
}

const FRAME_REF_RE = /^f([1-9]\d*):(.+)$/

/**
 * 解析带可选子帧路由前缀的引用：
 * - 子帧引用 `f<frameTreeNodeId>:<innerRef>` → `{ frameTreeNodeId, innerRef }`；
 * - 主帧引用 `<docGen>:e<N>` 或兼容旧 `e<N>` → `{ frameTreeNodeId: null, innerRef: ref }`。
 */
export function parseFrameRef(ref: string): { frameTreeNodeId: number | null; innerRef: string } {
  const match = FRAME_REF_RE.exec(ref)
  if (match === null) return { frameTreeNodeId: null, innerRef: ref }
  const id = Number(match[1])
  const inner = match[2]
  if (!Number.isSafeInteger(id) || id <= 0 || inner === undefined || inner === '') {
    return { frameTreeNodeId: null, innerRef: ref }
  }
  return { frameTreeNodeId: id, innerRef: inner }
}

/** 构造子帧引用：`f<frameTreeNodeId>:<innerRef>`。 */
export function formatFrameRef(frameTreeNodeId: number, innerRef: string): string {
  return `f${frameTreeNodeId}:${innerRef}`
}

/**
 * 精确大小写不敏感、非重叠匹配数（与原生 `findInPage` 的计数口径对齐，但不触碰其会话）。
 * 探针隔离世界与单测共用，避免两套计数实现漂移。
 */
export function countCaseInsensitiveMatches(haystack: string, query: string): number {
  const needle = query.trim().toLowerCase()
  if (needle === '') return 0
  const text = haystack.toLowerCase()
  let count = 0
  let from = 0
  while (from <= text.length - needle.length) {
    const at = text.indexOf(needle, from)
    if (at < 0) break
    count += 1
    from = at + needle.length
  }
  return count
}

function jsonEscapedStringBodyLength(value: string): number {
  let len = 0
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code >= 0x20 && code !== 0x22 && code !== 0x5c && (code < 0xd800 || code > 0xdfff)) {
      len += 1
      continue
    }
    if (
      code === 0x22 ||
      code === 0x5c ||
      code === 0x08 ||
      code === 0x09 ||
      code === 0x0a ||
      code === 0x0c ||
      code === 0x0d
    ) {
      len += 2
      continue
    }
    if (code < 0x20) {
      len += 6
      continue
    }
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length) {
      const next = value.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        len += 2
        i += 1
        continue
      }
    }
    len += 6
  }
  return len
}

/**
 * 零堆分配精确计算 `JSON.stringify(node).length`（与 V8 `JSON.stringify` 输出长度恒等），
 * 消除 `collectSnapshot` 与多帧聚合热循环内的逐节点序列化开销。
 */
export function estimateSnapshotNodeChars(node: ProbeSnapshotNode): number {
  // 基础骨架 `{"ref":"","tag":"","role":"","name":"","sensitivity":""}` 固定 56 字符
  let chars =
    56 +
    jsonEscapedStringBodyLength(node.ref) +
    jsonEscapedStringBodyLength(node.tag) +
    jsonEscapedStringBodyLength(node.role) +
    jsonEscapedStringBodyLength(node.name) +
    jsonEscapedStringBodyLength(node.sensitivity)
  if (node.value !== undefined) chars += 11 + jsonEscapedStringBodyLength(node.value)
  if (node.href !== undefined) chars += 10 + jsonEscapedStringBodyLength(node.href)
  if (node.disabled !== undefined) chars += 12 + (node.disabled ? 4 : 5)
  if (node.checked !== undefined) chars += 11 + (node.checked ? 4 : 5)
  if (node.nth !== undefined) chars += 7 + String(node.nth).length
  if (node.frameId !== undefined) chars += 13 + jsonEscapedStringBodyLength(node.frameId)
  if (node.truncatedChildren !== undefined) chars += 21 + String(node.truncatedChildren).length
  return chars
}

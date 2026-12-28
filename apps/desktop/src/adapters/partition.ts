/**
 * Electron 会话分区挂载适配器（M1a）。
 *
 * 权威出处：
 * - `docs/design/01-browser/session-model.md` §3.1（分区初始化与同步挂载）、§3.2（两段式墓碑删除）；
 * - `docs/decisions/0028`（`session.fromPath` / `storage_path` 实值 / 墓碑校验）；
 * - `docs/design/02-control/security.md` S3（导航协议白名单）、S4（设备权限默认全拒）。
 *
 * 分层纪律：
 * - 本文件位于 `src/adapters/`，但**严禁 import 'electron'**：Electron 能力全部经下方窄接口注入，
 *   这样单测用 fake 即可覆盖挂载顺序与失败语义，也不会把 Electron 运行时拖进纯 Node 测试；
 * - 会话分区只能经 `session.fromPath()` 创建：物理路径只在 `mount()` 里拼接一次
 *   `<sessionData>/Partitions/session/<id>`，绝不按 `persist:` 字符串推导（0028）；
 * - 挂载后 `getStoragePath()` 实值是唯一真值：与库内记录不一致时只告警、不抛错（0028）。
 */
import { join } from 'node:path'
import {
  checkSessionStoragePath,
  GinkoError,
  isAbsoluteStoragePath,
  isAllowedNavigationUrl,
  isValidId,
  PERMISSION_KINDS,
  resolveSessionUserAgent,
  tryNormalizeOrigin,
} from '@ginko/browser-core'
import type { PermissionKind, ProxyConfig, Session } from '@ginko/browser-core'

/** 人工权限裁决的超时（毫秒）：超时一律拒绝，避免回调悬空。 */
export const PERMISSION_PROMPT_TIMEOUT_MS = 60_000

/** 设备权限请求的最小形状（origin 为 http(s) URL / origin）。 */
export interface PermissionRequestLike {
  origin: string
  permission: string
}

/**
 * `ses.setProxy()` 的入参形状（直接对齐 Electron `Session.setProxy` 原生字段，
 * 避免主进程裸透传 `session.fromPath()` 时 `rules` 被 Electron 忽略而静默退回直连）。
 */
export type ProxyConfigLike =
  | { mode: 'direct' }
  | { mode: 'system' }
  | { mode: 'fixed_servers'; proxyRules: string; proxyBypassRules?: string }

/**
 * Electron `Session` 的最小能力面（注入实现）。
 *
 * 只声明 M1a 分区挂载真正需要的方法，避免适配器依赖完整 Electron 类型；
 * `webRequest` 在 Electron 45 的 `Session` 上可能不可用，因此按可选接口处理（缺失时告警）。
 */
export type BeforeRequestDetails = {
  id?: number
  method?: string
  url: string
  resourceType: string
  referrer?: string
  webContentsId?: number
  webContents?: { getURL?: () => string }
  uploadData?: ReadonlyArray<{ bytes?: Uint8Array; file?: string; blobUUID?: string }>
}

export type BeforeRequestInterceptor = (sessionId: string, details: BeforeRequestDetails) => { cancel: boolean }

export interface ElectronSessionLike {
  getStoragePath(): string
  clearData(): Promise<void>
  clearAuthCache(): Promise<void>
  setProxy(config: ProxyConfigLike): Promise<void>
  setUserAgent(userAgent: string): void
  getUserAgent(): string
  setPermissionRequestHandler(
    handler: (contents: unknown, permission: string, callback: (granted: boolean) => void, details: unknown) => void,
  ): void
  setPermissionCheckHandler(
    handler: (contents: unknown, permission: string, requestingOrigin: string, details: unknown) => boolean,
  ): void
  webRequest?: {
    onBeforeRequest(
      filter: { urls: string[] },
      listener: (details: BeforeRequestDetails, callback: (result: { cancel: boolean }) => void) => void,
    ): void
  }
  /**
   * Electron `Session` 的 EventEmitter 能力（跨层接线用：下载等会话级事件订阅）。
   * 适配器自身不使用；声明为可选，便于 main 把真实 `Session` 直接转换注入。
   */
  on?: (event: string, listener: (...args: never[]) => void) => void
  /** `session.downloadURL(url)`：按原 URL 重新发起下载（下载重试用；自测替身可不实现）。 */
  downloadURL?: (url: string) => void
}

/** `session.fromPath()` 的最小工厂面（注入实现，生产传 `session` 模块对象）。 */
export interface SessionFactoryLike {
  fromPath(path: string): ElectronSessionLike
}

/** 分区挂载期审计事件（`navigation_blocked` 等；由 main 侧审计层持久化）。 */
export type SessionPartitionAuditEvent = {
  type: string
  sessionId?: string
  [key: string]: unknown
}

/** `SessionPartitionHost` 构造入参。 */
export type SessionPartitionHostOptions = {
  /** `<sessionData>` 根目录（`app.getPath('sessionData')`，默认等于 userData）。 */
  sessionDataDir: string
  factory: SessionFactoryLike
  /**
   * 设备权限判定的唯一注入点：返回 true 才放行。
   * 生产接线需综合「`policy.devicePermissions[origin]` 白名单 + 标签归属 / 借出合法」，
   * 适配器本身默认全拒、不自行放宽（S4）。
   */
  isPermissionAllowed: (args: {
    sessionId: string
    origin: string
    permission: PermissionKind
    webContentsId?: number
  }) => boolean
  /**
   * 权限请求的人工裁决（异步）：仅当策略拒绝且权限属于可提示集合时调用。
   * 返回 true 放行；抛错 / 超时 / 无窗口一律按拒绝处理（S4 默认全拒）。
   */
  requestPermission?: (args: {
    sessionId: string
    origin: string
    permission: PermissionKind
    webContentsId?: number
  }) => Promise<boolean>
  /** 隐藏默认 User-Agent 中的客户端（Ginko）标识；省略时默认 false。 */
  shouldHideClientUserAgent?: () => boolean
  /** 审计出口（导航拦截等）；默认 no-op。 */
  onAudit?: (event: SessionPartitionAuditEvent) => void
  /** 告警出口（实值不一致、webRequest 缺失、挂载失败原因等）；默认 no-op。 */
  onWarning?: (message: string, details?: Record<string, unknown>) => void
}

type MountedPartition = {
  electronSession: ElectronSessionLike
  /** `getStoragePath()` 实值（回填 `sessions.storage_path` 与墓碑的权威依据，0028）。 */
  storagePath: string
  /** `fromPath` 当下、改写前的内置 UA（含 `Electron/`）；清空覆盖时用来剥离，禁止事后 `getUserAgent()`。 */
  nativeUserAgent: string
}

/** 导航类资源类型（security.md S3 的白名单只约束顶层与子框架导航）。 */
const NAVIGATION_RESOURCE_TYPES: ReadonlySet<string> = new Set(['mainFrame', 'subFrame'])

/**
 * 仅放行 Electron 独立 DevTools 窗口加载内置 `devtools://devtools/bundled/` 前端：
 * 独立 DevTools 继承被检页面的分区 Session，若被 `onBeforeRequest` 拦掉将导致独立窗永远白屏；
 * 任何来自网页（非空 referrer 或网页 URL）或非 bundled 路径的 `devtools://` 仍一律拦截（S3）。
 */
function isBundledDevToolsFrontend(details: {
  url: string
  referrer?: string
  webContents?: { getURL?: () => string }
}): boolean {
  if (!details.url.startsWith('devtools://devtools/bundled/')) return false
  if (typeof details.referrer === 'string' && details.referrer !== '') return false
  const currentUrl = contentsUrl(details.webContents)
  if (currentUrl !== null && currentUrl !== '' && !currentUrl.startsWith('devtools://')) return false
  return true
}

/** 权限请求 details 里可能携带来源的字段（按优先级尝试）。 */
const DETAIL_ORIGIN_KEYS = [
  'securityOrigin',
  'requestingOrigin',
  'requestingUrl',
  'embeddingOrigin',
  'externalURL',
] as const

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function redactProxyUserinfo(text: string): string {
  return text.replace(/(\/\/)[^/@\s]+@/g, '$1')
}

/** 从 `webContents` 形状的对象上尽力取当前 URL（只用于权限来源兜底）。 */
function contentsUrl(contents: unknown): string | null {
  if (!isRecord(contents)) return null
  const getUrl = contents.getURL
  if (typeof getUrl !== 'function') return null
  try {
    const value = (getUrl as () => unknown).call(contents)
    return typeof value === 'string' ? value : null
  } catch {
    return null
  }
}

/**
 * 解析权限请求来源：显式参数优先，其次 details 字段，最后 webContents 当前 URL。
 * 全部候选都交给上层 `tryNormalizeOrigin` 收敛；无法解析时返回 null（调用方按拒绝处理）。
 */
function resolvePermissionOrigin(
  contents: unknown,
  details: unknown,
  explicit: readonly (string | null | undefined)[],
): string | null {
  const candidates: (string | null | undefined)[] = [...explicit]
  if (isRecord(details)) {
    for (const key of DETAIL_ORIGIN_KEYS) {
      const value = details[key]
      if (typeof value === 'string') candidates.push(value)
    }
  }
  candidates.push(contentsUrl(contents))
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim() !== '') return candidate
  }
  return null
}

/**
 * Electron 的设备权限名 → 领域权限种类。
 *
 * Chromium 对 `getUserMedia` 传的是 `permission='media'`，真实类型在 `details.mediaTypes`
 * （`audio` / `video`）；不拆分的话 `camera` / `microphone` 永远不会命中白名单，功能静默不可用。
 * 未知权限返回空数组（调用方按默认拒绝处理）。
 */
export function permissionKindsFor(permission: string, details: unknown): PermissionKind[] {
  if (permission === 'media') {
    const mediaTypes = isRecord(details) && Array.isArray(details.mediaTypes) ? details.mediaTypes : []
    const kinds: PermissionKind[] = []
    for (const type of mediaTypes) {
      if (type === 'audio' && !kinds.includes('microphone')) kinds.push('microphone')
      if (type === 'video' && !kinds.includes('camera')) kinds.push('camera')
    }
    // 缺 mediaTypes 的旧调用方：按「摄像头 + 麦克风」一并询问，避免静默全拒。
    return kinds.length > 0 ? kinds : ['camera', 'microphone']
  }
  return PERMISSION_KINDS.includes(permission as PermissionKind) ? [permission as PermissionKind] : []
}

/**
 * 把领域代理配置映射成 `setProxy()` 入参（保持字段精确、不夹带多余键）。
 * `fixed_servers` 仅在提供 `bypassList` 时携带该字段。
 */
export function toProxyConfigLike(proxy: ProxyConfig): ProxyConfigLike {
  switch (proxy.mode) {
    case 'direct':
      return { mode: 'direct' }
    case 'system':
      return { mode: 'system' }
    case 'fixed_servers':
      return proxy.bypassList === undefined
        ? { mode: 'fixed_servers', proxyRules: proxy.rules }
        : { mode: 'fixed_servers', proxyRules: proxy.rules, proxyBypassRules: proxy.bypassList }
    default:
      throw new GinkoError('STAGE_UNAVAILABLE', `未解析的代理模式不得直接 setProxy：${proxy.mode}`)
  }
}

/**
 * 会话分区挂载宿主：`sessionId -> Session 对象 + getStoragePath() 实值` 的唯一持有者。
 *
 * 使用约束（session-model §3.1 / §3.2）：
 * - `mount()` 必须在任何标签导航前 `await` 完成，任一步失败即抛 `STAGE_UNAVAILABLE`；
 * - 启动期墓碑物理清理（`tombstone-purge.ts`）必须在**本类第一次调用 `fromPath` 之前**执行。
 */
export class SessionPartitionHost {
  private readonly sessionDataDir: string
  private readonly factory: SessionFactoryLike
  private readonly isPermissionAllowed: SessionPartitionHostOptions['isPermissionAllowed']
  private readonly requestPermission?: SessionPartitionHostOptions['requestPermission']
  private readonly shouldHideClientUserAgent: () => boolean
  private readonly onAudit: (event: SessionPartitionAuditEvent) => void
  private readonly onWarning: (message: string, details?: Record<string, unknown>) => void
  private readonly mounted = new Map<string, MountedPartition>()
  private readonly beforeRequestInterceptors: BeforeRequestInterceptor[] = []

  constructor(options: SessionPartitionHostOptions) {
    if (typeof options.sessionDataDir !== 'string' || !isAbsoluteStoragePath(options.sessionDataDir)) {
      throw new GinkoError('INVALID_INPUT', 'sessionDataDir 必须是绝对路径（app.getPath("sessionData")）')
    }
    this.sessionDataDir = options.sessionDataDir
    this.factory = options.factory
    this.isPermissionAllowed = options.isPermissionAllowed
    if (options.requestPermission !== undefined) this.requestPermission = options.requestPermission
    this.shouldHideClientUserAgent = options.shouldHideClientUserAgent ?? (() => false)
    this.onAudit = options.onAudit ?? (() => {})
    this.onWarning = options.onWarning ?? (() => {})
  }

  /**
   * 创建（或复用已挂载的）会话分区，并同步立即完成网络 / UA / 权限 / 导航白名单挂载。
   *
   * 顺序严格按 session-model §3.1：`fromPath` -> 回填 `getStoragePath()` 实值 ->
   * `setProxy` -> `setUserAgent` -> 权限 handler -> 导航协议白名单。
   * 任一步失败抛 `GinkoError('STAGE_UNAVAILABLE')`（`details.reason` 标明步骤），绝不吞错。
   */
  async mount(session: Session): Promise<{ electronSession: ElectronSessionLike; storagePath: string }> {
    const existing = this.mounted.get(session.id)
    if (existing !== undefined) {
      return { electronSession: existing.electronSession, storagePath: existing.storagePath }
    }

    // 防御路径穿越：分区路径是 fs.rmSync(force: true) 的删除目标，session.id 必须合法。
    if (!isValidId('ses', session.id)) {
      throw new GinkoError('INVALID_INPUT', `非法 sessionId，拒绝拼接分区路径：${session.id}`)
    }

    // 物理路径拼接只此一处（0028：禁止按 persist: 字符串推导磁盘目录）。
    const partitionPath = join(this.sessionDataDir, 'Partitions', 'session', session.id)
    let electronSession: ElectronSessionLike
    try {
      electronSession = this.factory.fromPath(partitionPath)
    } catch (error) {
      throw this.fail('partition_from_path_failed', `会话 ${session.id} 分区创建失败`, error)
    }

    // 回填 getStoragePath() 实值：必须是非空字符串；与库内记录不一致时以实值为准（0028）。
    let liveStoragePath: unknown
    try {
      liveStoragePath = electronSession.getStoragePath()
    } catch (error) {
      throw this.fail('partition_storage_path_unavailable', `会话 ${session.id} 读取分区实路径失败`, error)
    }
    if (typeof liveStoragePath !== 'string' || liveStoragePath.trim() === '') {
      throw this.fail(
        'partition_storage_path_unavailable',
        `会话 ${session.id} 的 getStoragePath() 返回空值，无法挂载分区`,
      )
    }
    const storagePath = liveStoragePath
    this.checkLiveStoragePath(session, storagePath)

    // 1) 代理：运行期修改代理还需 main 侧 closeAllConnections()（session-model §3.1 注）。
    const proxyConfig = toProxyConfigLike(session.proxy)
    try {
      await electronSession.setProxy(proxyConfig)
    } catch (error) {
      throw this.fail('partition_set_proxy_failed', `会话 ${session.id} 代理挂载失败`, error)
    }

    // 2) UA：始终写入显式覆盖或剥离 Electron/ 的内置 UA；禁止空串（0014 A）。
    let nativeUserAgent: string
    try {
      nativeUserAgent = electronSession.getUserAgent()
    } catch (error) {
      throw this.fail('partition_set_user_agent_failed', `会话 ${session.id} 读取内置 User-Agent 失败`, error)
    }
    const appliedUa = resolveSessionUserAgent(session.userAgent, nativeUserAgent, {
      hideClientToken: this.shouldHideClientUserAgent(),
    })
    if (appliedUa === '') {
      throw this.fail(
        'partition_set_user_agent_failed',
        `会话 ${session.id} 内置 User-Agent 为空，无法剥离 Electron/ 后挂载`,
      )
    }
    try {
      electronSession.setUserAgent(appliedUa)
    } catch (error) {
      throw this.fail('partition_set_user_agent_failed', `会话 ${session.id} User-Agent 挂载失败`, error)
    }

    // 3) 设备权限 handler：request 与 check 共用同一白名单判定，默认全拒（S4）。
    try {
      this.attachPermissionHandlers(session.id, electronSession)
    } catch (error) {
      throw this.fail('partition_permission_handler_failed', `会话 ${session.id} 权限 handler 挂载失败`, error)
    }

    // 4) 导航协议白名单：仅放行 http:/https:（S3）；webRequest 缺失时告警但不阻断挂载。
    try {
      this.attachNavigationGuard(session.id, electronSession)
    } catch (error) {
      throw this.fail('partition_navigation_guard_failed', `会话 ${session.id} 导航白名单挂载失败`, error)
    }

    this.mounted.set(session.id, { electronSession, storagePath, nativeUserAgent })
    return { electronSession, storagePath }
  }

  /**
   * 墓碑在线删除第一段：清空在线分区数据与 HTTP 认证缓存。
   *
   * 失败**原样抛出**——`SessionRegistry.deleteSession` 据此中止删除并保留会话（§3.2）。
   * 本进程从未 `fromPath` 的会话直接返回：它没有在线数据，物理目录交给启动期墓碑清理。
   */
  async destroyPartitionData(session: { id: string }): Promise<void> {
    const mounted = this.mounted.get(session.id)
    if (mounted === undefined) return
    await mounted.electronSession.clearData()
    await mounted.electronSession.clearAuthCache()
  }

  /** 已挂载会话的 `getStoragePath()` 实值；未挂载返回 null（供 SessionRegistry 复核 0028）。 */
  getLiveStoragePath(sessionId: string): string | null {
    const mounted = this.mounted.get(sessionId)
    return mounted === undefined ? null : mounted.storagePath
  }

  /** 挂载时捕获的内置 UA；未挂载返回 null（供清空覆盖时剥离，禁止用运行期 `getUserAgent()`）。 */
  getNativeUserAgent(sessionId: string): string | null {
    return this.mounted.get(sessionId)?.nativeUserAgent ?? null
  }

  /** 创建会话中途回滚时摘除挂载登记（BR-SH2）。 */
  unmount(sessionId: string): void {
    this.mounted.delete(sessionId)
  }

  /** 已挂载会话 id（插入顺序；启动顺序断言用：墓碑清理必须发生在它非空之前）。 */
  mountedSessionIds(): string[] {
    return [...this.mounted.keys()]
  }

  // ── 内部：storage_path 实值诊断 ─────────────────────────────────────────

  /**
   * 实值只告警、不抛错（0028：以 `getStoragePath()` 实值为准）。
   * 非法实值不阻断挂载（Electron 正常情况不会产出），但启动清理会按同一校验跳过删除。
   */
  private checkLiveStoragePath(session: Session, storagePath: string): void {
    if (!isAbsoluteStoragePath(storagePath)) {
      this.warn('会话分区 storagePath 实值不是绝对路径，启动清理将跳过该墓碑', {
        sessionId: session.id,
        storagePath,
      })
    }
    const pathCheck = checkSessionStoragePath(storagePath, session.id, this.sessionDataDir)
    if (!pathCheck.valid) {
      this.warn('会话分区 storagePath 实值未通过 0028 校验，启动清理将跳过该墓碑', {
        sessionId: session.id,
        storagePath,
        reason: pathCheck.reason,
      })
    }
    if (storagePath !== session.storagePath) {
      this.warn('会话 storagePath 与分区实值不一致，以 getStoragePath() 实值为准', {
        sessionId: session.id,
        recorded: session.storagePath,
        live: storagePath,
      })
    }
  }

  // ── 内部：权限 handler ───────────────────────────────────────────────────

  /** 同时注册 request / check 两个 handler，共用同一判定与默认拒绝语义（S4）。 */
  private attachPermissionHandlers(sessionId: string, electronSession: ElectronSessionLike): void {
    const requestHandler = (
      contents: unknown,
      permission: string,
      callback: (granted: boolean) => void,
      details: unknown,
    ): void => {
      let settled = false
      const settle = (granted: boolean): void => {
        if (settled) return
        settled = true
        callback(granted)
      }
      let origin: string | null = null
      let pending: PermissionKind[] = []
      const webContentsId = webContentsIdOf(contents)
      try {
        origin = resolvePermissionOrigin(contents, details, [])
        const kinds = permissionKindsFor(permission, details)
        pending = kinds.filter((kind) => !this.decidePermission(sessionId, origin, kind, webContentsId))
        if (kinds.length > 0 && pending.length === 0) {
          settle(true)
          return
        }
      } catch (error) {
        // 判定链路异常也必须给出明确拒绝（Chromium 的权限回调不能悬空）。
        this.warn('权限请求处理异常，按默认全拒处理', {
          sessionId,
          permission,
          cause: errorMessageOf(error),
        })
      }
      if (settled) return
      if (pending.length === 0 || this.requestPermission === undefined || origin === null) {
        settle(false)
        return
      }
      const normalized = tryNormalizeOrigin(origin)
      if (normalized === null) {
        settle(false)
        return
      }
      // 逐个设备权限询问（`media` 可能同时要摄像头与麦克风）：任一拒绝即整体拒绝。
      // 超时兜底按询问次数放宽——人工裁决不得让 Chromium 的权限回调永久悬空。
      const timer = setTimeout(() => settle(false), PERMISSION_PROMPT_TIMEOUT_MS * pending.length)
      timer.unref?.()
      const request = this.requestPermission
      void (async () => {
        for (const kind of pending) {
          // BR-PT1：超时已落定后立即中止循环，防止为后续权限弹出僵尸确认框。
          if (settled) return false
          const allowed = await request({
            sessionId,
            origin: normalized,
            permission: kind,
            ...(webContentsId !== undefined ? { webContentsId } : {}),
          })
          if (settled || allowed !== true) return false
        }
        return !settled
      })()
        .then((allowed) => {
          clearTimeout(timer)
          settle(allowed)
        })
        .catch((error: unknown) => {
          clearTimeout(timer)
          this.warn('权限人工裁决异常，按拒绝处理', { sessionId, permission, cause: errorMessageOf(error) })
          settle(false)
        })
    }
    electronSession.setPermissionRequestHandler(requestHandler)

    const checkHandler = (
      contents: unknown,
      permission: string,
      requestingOrigin: string,
      details: unknown,
    ): boolean => {
      try {
        const origin = resolvePermissionOrigin(contents, details, [requestingOrigin])
        const kinds = permissionKindsFor(permission, details)
        if (kinds.length === 0) return false
        const webContentsId = webContentsIdOf(contents)
        // Chromium 的 media check 常常不带 mediaTypes；此时只能证明「至少一种请求类型被允许」，
        // 用 every 会要求摄像头 + 麦克风同时放行，导致只授权麦克风的 getUserMedia 永久挂起。
        const explicitMediaTypes = permission !== 'media' || (isRecord(details) && Array.isArray(details.mediaTypes))
        return explicitMediaTypes
          ? kinds.every((kind) => this.decidePermission(sessionId, origin, kind, webContentsId))
          : kinds.some((kind) => this.decidePermission(sessionId, origin, kind, webContentsId))
      } catch (error) {
        this.warn('权限检查处理异常，按默认全拒处理', {
          sessionId,
          permission,
          cause: errorMessageOf(error),
        })
        return false
      }
    }
    electronSession.setPermissionCheckHandler(checkHandler)
  }

  /** 默认全拒：未知权限、非法 / 缺失 origin、判定异常一律 false。 */
  private decidePermission(
    sessionId: string,
    originCandidate: string | null,
    permission: string,
    webContentsId?: number,
  ): boolean {
    if (!PERMISSION_KINDS.includes(permission as PermissionKind)) return false
    if (originCandidate === null) return false
    const request: PermissionRequestLike = { origin: originCandidate, permission }
    const origin = tryNormalizeOrigin(request.origin)
    if (origin === null) return false
    try {
      return this.isPermissionAllowed({
        sessionId,
        origin,
        permission: request.permission as PermissionKind,
        ...(webContentsId !== undefined ? { webContentsId } : {}),
      })
    } catch (error) {
      this.warn('设备权限白名单判定异常，按默认全拒处理', {
        sessionId,
        origin,
        permission,
        cause: errorMessageOf(error),
      })
      return false
    }
  }

  /**
   * 挂载可链式组合的 `onBeforeRequest` 拦截器（写端点闸门等）：
   * 按注册顺序在 S3 导航协议白名单放行后同步调用；任一拦截器返回 `{ cancel: true }` 或抛错即 fail-closed 拦截，
   * 绝不相互覆盖。
   */
  useBeforeRequestInterceptor(interceptor: BeforeRequestInterceptor): () => void {
    this.beforeRequestInterceptors.push(interceptor)
    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      const idx = this.beforeRequestInterceptors.indexOf(interceptor)
      if (idx >= 0) this.beforeRequestInterceptors.splice(idx, 1)
    }
  }

  // ── 内部：导航白名单 ─────────────────────────────────────────────────────

  /**
   * 挂载 `onBeforeRequest` 导航协议白名单：顶层 / 子框架导航仅放行 http(s)（S3），
   * 随后按链顺序同步执行全部已注册的拦截器（任一拦截或异常即 fail-closed 拦截）。
   */
  private attachNavigationGuard(sessionId: string, electronSession: ElectronSessionLike): void {
    const webRequest = electronSession.webRequest
    if (webRequest === undefined) {
      this.warn('当前 Electron Session 上无 webRequest，导航协议白名单未挂载（需 main 侧 webContents 兜底）', {
        sessionId,
      })
      return
    }
    webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, (details, callback) => {
      if (NAVIGATION_RESOURCE_TYPES.has(details.resourceType)) {
        if (!isAllowedNavigationUrl(details.url) && !isBundledDevToolsFrontend(details)) {
          this.emitAudit({
            type: 'navigation_blocked',
            sessionId,
            url: details.url.slice(0, 2_000),
            resourceType: details.resourceType,
          })
          callback({ cancel: true })
          return
        }
      }
      if (this.beforeRequestInterceptors.length > 0) {
        const snapshot = [...this.beforeRequestInterceptors]
        for (const interceptor of snapshot) {
          try {
            const decision = interceptor(sessionId, details)
            if (decision.cancel) {
              callback({ cancel: true })
              return
            }
          } catch (error) {
            this.warn('onBeforeRequest 写端点闸门拦截器异常，已按 fail-closed 拦截', {
              sessionId,
              cause: errorMessageOf(error),
            })
            callback({ cancel: true })
            return
          }
        }
      }
      callback({ cancel: false })
    })
  }

  // ── 内部：告警 / 审计 / 失败收敛 ────────────────────────────────────────

  /** 告警通道 best-effort：告警失败不得改变挂载控制流。 */
  private warn(message: string, details?: Record<string, unknown>): void {
    try {
      this.onWarning(message, details)
    } catch {
      // 告警出口自身异常时静默，避免掩盖真正的挂载失败原因。
    }
  }

  /** 审计通道 best-effort：审计失败不得改变拦截结论（callback 必须必达）。 */
  private emitAudit(event: SessionPartitionAuditEvent): void {
    try {
      this.onAudit(event)
    } catch (error) {
      this.warn('分区审计事件写入失败', { type: event.type, cause: errorMessageOf(error) })
    }
  }

  /** 构造统一的 `STAGE_UNAVAILABLE` 失败（先告警，再由调用方 throw；不吞错）。 */
  private fail(reason: string, message: string, error?: unknown): GinkoError {
    const cause = error === undefined ? undefined : redactProxyUserinfo(errorMessageOf(error))
    const details: Record<string, unknown> = { reason }
    if (cause !== undefined) details.cause = cause
    this.warn(message, details)
    return new GinkoError('STAGE_UNAVAILABLE', cause === undefined ? message : `${message}：${cause}`, details)
  }
}

/** 从 Electron webContents 上取出 id（决定浮层按窗口寻址用）。 */
function webContentsIdOf(contents: unknown): number | undefined {
  if (contents === null || typeof contents !== 'object') return undefined
  const id = (contents as { id?: unknown }).id
  return typeof id === 'number' ? id : undefined
}

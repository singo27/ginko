/**
 * Grant 服务：授权的落库形态、四套默认模板（M1 可用两套）与卡片渐进授权落地。
 *
 * 权威出处：`docs/design/02-control/control-plane.md` §3（Grant 契约 / 模板 / M1 渐进边界）、
 * `docs/decisions/0024`、`0027`、`0028`。
 *
 * M1 边界：生成的 Grant 只含 `clientId + scope + capabilities`；
 * `constraints` 恒为 `{}`、`presence` 恒为 `'none'`（M2 才求值）；写类长期 Grant 不创建。
 */
import { GinkoError, GRANT_TEMPLATE_TTL_DAYS, newId } from '@ginko/browser-core'
import { normalizeCapabilityId } from '@ginko/desktop-contracts'
import type { BrowserStore, Clock, GrantRecord } from '@ginko/browser-core'
import {
  PLUGIN_READ_CAPABILITY,
  isPublicHostingDomain,
  isStaticCapabilityId,
  isWriteTierCapability,
  normalizeOriginPattern,
  validateGrantShape,
  type Grant,
  type GrantConstraints,
  type GrantScope,
  type PolicyTier,
} from './policy'

/** 0025 权限管理预设：纯净底座内置浏览只读与普通操作预设（不含 page_evaluate/写闸门/系统写）。 */
export const ADMIN_GRANT_PRESET_CAPABILITIES: Readonly<Record<'readonly' | 'operate', readonly string[]>> =
  Object.freeze({
    readonly: [
      'session_list',
      'session_status',
      'tab_list',
      'tab_requestLend',
      'page_snapshot',
      'page_read',
      'page_console',
      'page_network',
      'page_screenshot',
      'page_findInPage',
      'page_wait',
      'bookmark_list',
      'bookmark_tree',
      'history_search',
      'download_list',
    ],
    operate: [
      'session_list',
      'session_status',
      'tab_list',
      'tab_requestLend',
      'page_snapshot',
      'page_read',
      'page_console',
      'page_network',
      'page_screenshot',
      'page_findInPage',
      'page_wait',
      'bookmark_list',
      'bookmark_tree',
      'history_search',
      'download_list',
      'tab_open',
      'tab_close',
      'tab_activate',
      'page_navigate',
      'page_back',
      'page_forward',
      'page_reload',
      'page_act',
    ],
  })

/** 单站点范围（`scopeKind: 'site'`）专用预设：剔除整会话无过滤个人元数据（书签/历史/下载），仅保留页面与标签能力。 */
export const ADMIN_SITE_GRANT_PRESET_CAPABILITIES: Readonly<Record<'readonly' | 'operate', readonly string[]>> =
  Object.freeze({
    readonly: [
      'session_list',
      'session_status',
      'tab_list',
      'tab_requestLend',
      'page_snapshot',
      'page_read',
      'page_console',
      'page_network',
      'page_screenshot',
      'page_findInPage',
      'page_wait',
    ],
    operate: [
      'session_list',
      'session_status',
      'tab_list',
      'tab_requestLend',
      'page_snapshot',
      'page_read',
      'page_console',
      'page_network',
      'page_screenshot',
      'page_findInPage',
      'page_wait',
      'tab_open',
      'tab_close',
      'tab_activate',
      'page_navigate',
      'page_back',
      'page_forward',
      'page_reload',
      'page_act',
    ],
  })

export type CreateAdminPresetGrantInput = {
  clientId: string
  scopeKind: 'site' | 'session' | 'all_sessions'
  depth: 'readonly' | 'operate'
  sessionId?: string
  origin?: string
  allowSubdomains?: boolean
  excludeSessions?: readonly string[]
  entities?: readonly string[]
  constraints?: GrantConstraints
  ttl: 'today' | '30d' | 'forever'
}

export type GrantTemplateId = 'readonly' | 'autobrowse'

export type CreateCompanionCollectGrantInput = {
  clientId: string
  /** 显式目标身份 sessionId（至少 1 个，严禁 '*' 或 allSessions）。 */
  sessions: readonly string[]
  /** 显式允许的平台 origin 列表（来自已验签官方包 manifest.origins，严禁 'all'）。 */
  origins: readonly string[]
  /** 显式目标业务实体引用（如 workspace.project:prj_1，至少 1 个）。 */
  entities: readonly string[]
  /** 过期时间（默认 30 天；null 表示直至伴生停止/人工吊销）。 */
  expiresAt?: number | null
}

export type CreateCompanionPeerGrantInput = {
  clientId: string
  /** 双向交集（`caller.peerAccess.tools ∩ target.peerExports.tools`）后的显式动态工具名（至少 1 个，禁静态能力/通配符/platform.write/system/human-only）。 */
  tools: readonly string[]
  /** 命中绑定域的显式目标身份 sessionId 列表（严禁 '*' 或 allSessions；无实体绑定时可为空数组）。 */
  sessions: readonly string[]
  /** 命中绑定域的显式业务实体引用列表（可选，缺省空数组）。 */
  entities?: readonly string[]
  /** 可选允许的站点 origin 白名单（缺省空数组，严禁 'all'）。 */
  origins?: readonly string[]
  /** 过期时间（默认 `null`，由宿主在任一方停包或绑定变更时即时吊销）。 */
  expiresAt?: number | null
}

/**
 * 伴生 RPA 进程基础心跳与实体绑定同步能力集（空作用域即可调用，零会话/站点越权面）。
 */
export const COMPANION_HEARTBEAT_CAPABILITIES: readonly string[] = Object.freeze([
  'rpa_companion_reportState',
  'rpa_companion_syncBindings',
])

/**
 * 伴生 RPA 采集器最小权限能力集（`0065` / `0026` Phase 1）：
 * 仅含目标身份/实体的后台标签导航、声明式只读三原语及状态上报与绑定同步；
 * **严禁**包含 `page_evaluate`、`platform.write`、`settings_update`、`history_clear` 与任何 `human-only` 能力。
 */
export const COMPANION_COLLECT_CAPABILITIES: readonly string[] = Object.freeze([
  'session_list',
  'session_status',
  'tab_list',
  'tab_open',
  'tab_close',
  'page_navigate',
  'page_wait',
  'platform_identityProbe',
  'platform_signedFetch',
  'platform_downloadFile',
  'rpa_companion_reportState',
  'rpa_companion_syncBindings',
])

/** M1 可用的两套默认模板能力集（写类 / 采集 / 数据模板分别属 M2 / M3）。 */
export const GRANT_TEMPLATES: Readonly<Record<GrantTemplateId, { label: string; capabilities: readonly string[] }>> =
  Object.freeze({
    readonly: {
      label: '只读分析',
      capabilities: [
        'session_list',
        'session_status',
        'tab_list',
        'tab_requestLend',
        'page_snapshot',
        'page_read',
        'page_console',
        'page_network',
        'page_screenshot',
        'page_findInPage',
        'page_wait',
        'bookmark_list',
        'bookmark_tree',
        'history_search',
        'download_list',
      ],
    },
    autobrowse: {
      label: '全自动浏览',
      capabilities: [
        'session_list',
        'session_status',
        'tab_list',
        'tab_requestLend',
        'page_snapshot',
        'page_read',
        'page_console',
        'page_network',
        'page_screenshot',
        'page_findInPage',
        'page_wait',
        'bookmark_list',
        'bookmark_tree',
        'history_search',
        'download_list',
        'tab_open',
        'tab_close',
        'tab_activate',
        'page_navigate',
        'page_back',
        'page_forward',
        'page_reload',
        'page_act',
      ],
    },
  })

export type CreateGrantFromTemplateInput = {
  clientId: string
  template: GrantTemplateId
  /** 必须由人显式勾选的会话范围（严禁自动填全量）。 */
  sessions: string[]
  /** origin 模式数组；空数组 = 不授予任何站点。`'all'` 只能由人显式选择。 */
  origins: string[] | 'all'
  /** 人逐个勾选的实体目标（`scope.entities`）；缺省 = 不授予任何实体。 */
  entities?: readonly string[]
  /** 是否显式授予全局共享只读域（`scope.global`）；缺省 false。 */
  global?: boolean
  /** 过期时间覆盖（默认模板 30 天）。 */
  expiresAt?: number | null
}

export type CreateGrantFromCardInput = {
  clientId: string
  capability: string
  tier: PolicyTier
  sessionId?: string | null
  /** 卡片目标 origin；`'all'` 用于窗口级动作（tab_open 等无站点目标）；缺省为空数组。 */
  origin?: string | null | 'all'
  /**
   * 卡片冻结的实体目标（`targetKind: 'entity'` 的 `data.*` 能力）：落 `scope.entities`。
   * 缺省/空串 = 不授予任何实体（`scope.entities: []`），实体级调用仍会被策略拒绝。
   */
  entityRef?: string | null
  /** `'day'`：当日 23:59:59 到期；`'forever'`：默认模板有效期。 */
  mode: 'day' | 'forever'
}

export type GrantServiceOptions = {
  store: BrowserStore
  clock: Clock
  idGenerator?: (now: number) => string
  /** 可选能力档位反查（用于拦截动态 `data.write`/`platform.write` 能力的长期 Grant 创建）。 */
  lookupCapabilityTier?: (capabilityId: string) => PolicyTier | undefined
}

const DAY_MS = 24 * 60 * 60 * 1000

/** 实体目标去重去空：空数组 = 不授予任何实体（绝不悄悄放大作用域）。 */
function normalizeEntities(entities: readonly string[] | undefined): string[] {
  return [...new Set(entities ?? [])].filter((entityRef) => entityRef !== '')
}

type CachedDeserializedGrant = {
  readonly scopeJson: string
  readonly capabilitiesJson: string
  readonly constraintsJson: string
  readonly presence: GrantRecord['presence']
  readonly expiresAt: number | null
  readonly source: GrantRecord['source']
  readonly createdAt: number
  readonly revokedAt: number | null
  readonly grant: Grant
}

export class GrantService {
  private readonly store: BrowserStore
  private readonly clock: Clock
  private readonly idGenerator: (now: number) => string
  private lookupCapabilityTier?: (capabilityId: string) => PolicyTier | undefined
  private readonly recordCache = new Map<string, CachedDeserializedGrant>()
  private cachedStoreRevision = -1
  private readonly clientGrantsByRev = new Map<string, readonly Grant[]>()

  constructor(options: GrantServiceOptions) {
    this.store = options.store
    this.clock = options.clock
    // 进程内自增 id 会在重启后与库中已有 Grant 主键冲突（grant_00000001 复用）；
    // 与 ConfirmationService 一样走时间有序随机 id。
    this.idGenerator = options.idGenerator ?? ((now) => newId('grant', now))
    if (options.lookupCapabilityTier !== undefined) {
      this.lookupCapabilityTier = options.lookupCapabilityTier
    }
  }

  /** 挂载能力档位反查（供 `ControlGate` 自动关联动态注册表，已显式注入时不覆盖）。 */
  setCapabilityTierLookup(lookup: (capabilityId: string) => PolicyTier | undefined): void {
    if (this.lookupCapabilityTier === undefined) {
      this.lookupCapabilityTier = lookup
    }
  }

  /** 按默认模板创建 Grant（配对向导「初始授权」）。 */
  createFromTemplate(input: CreateGrantFromTemplateInput): Grant {
    const template = GRANT_TEMPLATES[input.template]
    if (template === undefined) {
      throw new GinkoError('INVALID_INPUT', `未知授权模板：${String(input.template)}`)
    }
    if (input.sessions.length === 0) {
      // 允许空作用域连接（渐进授权），但不允许悄悄放大作用域
      return this.persistGrant({
        clientId: input.clientId,
        scope: {
          sessions: [],
          origins: input.origins,
          entities: normalizeEntities(input.entities),
          ...(input.global === true ? { global: true } : {}),
        },
        capabilities: [...template.capabilities],
        expiresAt:
          input.expiresAt === undefined ? this.clock.now() + GRANT_TEMPLATE_TTL_DAYS * DAY_MS : input.expiresAt,
        source: 'template',
      })
    }
    for (const sessionId of input.sessions) {
      if (typeof sessionId !== 'string' || sessionId.trim() === '') {
        throw new GinkoError('INVALID_INPUT', 'sessions 含非法 sessionId')
      }
    }
    return this.persistGrant({
      clientId: input.clientId,
      scope: {
        sessions: [...new Set(input.sessions)],
        origins: input.origins,
        entities: normalizeEntities(input.entities),
        ...(input.global === true ? { global: true } : {}),
      },
      capabilities: [...template.capabilities],
      expiresAt: input.expiresAt === undefined ? this.clock.now() + GRANT_TEMPLATE_TTL_DAYS * DAY_MS : input.expiresAt,
      source: 'template',
    })
  }

  /**
   * 确认卡「今天 / 以后」渐进授权落地（M1 仅非写能力；写类长期 Grant 由调用方禁止）。
   */
  createFromCard(input: CreateGrantFromCardInput): Grant {
    if (input.tier === 'platform.write' || input.tier === 'data.write') {
      throw new GinkoError('INVALID_INPUT', 'M1 不为写类能力创建长期 Grant（只允许「仅这次」）')
    }
    const now = this.clock.now()
    const expiresAt = input.mode === 'day' ? endOfLocalDay(now) : now + GRANT_TEMPLATE_TTL_DAYS * DAY_MS
    const origins: string[] | 'all' =
      input.origin === 'all'
        ? 'all'
        : input.origin !== undefined && input.origin !== null && input.origin !== ''
          ? [input.origin]
          : []
    return this.persistGrant({
      clientId: input.clientId,
      scope: {
        sessions: input.sessionId !== undefined && input.sessionId !== null ? [input.sessionId] : [],
        origins,
        entities:
          input.entityRef !== undefined && input.entityRef !== null && input.entityRef !== '' ? [input.entityRef] : [],
      },
      capabilities: [input.capability],
      expiresAt,
      source: 'card',
    })
  }

  private deserializeCached(record: GrantRecord): Grant {
    const hit = this.recordCache.get(record.id)
    if (
      hit !== undefined &&
      hit.revokedAt === record.revokedAt &&
      hit.expiresAt === record.expiresAt &&
      hit.scopeJson === record.scopeJson &&
      hit.capabilitiesJson === record.capabilitiesJson &&
      hit.constraintsJson === record.constraintsJson &&
      hit.presence === record.presence &&
      hit.source === record.source &&
      hit.createdAt === record.createdAt
    ) {
      return hit.grant
    }
    const grant = deserializeGrant(record)
    if (this.recordCache.size >= 4_096) this.recordCache.clear()
    this.recordCache.set(record.id, {
      scopeJson: record.scopeJson,
      capabilitiesJson: record.capabilitiesJson,
      constraintsJson: record.constraintsJson,
      presence: record.presence,
      expiresAt: record.expiresAt,
      source: record.source,
      createdAt: record.createdAt,
      revokedAt: record.revokedAt,
      grant,
    })
    return grant
  }

  /** 列出某客户端的全部有效 Grant（domain 形态；供策略引擎求值）。 */
  listForClient(clientId: string): Grant[] {
    const now = this.clock.now()
    const rev = (this.store as { grantsRevision?: unknown }).grantsRevision
    if (typeof rev === 'number') {
      if (rev !== this.cachedStoreRevision) {
        this.clientGrantsByRev.clear()
        this.cachedStoreRevision = rev
      }
      let allForClient = this.clientGrantsByRev.get(clientId)
      if (allForClient === undefined) {
        const rows = this.store.listGrants(clientId)
        const parsed = new Array<Grant>(rows.length)
        for (let i = 0; i < rows.length; i += 1) {
          parsed[i] = this.deserializeCached(rows[i]!)
        }
        allForClient = parsed
        this.clientGrantsByRev.set(clientId, allForClient)
      }
      // 只返回当前有效授权：过期 Grant 不能再出现在 tools/list 描述或「当前授权」列表里。
      const live: Grant[] = []
      for (let i = 0; i < allForClient.length; i += 1) {
        const g = allForClient[i]!
        if (g.revokedAt === undefined && (g.expiresAt === null || g.expiresAt > now)) {
          live.push(g)
        }
      }
      return live
    }

    const rows = this.store.listGrants(clientId)
    const live: Grant[] = []
    for (let i = 0; i < rows.length; i += 1) {
      const grant = this.deserializeCached(rows[i]!)
      if (grant.revokedAt === undefined && (grant.expiresAt === null || grant.expiresAt > now)) {
        live.push(grant)
      }
    }
    return live
  }

  /** 按 id 读取 Grant（含已撤销；不存在返回 null）。 */
  get(grantId: string): Grant | null {
    const record = this.store.getGrant(grantId)
    return record === null ? null : this.deserializeCached(record)
  }

  /** `grant_request` 获批后按申请的能力与作用域落地 Grant。 */
  createFromRequest(input: {
    clientId: string
    capabilities: string[]
    sessions: string[]
    origins: string[]
    /** `grant_request` 里人批准过的实体目标；缺省 = 不授予任何实体（不悄悄放大作用域）。 */
    entities?: readonly string[]
    /** `grant_request` 里人批准过的全局共享只读域；缺省 false。 */
    global?: boolean
    expiresAt: number | null
  }): Grant {
    if (input.capabilities.length === 0) {
      throw new GinkoError('INVALID_INPUT', 'capabilities 不能为空')
    }
    for (const capability of input.capabilities) {
      if (isWriteTierCapability(capability, this.lookupCapabilityTier)) {
        throw new GinkoError('INVALID_INPUT', `M1 不为写类能力创建长期 Grant（只允许「仅这次」）：${capability}`)
      }
    }
    return this.persistGrant({
      clientId: input.clientId,
      scope: {
        sessions: [...new Set(input.sessions)],
        origins: input.origins,
        entities: normalizeEntities(input.entities),
        ...(input.global === true ? { global: true } : {}),
      },
      capabilities: [...input.capabilities],
      expiresAt: input.expiresAt,
      source: 'card',
    })
  }

  /**
   * 人工管理端（human-only）按「范围 × 深度 × 有效期」直接创建 Grant（0025）。
   * 仅 `source: 'manual'` 允许 `allSessions: true`；不含 `page_evaluate` / 系统写 / 资金写闸门。
   */
  createAdminPreset(input: CreateAdminPresetGrantInput): Grant {
    const table = input.scopeKind === 'site' ? ADMIN_SITE_GRANT_PRESET_CAPABILITIES : ADMIN_GRANT_PRESET_CAPABILITIES
    const capabilities = table[input.depth]
    if (capabilities === undefined) {
      throw new GinkoError('INVALID_INPUT', `未知权限深度：${String(input.depth)}`)
    }
    const now = this.clock.now()
    let expiresAt: number | null
    if (input.ttl === 'today') {
      expiresAt = endOfLocalDay(now)
    } else if (input.ttl === '30d') {
      expiresAt = now + GRANT_TEMPLATE_TTL_DAYS * DAY_MS
    } else if (input.ttl === 'forever') {
      expiresAt = null
    } else {
      throw new GinkoError('INVALID_INPUT', `未知权限有效期：${String(input.ttl)}`)
    }

    const entities = normalizeEntities(input.entities)
    let scope: GrantScope
    if (input.scopeKind === 'site') {
      if (typeof input.sessionId !== 'string' || input.sessionId.trim() === '') {
        throw new GinkoError('INVALID_INPUT', '单站点权限必须指定身份 sessionId')
      }
      if (typeof input.origin !== 'string' || input.origin.trim() === '') {
        throw new GinkoError('INVALID_INPUT', '单站点权限必须指定站点 origin')
      }
      const normalizedOrigin = normalizeOriginPattern(input.origin)
      const isWildcardInput = normalizedOrigin.includes('//*.')
      let finalOrigin = normalizedOrigin
      if (input.allowSubdomains === true) {
        const [scheme, rawHost] = normalizedOrigin.split('://') as [string, string]
        const baseHost = rawHost.startsWith('*.') ? rawHost.slice(2) : rawHost
        if (scheme !== 'https' || isPublicHostingDomain(baseHost)) {
          throw new GinkoError('INVALID_INPUT', `禁止对公共托管域或非 HTTPS 主机启用子域通配：${baseHost}`)
        }
        finalOrigin = normalizeOriginPattern(`https://*.${baseHost}`)
      } else if (isWildcardInput) {
        throw new GinkoError('INVALID_INPUT', '单站点默认仅允许精确 Origin；如需子域通配请显式勾选允许子域通配')
      }
      scope = {
        sessions: [input.sessionId.trim()],
        origins: [finalOrigin],
        entities,
      }
    } else if (input.scopeKind === 'session') {
      if (typeof input.sessionId !== 'string' || input.sessionId.trim() === '') {
        throw new GinkoError('INVALID_INPUT', '单身份权限必须指定身份 sessionId')
      }
      scope = {
        sessions: [input.sessionId.trim()],
        origins: 'all',
        entities,
        ...(entities.length === 0 ? { allSessionEntities: true } : {}),
      }
    } else if (input.scopeKind === 'all_sessions') {
      const exclude = [...new Set((input.excludeSessions ?? []).map((id) => id.trim()).filter((id) => id !== ''))]
      scope = {
        sessions: [],
        allSessions: true,
        ...(exclude.length > 0 ? { excludeSessions: exclude } : {}),
        origins: 'all',
        entities,
        ...(entities.length === 0 ? { allSessionEntities: true } : {}),
      }
    } else {
      throw new GinkoError('INVALID_INPUT', `未知权限范围：${String(input.scopeKind)}`)
    }

    // 单身份 / 全浏览器预设同时放行已启用插件的动态 <pkg>_* 只读工具（绝不含写/操作/human-only）；
    // 单站点范围（site）不自动赋予实体动态工具。
    const grantedCapabilities =
      input.scopeKind === 'site' ? [...capabilities] : [...capabilities, PLUGIN_READ_CAPABILITY]

    return this.persistGrant({
      clientId: input.clientId,
      scope,
      capabilities: grantedCapabilities,
      ...(input.constraints !== undefined ? { constraints: input.constraints } : {}),
      expiresAt,
      source: 'manual',
    })
  }

  /**
   * 为伴生 RPA 进程创建受限采集 Grant（`0065` / `0026` Phase 1）：
   * 仅授予 `COMPANION_COLLECT_CAPABILITIES`，强制显式 `sessions`、`origins`（禁 `'all'`）与 `entities`，
   * 绝不含 `page_evaluate`、`platform.write`、`settings_update` 或任何 `human-only` 能力。
   */
  createCompanionCollectGrant(input: CreateCompanionCollectGrantInput): Grant {
    const sessions = [...new Set(input.sessions.map((id) => id.trim()).filter((id) => id !== ''))]
    if (sessions.length === 0 || sessions.includes('*')) {
      throw new GinkoError('INVALID_INPUT', '伴生采集 Grant 必须显式指定至少一个有效 sessionId（禁通配符）')
    }
    const origins = [...new Set(input.origins.map((origin) => normalizeOriginPattern(origin)))]
    if (origins.length === 0) {
      throw new GinkoError('INVALID_INPUT', '伴生采集 Grant 必须显式指定平台 origin 白名单')
    }
    const entities = normalizeEntities(input.entities)
    if (entities.length === 0) {
      throw new GinkoError('INVALID_INPUT', '伴生采集 Grant 必须显式指定至少一个业务实体 entityRef')
    }
    return this.persistGrant({
      clientId: input.clientId,
      scope: { sessions, origins, entities },
      capabilities: [...COMPANION_COLLECT_CAPABILITIES],
      expiresAt: input.expiresAt === undefined ? this.clock.now() + GRANT_TEMPLATE_TTL_DAYS * DAY_MS : input.expiresAt,
      source: 'template',
    })
  }

  /**
   * 为托管拉起的伴生 RPA 进程授予最小心跳上报与实体会话绑定同步权限（空作用域，零越权面）。
   */
  createCompanionHeartbeatGrant(clientId: string, expiresAt: number | null = null): Grant {
    return this.persistGrant({
      clientId,
      scope: { sessions: [], origins: [], entities: [] },
      capabilities: [...COMPANION_HEARTBEAT_CAPABILITIES],
      expiresAt,
      source: 'template',
    })
  }

  /**
   * 为双向跨包伴生进程创建专用 `peer` Grant（`0033` §3.2）：
   * 仅授予 `caller.peerAccess.tools ∩ target.peerExports.tools` 的显式动态工具与命中绑定域的显式
   * `sessions`/`entities`（绝不含内置静态能力、通配符、`platform.write`、`system` 或 `human-only`）。
   * 仅与 `policy.ts` 中 `clientRole === 'companion' && grant.source === 'peer' && tier === 'data.write'`
   * 极窄特例配合使用，绝不开放给外部请求/卡片/预设。
   */
  createCompanionPeerGrant(input: CreateCompanionPeerGrantInput): Grant {
    if (!Array.isArray(input.tools) || input.tools.length === 0) {
      throw new GinkoError('INVALID_INPUT', '伴生跨包 Peer Grant 必须显式指定至少一个交集工具')
    }
    const tools: string[] = []
    const seenTools = new Set<string>()
    for (const rawTool of input.tools) {
      if (typeof rawTool !== 'string' || rawTool.trim() === '') {
        throw new GinkoError('INVALID_INPUT', '伴生跨包 Peer Grant 含空工具名')
      }
      const trimmed = rawTool.trim()
      if (trimmed.includes('*') || trimmed.includes(':') || /\s/.test(trimmed)) {
        throw new GinkoError('INVALID_INPUT', `伴生跨包 Peer Grant 禁止通配符或保留前缀工具：${trimmed}`)
      }
      const normalized = normalizeCapabilityId(trimmed)
      if (isStaticCapabilityId(normalized) || isStaticCapabilityId(trimmed)) {
        throw new GinkoError('INVALID_INPUT', `伴生跨包 Peer Grant 禁止授予内置静态能力：${trimmed}`)
      }
      if (
        normalized === 'platform_write' ||
        normalized.startsWith('platform_write_') ||
        trimmed === 'platform.write' ||
        trimmed.startsWith('platform.write.')
      ) {
        throw new GinkoError('INVALID_INPUT', `伴生跨包 Peer Grant 禁止授予 platform.write 能力：${trimmed}`)
      }
      const tier = this.lookupCapabilityTier?.(normalized) ?? this.lookupCapabilityTier?.(trimmed)
      if (tier === 'platform.write' || tier === 'system' || tier === 'human-only') {
        throw new GinkoError('INVALID_INPUT', `伴生跨包 Peer Grant 禁止授予 ${tier} 档位能力：${trimmed}`)
      }
      if (!seenTools.has(normalized)) {
        seenTools.add(normalized)
        tools.push(normalized)
      }
    }

    const sessions: string[] = []
    const seenSessions = new Set<string>()
    for (const rawSession of input.sessions) {
      if (typeof rawSession !== 'string' || rawSession.trim() === '' || rawSession.trim() === '*') {
        throw new GinkoError('INVALID_INPUT', '伴生跨包 Peer Grant 的 sessions 含非法 sessionId 或通配符')
      }
      const sid = rawSession.trim()
      if (!seenSessions.has(sid)) {
        seenSessions.add(sid)
        sessions.push(sid)
      }
    }

    const rawEntities = input.entities ?? []
    for (const rawEntity of rawEntities) {
      if (typeof rawEntity !== 'string' || rawEntity.trim() === '' || rawEntity.trim() === '*') {
        throw new GinkoError('INVALID_INPUT', '伴生跨包 Peer Grant 的 entities 含非法 entityRef 或通配符')
      }
    }
    const entities = normalizeEntities(rawEntities.map((item) => item.trim()))
    const origins = [...new Set((input.origins ?? []).map((origin) => normalizeOriginPattern(origin)))]

    return this.persistGrant({
      clientId: input.clientId,
      scope: { sessions, origins, entities },
      capabilities: tools,
      expiresAt: input.expiresAt === undefined ? null : input.expiresAt,
      source: 'peer',
    })
  }

  /** 列出全部有效（未撤销且未过期）Grant，可按 clientId 过滤（human-only 管理界面用）。 */
  listActive(clientId?: string): Grant[] {
    const now = this.clock.now()
    const rows = clientId !== undefined && clientId !== '' ? this.store.listGrants(clientId) : this.store.listGrants()
    return rows
      .map((record) => deserializeGrant(record))
      .filter((grant) => grant.revokedAt === undefined && (grant.expiresAt === null || grant.expiresAt > now))
  }

  /** 全部 Grant（诊断 / 收件箱展示用）。 */
  listAll(): Grant[] {
    return this.store.listGrants().map((record) => deserializeGrant(record))
  }

  /**
   * 会话将删除：吊销作用域覆盖该身份的全部未吊销 Grant。
   * 删除事务内调用（`SessionRegistry.deleteSession` 的 `revokeSessionGrants` 端口），
   * 不再由多个插件各自实现同一规则。
   */
  revokeForSession(sessionId: string): number {
    let revoked = 0
    for (const grant of this.listAll()) {
      if (grant.revokedAt !== undefined) continue
      if (!grant.scope.sessions.includes(sessionId)) continue
      this.revoke(grant.id)
      revoked += 1
    }
    return revoked
  }

  revoke(grantId: string): void {
    this.store.revokeGrant(grantId, this.clock.now())
  }

  private persistGrant(input: {
    clientId: string
    scope: GrantScope
    capabilities: string[]
    constraints?: GrantConstraints
    expiresAt: number | null
    source: Grant['source']
  }): Grant {
    const now = this.clock.now()
    const grant: Grant = {
      id: this.idGenerator(now),
      clientId: input.clientId,
      scope: input.scope,
      capabilities: input.capabilities,
      constraints: input.constraints ?? {},
      presence: 'none',
      expiresAt: input.expiresAt,
      source: input.source,
      createdAt: now,
    }
    validateGrantShape(grant)
    this.store.insertGrant(serializeGrant(grant))
    return grant
  }
}

/** 当日 23:59:59.999（本地时区）时间戳。 */
export function endOfLocalDay(now: number): number {
  const date = new Date(now)
  date.setHours(23, 59, 59, 999)
  return date.getTime()
}

export function serializeGrant(grant: Grant): GrantRecord {
  const constraints: GrantConstraints = grant.constraints
  return {
    id: grant.id,
    clientId: grant.clientId,
    scopeJson: JSON.stringify(grant.scope),
    capabilitiesJson: JSON.stringify(grant.capabilities),
    constraintsJson: JSON.stringify(constraints),
    presence: grant.presence,
    expiresAt: grant.expiresAt,
    source: grant.source,
    createdAt: grant.createdAt,
    revokedAt: grant.revokedAt ?? null,
  }
}

export function deserializeGrant(record: GrantRecord): Grant {
  try {
    const scope = JSON.parse(record.scopeJson) as GrantScope
    const rawCapabilities = JSON.parse(record.capabilitiesJson) as string[]
    const capabilities = [
      ...new Set(rawCapabilities.map((cap) => (typeof cap === 'string' ? normalizeCapabilityId(cap) : cap))),
    ]
    const constraints = JSON.parse(record.constraintsJson) as GrantConstraints
    const grant: Grant = {
      id: record.id,
      clientId: record.clientId,
      scope: {
        sessions: Array.isArray(scope.sessions) ? scope.sessions : [],
        ...(scope.allSessions === true ? { allSessions: true } : {}),
        ...(Array.isArray(scope.excludeSessions) && scope.excludeSessions.length > 0
          ? { excludeSessions: scope.excludeSessions.filter((id): id is string => typeof id === 'string' && id !== '') }
          : {}),
        origins: scope.origins === 'all' ? 'all' : Array.isArray(scope.origins) ? scope.origins : [],
        entities: Array.isArray(scope.entities) ? scope.entities : [],
        ...(scope.allSessionEntities === true ? { allSessionEntities: true } : {}),
        ...(scope.global === true ? { global: true } : {}),
      },
      capabilities,
      constraints,
      presence: record.presence,
      expiresAt: record.expiresAt,
      source: record.source,
      createdAt: record.createdAt,
    }
    if (record.revokedAt !== null) grant.revokedAt = record.revokedAt
    return grant
  } catch (error) {
    throw new GinkoError('STAGE_UNAVAILABLE', 'Grant 记录损坏（JSON 解析失败）', {
      grantId: record.id,
      cause: error instanceof Error ? error.message : String(error),
    })
  }
}

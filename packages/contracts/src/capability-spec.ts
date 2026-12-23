/**
 * 能力声明元数据契约：类型、运行期 Schema、MCP 导出、目标反查与审计脱敏同源绑定。
 *
 * 权威出处：`docs/design/02-control/control-plane.md` §1 / §2、
 * `docs/design/02-control/control-plane.md`、
 * `docs/decisions/0038`。
 *
 * 本文件只含纯类型与纯常量（零 `node:` / `electron` / `vue`）。
 */

/** 七档能力分类（control-plane §2）。 */
export type CapabilityTier = 'read' | 'act' | 'act.lent' | 'platform.write' | 'data.write' | 'system' | 'human-only'

/** 能力作用的目标种类；`none` = 自描述 / 全局管理（mcp-protocol §2 `noTarget`）。 */
export type CapabilityTargetKind = 'none' | 'session' | 'tab' | 'bookmark' | 'bookmark_scope' | 'download' | 'entity'

/**
 * 标签类能力的归属守卫：
 * - `any-visible`：人的标签 ① 或本客户端自有 ② / ③（`page_snapshot` / `page_screenshot`）；
 * - `owned-only`：仅自有 ② / ③（`tab_close` / `tab_activate`）；
 * - `owned-or-lent`：自有 ② / ③ 或已借出的 ①（`page_act` / `page_navigate`）。
 */
export type TabAccess = 'any-visible' | 'owned-only' | 'owned-or-lent'

/** JSON Schema 叶子类型（工具 `inputSchema` 子集，不用 `$ref` / `oneOf`）。 */
export type JsonSchemaPrimitiveType = 'string' | 'number' | 'integer' | 'boolean' | 'array' | 'object'

/** 叶子属性：标量 / 数组 / 泛对象；数组的 `items` 可为标量属性或嵌套对象属性。 */
export type JsonSchemaProperty = {
  type: JsonSchemaPrimitiveType
  nullable?: boolean
  description?: string
  enum?: Array<string | number>
  items?: JsonSchemaProperty | JsonSchemaObjectProperty
  minimum?: number
  maximum?: number
  default?: string | number | boolean
}

/**
 * 允许递归嵌套的 object 属性节点（如 `session_update.patch`、动态插件工具的查询 AST / 规则对象）。
 * 支持携带 `properties` / `required` / `additionalProperties` / `nullable`。
 */
export type JsonSchemaObjectProperty = {
  type: 'object'
  nullable?: boolean
  description?: string
  properties: Record<string, JsonSchemaProperty | JsonSchemaObjectProperty>
  required: string[]
  additionalProperties?: boolean
}

/** 工具顶层 `inputSchema`（JSON Schema 对象子集）。 */
export type JsonSchema = {
  type: 'object'
  properties: Record<string, JsonSchemaProperty | JsonSchemaObjectProperty>
  required: string[]
  additionalProperties: boolean
}

/** `targetKind` → 必须出现在 `inputSchema.required` 中的目标 ID 字段。 */
export const TARGET_ID_FIELD = {
  none: null,
  session: 'sessionId',
  tab: 'tabId',
  bookmark: 'bookmarkId',
  bookmark_scope: null,
  download: 'downloadId',
  entity: 'entityRef',
} as const satisfies Record<CapabilityTargetKind, string | null>

/** 能力声明元数据（不含 handler；控制面注册表在此之上挂执行器）。 */
export type CapabilitySpec = {
  id: string
  tier: CapabilityTier
  description: string
  humanOnly?: boolean
  viewAction?: boolean
  /** 仅插件伴生进程凭据可见/可调的内部管道能力（0032 / 决策 0067）。 */
  companionOnly?: boolean
  /** S12：高敏平台写动作是否要求人类在场观看（目标会话/标签处于可见激活态或开启后台镜像）。 */
  requiresWatch?: boolean
  targetKind: CapabilityTargetKind
  tabAccess?: TabAccess
  inputSchema?: JsonSchema
  auditFields?: readonly string[]
  taskSupport?: 'optional'
}

const PRESERVED_DOTTED_TIERS: ReadonlySet<string> = new Set(['act.lent', 'platform.write', 'data.write'])

/** 将历史遗留的点分能力 ID（如 `tab.open`）幂等归一化为下划线命名（保留 `plugin:*:read` / `endpoint:*` 与档位枚举）。 */
export function normalizeCapabilityId(capabilityId: string): string {
  if (capabilityId.includes(':') || PRESERVED_DOTTED_TIERS.has(capabilityId)) return capabilityId
  return capabilityId.includes('.') ? capabilityId.replaceAll('.', '_') : capabilityId
}

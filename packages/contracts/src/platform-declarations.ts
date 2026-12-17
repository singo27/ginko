/**
 * 平台包声明层契约（M2 D1 / P1）：`endpoints.yaml` / `script manifest` / `sources/*.yaml` /
 * `tools.yaml` 的纯类型、运行期校验与工具档位推导。
 *
 * 权威出处：`docs/design/03-packages/packages.md` §5（档位推导）、§6（脚本运行时）、§7（声明文件）、§8（endpoints Schema）。
 *
 * 纯度（`docs/decisions/0033`）：本模块零 `node:` / `electron` / `vue` / 第三方运行时依赖，
 * 只含纯类型与纯函数；不读文件、不解析 YAML、不联网。交叉校验（包 id、端点 effect、组件
 * 激活态、`gate.capability` 与包 id 的绑定）由 loader 负责，本模块只做「单条声明 + 集合查找」。
 *
 * 命名：
 * - 端点 `id` 形如 `<platform>.<name>`（如 `compass.get_shop_info`）；端点的授权名
 *   `endpoint:<pkg>.<id>` 由 loader 拼包前缀后写入 `gate.capability`，本模块只校验非空。
 * - `uses` 只允许规范写法 `endpoint:<endpointId>` / `script:<id>` / `action:<id>` /
 *   `identity:<id>`（§5 档位铁律），**不接受**额外包前缀写法；未知前缀或目标不存在时
 *   `deriveToolTier` 抛 `DeclError`，绝不回退到低档位。`toolUsesProvideKey` 是工具派生与
 *   loader 交叉校验共用的唯一归一化入口。
 * - source 声明在 YAML 里是 `into: { entity, grain, keys }`（`packages.md` §7）。为兼容调用方，校验器同时接受顶层 `entity` / `grain` / `keys` 写法，归一化输出统一为
 *   顶层字段；两种写法同时出现视为含混声明并拒收。
 * - 所有声明对象**未知字段一律 fail-closed**：只读取白名单字段，出现白名单外字段即报
 *   `DeclIssue('invalid-decl', path=字段路径)`，不抛异常、不静默丢弃。
 */

import type {
  CapabilityTier,
  JsonSchema,
  JsonSchemaObjectProperty,
  JsonSchemaPrimitiveType,
  JsonSchemaProperty,
} from './capability-spec'

/** 端点方法闭集（`packages.md` §8）。 */
export const ENDPOINT_METHODS = ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'HEAD'] as const

export type EndpointMethod = (typeof ENDPOINT_METHODS)[number]

/** 端点效果闭集：脚本只可调 `read`，写端点只由写闸门放行（§8）。 */
export const ENDPOINT_EFFECTS = ['read', 'write'] as const

export type EndpointEffect = (typeof ENDPOINT_EFFECTS)[number]

/** 响应回传方式闭集：`hostFetch` 由宿主流式落盘，禁止大文件经 CDP JSON 序列化（§8）。 */
export const ENDPOINT_RESPONSE_KINDS = ['json', 'text', 'base64', 'hostFetch'] as const

export type EndpointResponseKind = (typeof ENDPOINT_RESPONSE_KINDS)[number]

/** 请求体编码闭集：仅非 GET/HEAD 有意义（`packages.md` §8）。 */
export const ENDPOINT_BODY_ENCODINGS = ['form', 'json'] as const

export type EndpointBodyEncoding = (typeof ENDPOINT_BODY_ENCODINGS)[number]

/** 端点页内签名传输通道闭集（`0026` Phase 0 实测确认默认 `fetch`，可选 `xhr`）。 */
export const ENDPOINT_TRANSPORTS = ['fetch', 'xhr'] as const

export type EndpointTransport = (typeof ENDPOINT_TRANSPORTS)[number]

/** `effect: read` 允许的方法闭集：写方法必须声明 `effect: write`（§8）。 */
export const READ_ENDPOINT_METHODS = ['GET', 'HEAD', 'POST'] as const

/** CSRF token 来源闭集：`cookie` 由 main 读取，`meta` / `windowVar` 由页面或 main 注入。 */
export const CSRF_SOURCES = ['cookie', 'meta', 'windowVar'] as const

export type CsrfSource = (typeof CSRF_SOURCES)[number]

/** 脚本权限九域（`docs/design/03-packages/packages.md` 的 SDK 面）。 */
export const SCRIPT_PERMISSIONS = [
  'nav',
  'dom',
  'input',
  'wait',
  'platform',
  'fetch',
  'download',
  'output',
  'session',
] as const

export type ScriptPermission = (typeof SCRIPT_PERMISSIONS)[number]

/** 脚本前置身份健康态闭集（`01-browser/session-model.md` §4 的有效 / 未知 / 失效 / 挑战态）。 */
export const SCRIPT_SESSION_HEALTH = ['valid', 'unknown', 'expired', 'challenge'] as const

export type ScriptSessionHealth = (typeof SCRIPT_SESSION_HEALTH)[number]

/** 脚本入参类型闭集。 */
export const SCRIPT_INPUT_TYPES = ['date', 'string', 'number', 'boolean'] as const

export type ScriptInputType = (typeof SCRIPT_INPUT_TYPES)[number]

/** 脚本产出种类闭集。 */
export const SCRIPT_OUTPUT_KINDS = ['file', 'json'] as const

export type ScriptOutputKind = (typeof SCRIPT_OUTPUT_KINDS)[number]

/** source 产物格式闭集。 */
export const SOURCE_ARTIFACT_KINDS = ['xlsx', 'csv'] as const

export type SourceArtifactKind = (typeof SOURCE_ARTIFACT_KINDS)[number]

/** source 日期口径闭集。 */
export const SOURCE_DATE_BASES = ['payment_day', 'stat_day'] as const

export type SourceDateBasis = (typeof SOURCE_DATE_BASES)[number]

/** 空值策略闭集：`nullable` 记 NULL，`reject_row` 整行拒收，绝不静默转 0。 */
export const SOURCE_NULL_POLICIES = ['nullable', 'reject_row'] as const

export type SourceNullPolicy = (typeof SOURCE_NULL_POLICIES)[number]

/** source 完整度闭集：`partial` 文件不得替换完整日（`packages.md` §7）。 */
export const SOURCE_COMPLETENESS = ['complete', 'partial'] as const

export type SourceCompleteness = (typeof SOURCE_COMPLETENESS)[number]

/** 工具 `uses` 允许的前缀闭集（§5 档位铁律）。 */
export const TOOL_USES_PREFIXES = ['endpoint', 'script', 'action', 'identity'] as const

export type ToolUsesPrefix = (typeof TOOL_USES_PREFIXES)[number]

/** 声明问题码闭集。 */
export type DeclIssueCode = 'invalid-decl' | 'unknown-uses' | 'write-endpoint-as-tool'

/** 一条可诊断的声明问题；`path` 在能定位到字段时给出（如 `response.maxBytes`）。 */
export type DeclIssue = {
  code: DeclIssueCode
  message: string
  path?: string
}

/** 单条声明校验结果：成功返回归一化副本，失败返回全部问题。 */
export type DeclValidationResult<T> = { ok: true; decl: T } | { ok: false; issues: DeclIssue[] }

/** 端点 CSRF 声明：明文只进请求头，不进日志 / 审计（§8）。 */
export type CsrfDecl = {
  source: CsrfSource
  name: string
  header?: string
}

/** 端点响应声明：`maxBytes` 是硬上限，超限拒收不截断。 */
export type EndpointResponseDecl = {
  kind: EndpointResponseKind
  schema?: string
  maxBytes: number
}

/** 端点闸门声明：`capability` 由 loader 交叉校验为 `endpoint:<pkg>.<endpointId>`。 */
export type EndpointGateDecl = {
  capability: string
  redact?: readonly string[]
}

/** 端点请求体编码声明（仅非 GET/HEAD 有意义）。 */
export type EndpointBodyDecl = {
  encoding: EndpointBodyEncoding
}

/** `match.query` 收窄声明；本刀只做结构校验，不消费。 */
export type EndpointMatchQueryDecl = {
  required?: readonly string[]
  allowExtra?: boolean
}

/** 端点命中收窄声明；本刀只做结构校验，不消费（`packages.md` §8）。 */
export type EndpointMatchDecl = {
  query?: EndpointMatchQueryDecl
  contentTypes?: readonly string[]
  resourceTypes?: readonly string[]
}

/** 写端点幂等键声明；本刀只做结构校验，不消费（`packages.md` §8）。 */
export type EndpointIdempotencyDecl = {
  header: string
}

/** 一个端点声明（`endpoints.yaml` 的一条，`packages.md` §8）。 */
export type EndpointDecl = {
  id: string
  method: EndpointMethod
  origin: string
  pathTemplate: string
  effect: EndpointEffect
  /** 请求参数 JSON Schema；声明后运行时按此强制校验。 */
  params?: JsonSchema
  /** 请求体编码；GET/HEAD 不得声明。 */
  body?: EndpointBodyDecl
  /** 命中收窄（结构校验，本刀不消费）。 */
  match?: EndpointMatchDecl
  /** 写端点幂等键（结构校验，本刀不消费）。 */
  idempotency?: EndpointIdempotencyDecl
  csrf?: CsrfDecl
  /** 可选：页内签名请求传输通道（默认 `fetch`）。 */
  transport?: EndpointTransport
  /** 可选：静态声明的非敏感业务请求头（如 `agw-js-conv` / `x-e2e-platform`；禁 `cookie`/`authorization`/`host`/`origin`）。 */
  headers?: Readonly<Record<string, string>>
  response: EndpointResponseDecl
  gate?: EndpointGateDecl
}

/** 脚本前置会话声明：平台 + 必需的身份健康态。 */
export type ScriptSessionDecl = {
  platform: string
  requireHealth?: ScriptSessionHealth
}

/** 脚本入参声明。 */
export type ScriptInputDecl = {
  type: ScriptInputType
  required?: boolean
}

/** 脚本产出声明；`source` 指向入库 source id。 */
export type ScriptOutputDecl = {
  kind: ScriptOutputKind
  name: string
  source?: string
}

/** 脚本显式 limits：M2 不得依赖默认值（`docs/design/03-packages/packages.md` §6）。 */
export type ScriptLimits = {
  step_timeout_ms: number
  total_timeout_ms: number
  max_steps: number
  max_poll_attempts: number
  max_artifact_bytes: number
}

/** 钉版脚本清单。 */
export type ScriptManifest = {
  id: string
  label: string
  entry: string
  session: ScriptSessionDecl
  permissions: readonly ScriptPermission[]
  inputs?: Readonly<Record<string, ScriptInputDecl>>
  outputs: readonly ScriptOutputDecl[]
  limits: ScriptLimits
}

/** source 字段映射：列名 + 单位。 */
export type SourceFieldDecl = {
  column: string
  unit?: string
}

/** source 产物指纹 / 必含列声明（`packages.md` §7；只做结构校验）。 */
export type SourceDetectDecl = {
  requiredColumns?: readonly string[]
  /** `sha256:<64 hex>` 或普通字符串；宽松校验，只要求非空。 */
  fingerprints?: readonly string[]
}

/** 一个入库 source 声明（归一化后为顶层 `entity` / `grain` / `keys`）。 */
export type SourceDecl = {
  id: string
  artifact: { kind: SourceArtifactKind }
  entity: string
  grain: string
  dateBasis?: SourceDateBasis
  nullPolicy: SourceNullPolicy
  completeness?: SourceCompleteness
  emptySentinels?: readonly string[]
  keys?: Readonly<Record<string, string>>
  fields?: Readonly<Record<string, SourceFieldDecl>>
  detect?: SourceDetectDecl
}

/** 贡献工具声明：只声明 `uses`，档位由 `deriveToolTier` 强制推导。 */
export type ToolDecl = {
  name: string
  uses: string
  label?: string
}

/** `deriveToolTier` 的查找表：端点需要 effect，脚本 / 动作只查是否存在。 */
export type ToolTierLookup = {
  endpoints: ReadonlyMap<string, EndpointDecl>
  scripts: ReadonlySet<string>
  actions: ReadonlySet<string>
  identities: ReadonlySet<string>
}

/** `deriveToolTier` 抛出的错误码闭集。 */
export type DeclErrorCode = 'UNKNOWN_USES' | 'WRITE_ENDPOINT_AS_TOOL'

/** 档位推导失败：未知 `uses` 目标，或写端点被当作工具目标。 */
export class DeclError extends Error {
  readonly code: DeclErrorCode

  constructor(code: DeclErrorCode, message: string) {
    super(message)
    this.name = 'DeclError'
    this.code = code
  }
}

const ENDPOINT_METHOD_SET: ReadonlySet<string> = new Set<string>(ENDPOINT_METHODS)
const ENDPOINT_EFFECT_SET: ReadonlySet<string> = new Set<string>(ENDPOINT_EFFECTS)
const ENDPOINT_RESPONSE_KIND_SET: ReadonlySet<string> = new Set<string>(ENDPOINT_RESPONSE_KINDS)
const CSRF_SOURCE_SET: ReadonlySet<string> = new Set<string>(CSRF_SOURCES)
const SCRIPT_PERMISSION_SET: ReadonlySet<string> = new Set<string>(SCRIPT_PERMISSIONS)
const SCRIPT_SESSION_HEALTH_SET: ReadonlySet<string> = new Set<string>(SCRIPT_SESSION_HEALTH)
const SCRIPT_INPUT_TYPE_SET: ReadonlySet<string> = new Set<string>(SCRIPT_INPUT_TYPES)
const SCRIPT_OUTPUT_KIND_SET: ReadonlySet<string> = new Set<string>(SCRIPT_OUTPUT_KINDS)
const SOURCE_ARTIFACT_KIND_SET: ReadonlySet<string> = new Set<string>(SOURCE_ARTIFACT_KINDS)
const SOURCE_DATE_BASE_SET: ReadonlySet<string> = new Set<string>(SOURCE_DATE_BASES)
const SOURCE_NULL_POLICY_SET: ReadonlySet<string> = new Set<string>(SOURCE_NULL_POLICIES)
const SOURCE_COMPLETENESS_SET: ReadonlySet<string> = new Set<string>(SOURCE_COMPLETENESS)
const ENDPOINT_BODY_ENCODING_SET: ReadonlySet<string> = new Set<string>(ENDPOINT_BODY_ENCODINGS)
const READ_ENDPOINT_METHOD_SET: ReadonlySet<string> = new Set<string>(READ_ENDPOINT_METHODS)
const PARAMS_ITEMS_TYPE_SET: ReadonlySet<string> = new Set<string>(['string', 'number', 'integer', 'boolean'])

/** `<platform>.<name>`：至少两段非空标识符，禁止空白与空段。 */
const ENDPOINT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*(?:\.[A-Za-z0-9][A-Za-z0-9_-]*)+$/

/** `<domain>.<entity>`：如 `workspace.record`。 */
const ENTITY_ID_PATTERN = /^[A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)+$/

/** `<prefix>:<target>`，prefix 允许未知值，由 `deriveToolTier` / `toolUsesProvideKey` 报 `UNKNOWN_USES`。 */
const USES_PATTERN = /^([a-z][a-z0-9_-]*):(.+)$/

/** `uses` 允许的前缀闭集。 */
const TOOL_USES_PREFIX_SET: ReadonlySet<string> = new Set<string>(TOOL_USES_PREFIXES)

/** 端点 `response.schema` 必须落在包内 `./schemas/` 下。 */
const SCHEMA_REFERENCE_PREFIX = './schemas/'

/**
 * 各声明对象的字段白名单。
 *
 * 白名单外字段一律 fail-closed：报 `invalid-decl` 并带字段路径，绝不静默丢弃。
 */
const ENDPOINT_FIELDS: ReadonlySet<string> = new Set([
  'id',
  'method',
  'origin',
  'pathTemplate',
  'effect',
  'params',
  'body',
  'match',
  'idempotency',
  'csrf',
  'transport',
  'headers',
  'response',
  'gate',
])
const ENDPOINT_RESPONSE_FIELDS: ReadonlySet<string> = new Set(['kind', 'schema', 'maxBytes'])
const ENDPOINT_CSRF_FIELDS: ReadonlySet<string> = new Set(['source', 'name', 'header'])
const ENDPOINT_GATE_FIELDS: ReadonlySet<string> = new Set(['capability', 'redact'])
const ENDPOINT_BODY_FIELDS: ReadonlySet<string> = new Set(['encoding'])
const ENDPOINT_MATCH_FIELDS: ReadonlySet<string> = new Set(['query', 'contentTypes', 'resourceTypes'])
const ENDPOINT_MATCH_QUERY_FIELDS: ReadonlySet<string> = new Set(['required', 'allowExtra'])
const ENDPOINT_IDEMPOTENCY_FIELDS: ReadonlySet<string> = new Set(['header'])
const PARAMS_SCHEMA_FIELDS: ReadonlySet<string> = new Set(['type', 'properties', 'required', 'additionalProperties'])
const PARAMS_PROPERTY_FIELDS: ReadonlySet<string> = new Set([
  'type',
  'description',
  'enum',
  'items',
  'minimum',
  'maximum',
  'default',
  'properties',
  'required',
  'additionalProperties',
])
const PARAMS_SCHEMA_TYPES: ReadonlySet<string> = new Set(['string', 'number', 'integer', 'boolean', 'array', 'object'])
const SCRIPT_FIELDS: ReadonlySet<string> = new Set([
  'id',
  'label',
  'entry',
  'session',
  'permissions',
  'inputs',
  'outputs',
  'limits',
])
const SCRIPT_SESSION_FIELDS: ReadonlySet<string> = new Set(['platform', 'requireHealth'])
const SCRIPT_INPUT_FIELDS: ReadonlySet<string> = new Set(['type', 'required'])
const SCRIPT_OUTPUT_FIELDS: ReadonlySet<string> = new Set(['kind', 'name', 'source'])
const SCRIPT_LIMITS_FIELDS: ReadonlySet<string> = new Set([
  'step_timeout_ms',
  'total_timeout_ms',
  'max_steps',
  'max_poll_attempts',
  'max_artifact_bytes',
])
const SOURCE_FIELDS: ReadonlySet<string> = new Set([
  'id',
  'artifact',
  'into',
  'entity',
  'grain',
  'keys',
  'dateBasis',
  'nullPolicy',
  'completeness',
  'emptySentinels',
  'fields',
  'detect',
])
const SOURCE_ARTIFACT_FIELDS: ReadonlySet<string> = new Set(['kind'])
const SOURCE_FIELD_FIELDS: ReadonlySet<string> = new Set(['column', 'unit'])
const SOURCE_DETECT_FIELDS: ReadonlySet<string> = new Set(['requiredColumns', 'fingerprints'])
const TOOL_FIELDS: ReadonlySet<string> = new Set(['name', 'uses', 'label'])
const PARAMS_SCHEMA_TYPE_SET: ReadonlySet<string> = new Set<string>([...PARAMS_SCHEMA_TYPES])

/**
 * 校验一条端点声明。
 *
 * 覆盖：
 * - id 形状、https origin、pathTemplate 纯净（无主机 / `..`）、method / effect / response.kind /
 *   csrf.source 闭集、`maxBytes` 正整数、`gate.capability` 非空；
 * - `params` / `body` / `match` / `idempotency` 的结构校验；
 * - `response.schema`：`json` / `text` 必须声明，且必须落在包内 `./schemas/` 下；
 *   `base64` / `hostFetch` 不得声明 schema；
 * - `effect: read` 只允许 GET / HEAD / POST，GET / HEAD 不得声明 `body`；
 * - 未知字段 fail-closed（`DeclIssue`，带字段路径，不抛异常）。
 */
export function validateEndpointDecl(input: unknown): DeclValidationResult<EndpointDecl> {
  if (!isRecord(input)) {
    return { ok: false, issues: [declIssue('invalid-decl', '端点声明必须是对象')] }
  }

  const issues: DeclIssue[] = []
  rejectUnknownFields(input, ENDPOINT_FIELDS, '', issues)

  const id = nonEmptyString(input['id'])
  if (id === undefined) {
    issues.push(declIssue('invalid-decl', '端点 id 必须是非空字符串', 'id'))
  } else if (!ENDPOINT_ID_PATTERN.test(id)) {
    issues.push(declIssue('invalid-decl', `端点 id 必须形如 <platform>.<name>：${id}`, 'id'))
  }

  let method: EndpointMethod | undefined
  const methodValue = input['method']
  if (typeof methodValue === 'string' && ENDPOINT_METHOD_SET.has(methodValue)) {
    method = methodValue as EndpointMethod
  } else {
    issues.push(declIssue('invalid-decl', `method 必须是 ${ENDPOINT_METHODS.join(' / ')} 之一`, 'method'))
  }

  const originProblem = endpointOriginProblem(input['origin'])
  if (originProblem !== undefined) {
    issues.push(declIssue('invalid-decl', originProblem, 'origin'))
  }
  const origin = typeof input['origin'] === 'string' ? input['origin'] : undefined

  const pathTemplateProblem = pathTemplateProblemOf(input['pathTemplate'])
  if (pathTemplateProblem !== undefined) {
    issues.push(declIssue('invalid-decl', pathTemplateProblem, 'pathTemplate'))
  }
  const pathTemplate = typeof input['pathTemplate'] === 'string' ? input['pathTemplate'] : undefined

  let effect: EndpointEffect | undefined
  const effectValue = input['effect']
  if (typeof effectValue === 'string' && ENDPOINT_EFFECT_SET.has(effectValue)) {
    effect = effectValue as EndpointEffect
  } else {
    issues.push(declIssue('invalid-decl', "effect 必须是 'read' 或 'write'", 'effect'))
  }

  const params = input['params'] === undefined ? undefined : parseEndpointParams(input['params'], issues)
  const body = input['body'] === undefined ? undefined : parseEndpointBody(input['body'], issues)
  const match = input['match'] === undefined ? undefined : parseEndpointMatch(input['match'], issues)
  const idempotency =
    input['idempotency'] === undefined ? undefined : parseEndpointIdempotency(input['idempotency'], issues)
  const response = parseEndpointResponse(input['response'], issues)
  const csrf = input['csrf'] === undefined ? undefined : parseCsrfDecl(input['csrf'], issues)
  const gate = input['gate'] === undefined ? undefined : parseEndpointGate(input['gate'], issues)

  let transport: EndpointTransport | undefined
  if (input['transport'] !== undefined) {
    if (input['transport'] === 'fetch' || input['transport'] === 'xhr') {
      transport = input['transport']
    } else {
      issues.push(declIssue('invalid-decl', "transport 必须是 'fetch' 或 'xhr'", 'transport'))
    }
  }

  let headers: Readonly<Record<string, string>> | undefined
  if (input['headers'] !== undefined) {
    if (!isRecord(input['headers'])) {
      issues.push(declIssue('invalid-decl', 'headers 必须是字符串键值对象', 'headers'))
    } else {
      const forbidden = new Set(['cookie', 'set-cookie', 'authorization', 'host', 'origin'])
      const clean: Record<string, string> = {}
      for (const [key, value] of Object.entries(input['headers'])) {
        if (/[\r\n\0]/.test(key)) {
          issues.push(declIssue('invalid-decl', `headers 键不得包含换行或控制字符：${key}`, `headers.${key}`))
          continue
        }
        const trimmedKey = key.trim()
        const lower = trimmedKey.toLowerCase()
        if (lower === '' || forbidden.has(lower)) {
          issues.push(declIssue('invalid-decl', `headers 禁止声明敏感或受控请求头：${key}`, `headers.${key}`))
          continue
        }
        if (!/^[!#$%&'*+\-.^_`|~0-9a-zA-Z]+$/.test(trimmedKey)) {
          issues.push(declIssue('invalid-decl', `headers 键包含非法字符：${key}`, `headers.${key}`))
          continue
        }
        if (typeof value !== 'string' || value.trim() === '') {
          issues.push(declIssue('invalid-decl', `headers.${key} 必须是非空字符串`, `headers.${key}`))
          continue
        }
        if (/[\r\n\0]/.test(value)) {
          issues.push(declIssue('invalid-decl', `headers.${key} 不得包含 CR/LF 或 NUL 字符`, `headers.${key}`))
          continue
        }
        clean[trimmedKey] = value.trim()
      }
      if (Object.keys(clean).length > 0) headers = clean
    }
  }

  // 方法 × 声明交叉约束（§8）：GET / HEAD 没有请求体；read 只允许只读方法。
  if (method !== undefined) {
    if (body !== undefined && (method === 'GET' || method === 'HEAD')) {
      issues.push(declIssue('invalid-decl', `method 为 ${method} 时不得声明 body`, 'body'))
    }
    if (effect === 'read' && !READ_ENDPOINT_METHOD_SET.has(method)) {
      issues.push(
        declIssue(
          'invalid-decl',
          `effect: read 只允许 ${READ_ENDPOINT_METHODS.join(' / ')}；${method} 必须声明 effect: write`,
          'effect',
        ),
      )
    }
  }

  if (issues.length > 0) return { ok: false, issues }
  if (
    id === undefined ||
    method === undefined ||
    origin === undefined ||
    pathTemplate === undefined ||
    effect === undefined ||
    response === undefined
  ) {
    return { ok: false, issues: [declIssue('invalid-decl', '端点声明字段不完整')] }
  }

  return {
    ok: true,
    decl: {
      id,
      method,
      origin,
      pathTemplate,
      effect,
      ...(params === undefined ? {} : { params }),
      ...(body === undefined ? {} : { body }),
      ...(match === undefined ? {} : { match }),
      ...(idempotency === undefined ? {} : { idempotency }),
      ...(csrf === undefined ? {} : { csrf }),
      ...(transport === undefined ? {} : { transport }),
      ...(headers === undefined ? {} : { headers }),
      response,
      ...(gate === undefined ? {} : { gate }),
    },
  }
}

/**
 * 校验一个脚本清单。
 *
 * 覆盖：id / label / entry（`./` 开头且不逃出包目录）、session.platform 与 requireHealth 闭集、
 * permissions 闭集并去重、inputs 形状、outputs 非空且闭集、limits 五项均为正整数；
 * 清单与子结构未知字段 fail-closed。
 */
export function validateScriptManifest(input: unknown): DeclValidationResult<ScriptManifest> {
  if (!isRecord(input)) {
    return { ok: false, issues: [declIssue('invalid-decl', '脚本清单必须是对象')] }
  }

  const issues: DeclIssue[] = []
  rejectUnknownFields(input, SCRIPT_FIELDS, '', issues)

  const id = nonEmptyString(input['id'])
  if (id === undefined) issues.push(declIssue('invalid-decl', '脚本 id 必须是非空字符串', 'id'))

  const label = nonEmptyString(input['label'])
  if (label === undefined) issues.push(declIssue('invalid-decl', '脚本 label 必须是非空字符串', 'label'))

  const entryProblem = scriptEntryProblemOf(input['entry'])
  if (entryProblem !== undefined) {
    issues.push(declIssue('invalid-decl', entryProblem, 'entry'))
  }
  const entry = typeof input['entry'] === 'string' ? input['entry'] : undefined

  const session = parseScriptSession(input['session'], issues)
  const permissions = parseScriptPermissions(input['permissions'], issues)
  const inputs = input['inputs'] === undefined ? undefined : parseScriptInputs(input['inputs'], issues)
  const outputs = parseScriptOutputs(input['outputs'], issues)
  const limits = parseScriptLimits(input['limits'], issues)

  if (issues.length > 0) return { ok: false, issues }
  if (
    id === undefined ||
    label === undefined ||
    entry === undefined ||
    session === undefined ||
    permissions === undefined ||
    outputs === undefined ||
    limits === undefined
  ) {
    return { ok: false, issues: [declIssue('invalid-decl', '脚本清单字段不完整')] }
  }

  return {
    ok: true,
    decl: {
      id,
      label,
      entry,
      session,
      permissions,
      ...(inputs === undefined ? {} : { inputs }),
      outputs,
      limits,
    },
  }
}

/**
 * 校验一个 source 声明。
 *
 * 输入兼容两种写法：设计文档 YAML 的 `into: { entity, grain, keys }`，以及便捷的顶层
 * `entity` / `grain` / `keys`；归一化输出统一为顶层字段。两种写法不得同时出现。
 *
 * 覆盖：id 非空、artifact.kind 闭集、entity 形如 `<domain>.<entity>`、grain 非空、
 * nullPolicy / dateBasis / completeness 闭集、emptySentinels 为字符串数组（允许空串）、
 * keys / fields 形状、`detect`（指纹 / 必含列，结构校验，本刀不消费，`drift` 待续）；
 * 声明与子结构未知字段 fail-closed。
 */
export function validateSourceDecl(input: unknown): DeclValidationResult<SourceDecl> {
  if (!isRecord(input)) {
    return { ok: false, issues: [declIssue('invalid-decl', 'source 声明必须是对象')] }
  }

  const issues: DeclIssue[] = []
  rejectUnknownFields(input, SOURCE_FIELDS, '', issues)

  const id = nonEmptyString(input['id'])
  if (id === undefined) issues.push(declIssue('invalid-decl', 'source id 必须是非空字符串', 'id'))

  let artifact: { kind: SourceArtifactKind } | undefined
  const artifactValue = input['artifact']
  if (!isRecord(artifactValue)) {
    issues.push(declIssue('invalid-decl', 'artifact 必须是对象', 'artifact'))
  } else {
    rejectUnknownFields(artifactValue, SOURCE_ARTIFACT_FIELDS, 'artifact', issues)
    const kindValue = artifactValue['kind']
    if (typeof kindValue !== 'string' || !SOURCE_ARTIFACT_KIND_SET.has(kindValue)) {
      issues.push(
        declIssue('invalid-decl', `artifact.kind 必须是 ${SOURCE_ARTIFACT_KINDS.join(' / ')} 之一`, 'artifact.kind'),
      )
    } else {
      artifact = { kind: kindValue as SourceArtifactKind }
    }
  }

  const intoValue = input['into']
  let entityRaw: unknown
  let grainRaw: unknown
  let keysRaw: unknown
  let entityPath = 'entity'
  let grainPath = 'grain'
  let keysPath = 'keys'

  if (intoValue === undefined) {
    entityRaw = input['entity']
    grainRaw = input['grain']
    keysRaw = input['keys']
  } else {
    entityPath = 'into.entity'
    grainPath = 'into.grain'
    keysPath = 'into.keys'
    if (!isRecord(intoValue)) {
      issues.push(declIssue('invalid-decl', 'into 必须是对象', 'into'))
    } else {
      rejectUnknownFields(intoValue, new Set(['entity', 'grain', 'keys']), 'into', issues)
      entityRaw = intoValue['entity']
      grainRaw = intoValue['grain']
      keysRaw = intoValue['keys']
      if (input['entity'] !== undefined || input['grain'] !== undefined || input['keys'] !== undefined) {
        issues.push(declIssue('invalid-decl', 'source 只能使用 into 或顶层 entity/grain/keys 其中一种写法', 'into'))
      }
    }
  }

  let entity: string | undefined
  if (typeof entityRaw !== 'string' || !ENTITY_ID_PATTERN.test(entityRaw)) {
    issues.push(declIssue('invalid-decl', 'entity 必须形如 <domain>.<entity>（如 workspace.record）', entityPath))
  } else {
    entity = entityRaw
  }

  let grain: string | undefined
  if (nonEmptyString(grainRaw) === undefined) {
    issues.push(declIssue('invalid-decl', 'grain 必须是非空字符串', grainPath))
  } else {
    grain = grainRaw as string
  }

  let keys: Record<string, string> | undefined
  if (keysRaw !== undefined) {
    if (!isRecord(keysRaw)) {
      issues.push(declIssue('invalid-decl', `${keysPath} 必须是 { string: string } 对象`, keysPath))
    } else {
      const entries: [string, string][] = []
      let invalid = false
      for (const [key, column] of Object.entries(keysRaw)) {
        if (key.trim().length === 0 || typeof column !== 'string' || column.trim().length === 0) {
          issues.push(declIssue('invalid-decl', `${keysPath}.${key} 必须映射到非空列名`, keysPath))
          invalid = true
        } else {
          entries.push([key, column])
        }
      }
      if (!invalid) keys = Object.fromEntries(entries)
    }
  }

  let nullPolicy: SourceNullPolicy | undefined
  const nullPolicyValue = input['nullPolicy']
  if (typeof nullPolicyValue !== 'string' || !SOURCE_NULL_POLICY_SET.has(nullPolicyValue)) {
    issues.push(declIssue('invalid-decl', `nullPolicy 必须是 ${SOURCE_NULL_POLICIES.join(' / ')} 之一`, 'nullPolicy'))
  } else {
    nullPolicy = nullPolicyValue as SourceNullPolicy
  }

  let dateBasis: SourceDateBasis | undefined
  const dateBasisValue = input['dateBasis']
  if (dateBasisValue !== undefined) {
    if (typeof dateBasisValue !== 'string' || !SOURCE_DATE_BASE_SET.has(dateBasisValue)) {
      issues.push(declIssue('invalid-decl', `dateBasis 必须是 ${SOURCE_DATE_BASES.join(' / ')} 之一`, 'dateBasis'))
    } else {
      dateBasis = dateBasisValue as SourceDateBasis
    }
  }

  let completeness: SourceCompleteness | undefined
  const completenessValue = input['completeness']
  if (completenessValue !== undefined) {
    if (typeof completenessValue !== 'string' || !SOURCE_COMPLETENESS_SET.has(completenessValue)) {
      issues.push(
        declIssue('invalid-decl', `completeness 必须是 ${SOURCE_COMPLETENESS.join(' / ')} 之一`, 'completeness'),
      )
    } else {
      completeness = completenessValue as SourceCompleteness
    }
  }

  let emptySentinels: string[] | undefined
  const sentinelsValue = input['emptySentinels']
  if (sentinelsValue !== undefined) {
    if (!Array.isArray(sentinelsValue)) {
      issues.push(declIssue('invalid-decl', 'emptySentinels 必须是字符串数组', 'emptySentinels'))
    } else {
      const collected: string[] = []
      let invalid = false
      for (const [index, sentinel] of sentinelsValue.entries()) {
        // 空串是合法哨兵（如 `['-', '', '数据暂未更新']`）。
        if (typeof sentinel !== 'string') {
          issues.push(declIssue('invalid-decl', `emptySentinels[${index}] 必须是字符串`, `emptySentinels[${index}]`))
          invalid = true
        } else {
          collected.push(sentinel)
        }
      }
      if (!invalid) emptySentinels = collected
    }
  }

  let fields: Record<string, SourceFieldDecl> | undefined
  const fieldsValue = input['fields']
  if (fieldsValue !== undefined) {
    if (!isRecord(fieldsValue)) {
      issues.push(declIssue('invalid-decl', 'fields 必须是对象', 'fields'))
    } else {
      const entries: [string, SourceFieldDecl][] = []
      let invalid = false
      for (const [name, rawField] of Object.entries(fieldsValue)) {
        const parsed = parseSourceField(rawField, name, issues)
        if (parsed === undefined) invalid = true
        else entries.push([name, parsed])
      }
      if (!invalid) fields = Object.fromEntries(entries)
    }
  }

  const detect = input['detect'] === undefined ? undefined : parseSourceDetect(input['detect'], issues)

  if (issues.length > 0) return { ok: false, issues }
  if (
    id === undefined ||
    artifact === undefined ||
    entity === undefined ||
    grain === undefined ||
    nullPolicy === undefined
  ) {
    return { ok: false, issues: [declIssue('invalid-decl', 'source 声明字段不完整')] }
  }

  return {
    ok: true,
    decl: {
      id,
      artifact,
      entity,
      grain,
      ...(dateBasis === undefined ? {} : { dateBasis }),
      nullPolicy,
      ...(completeness === undefined ? {} : { completeness }),
      ...(emptySentinels === undefined ? {} : { emptySentinels }),
      ...(keys === undefined ? {} : { keys }),
      ...(fields === undefined ? {} : { fields }),
      ...(detect === undefined ? {} : { detect }),
    },
  }
}

/**
 * 校验一条工具声明；档位不在此处推导，见 `deriveToolTier`。
 *
 * `uses` 只接受规范写法 `<endpoint|script|action|identity>:<target>`（不含包前缀）；
 * 未知字段 fail-closed。
 */
export function validateToolDecl(input: unknown): DeclValidationResult<ToolDecl> {
  if (!isRecord(input)) {
    return { ok: false, issues: [declIssue('invalid-decl', '工具声明必须是对象')] }
  }

  const issues: DeclIssue[] = []
  rejectUnknownFields(input, TOOL_FIELDS, '', issues)

  const name = nonEmptyString(input['name'])
  if (name === undefined) issues.push(declIssue('invalid-decl', '工具 name 必须是非空字符串', 'name'))

  const uses = nonEmptyString(input['uses'])
  if (uses === undefined) {
    issues.push(declIssue('invalid-decl', '工具 uses 必须是非空字符串', 'uses'))
  } else {
    const parsedUses = parseUses(uses)
    if (parsedUses === undefined) {
      issues.push(declIssue('invalid-decl', `工具 uses 必须形如 <prefix>:<id>：${uses}`, 'uses'))
    } else if (!TOOL_USES_PREFIX_SET.has(parsedUses.prefix)) {
      issues.push(
        declIssue('invalid-decl', `工具 uses 前缀必须是 ${TOOL_USES_PREFIXES.join(' / ')} 之一：${uses}`, 'uses'),
      )
    }
  }

  let label: string | undefined
  const labelValue = input['label']
  if (labelValue !== undefined) {
    const parsed = nonEmptyString(labelValue)
    if (parsed === undefined) issues.push(declIssue('invalid-decl', '工具 label 若声明必须是非空字符串', 'label'))
    else label = parsed
  }

  if (issues.length > 0) return { ok: false, issues }
  if (name === undefined || uses === undefined) {
    return { ok: false, issues: [declIssue('invalid-decl', '工具声明字段不完整')] }
  }

  return { ok: true, decl: { name, uses, ...(label === undefined ? {} : { label }) } }
}

/** 工具 `uses` 归一化结果：`provideKey` 与服务端组件 `provides` 键空间同形。 */
export type ToolUsesProvide = {
  prefix: ToolUsesPrefix
  target: string
  provideKey: string
}

/**
 * 把工具 `uses` 归一化成组件 `provides` 键——工具派生与 loader 交叉校验的唯一
 * 共用入口，避免两层各写一套归一化。
 *
 * - 只接受规范写法 `<endpoint|script|action|identity>:<target>`（`endpoint` 写端点 id，**不含**包前缀）；
 * - `endpoint:<endpointId>` → `endpoint:<packageId>.<endpointId>`（`packages.md` §8 的授权名）；
 *   其余前缀 → `<prefix>:<target>`；
 * - 格式非法 / 未知前缀返回 `undefined`（fail-closed，不抛异常、不回退低档位）。
 *
 * 注意包 id 与端点 id 首段相同时（如包 `acme` + 端点 `acme.items`），规范写法仍成立：
 * 归一结果 `endpoint:acme.acme.items` 与组件 `provides` 一致。
 */
export function toolUsesProvideKey(packageId: string, uses: string): ToolUsesProvide | undefined {
  const parsed = parseUses(uses)
  if (parsed === undefined || !TOOL_USES_PREFIX_SET.has(parsed.prefix)) return undefined
  const prefix = parsed.prefix as ToolUsesPrefix
  const provideKey = prefix === 'endpoint' ? `endpoint:${packageId}.${parsed.target}` : `${prefix}:${parsed.target}`
  return { prefix, target: parsed.target, provideKey }
}

/**
 * 按 `uses` 目标强制推导工具档位（`packages.md` §5，`decisions/0027`）：
 * - `endpoint:<id>` 且端点 `effect: read` → `read`；
 * - `script:<id>` → `act`；
 * - `action:<id>` → `platform.write`；
 * - `identity:<id>` → `read`（身份探测只读）。
 *
 * 未知前缀、目标不存在、或写端点被当作工具目标时抛 `DeclError`；**绝不回退到低档位**。
 * 只应传入当前激活集里的节点：未激活工具由调用方在调用前物理剔除（§10.4）。
 */
export function deriveToolTier(uses: string, lookup: ToolTierLookup): CapabilityTier {
  const parsed = parseUses(uses)
  if (parsed === undefined) {
    throw new DeclError('UNKNOWN_USES', `无法解析工具 uses：${uses}（期望 <${TOOL_USES_PREFIXES.join('|')}>:<id>）`)
  }

  const { prefix, target } = parsed
  if (prefix === 'endpoint') {
    const endpoint = lookup.endpoints.get(target)
    if (endpoint === undefined) {
      throw new DeclError('UNKNOWN_USES', `uses 指向未声明的端点：${target}`)
    }
    if (endpoint.effect === 'write') {
      throw new DeclError('WRITE_ENDPOINT_AS_TOOL', `端点 ${target} 是写端点，不得直接贡献为工具（需结构化写动作）`)
    }
    return 'read'
  }

  if (prefix === 'script') {
    if (!lookup.scripts.has(target)) {
      throw new DeclError('UNKNOWN_USES', `uses 指向未声明的脚本：${target}`)
    }
    return 'act'
  }

  if (prefix === 'action') {
    if (!lookup.actions.has(target)) {
      throw new DeclError('UNKNOWN_USES', `uses 指向未声明的结构化动作：${target}`)
    }
    return 'platform.write'
  }

  if (prefix === 'identity') {
    if (!lookup.identities.has(target)) {
      throw new DeclError('UNKNOWN_USES', `uses 指向未声明的身份规则：${target}`)
    }
    return 'read'
  }

  throw new DeclError('UNKNOWN_USES', `未知 uses 前缀：${prefix}（只允许 ${TOOL_USES_PREFIXES.join(' / ')}）`)
}

function parseEndpointResponse(value: unknown, issues: DeclIssue[]): EndpointResponseDecl | undefined {
  if (!isRecord(value)) {
    issues.push(declIssue('invalid-decl', 'response 必须是对象', 'response'))
    return undefined
  }
  rejectUnknownFields(value, ENDPOINT_RESPONSE_FIELDS, 'response', issues)

  let kind: EndpointResponseKind | undefined
  const kindValue = value['kind']
  if (typeof kindValue === 'string' && ENDPOINT_RESPONSE_KIND_SET.has(kindValue)) {
    kind = kindValue as EndpointResponseKind
  } else {
    issues.push(
      declIssue('invalid-decl', `response.kind 必须是 ${ENDPOINT_RESPONSE_KINDS.join(' / ')} 之一`, 'response.kind'),
    )
  }

  let maxBytes: number | undefined
  const maxBytesValue = value['maxBytes']
  if (isPositiveInteger(maxBytesValue)) {
    maxBytes = maxBytesValue
  } else {
    issues.push(declIssue('invalid-decl', 'response.maxBytes 必须是正整数', 'response.maxBytes'))
  }

  const schemaValue = value['schema']
  let schema: string | undefined
  const schemaDeclared = schemaValue !== undefined
  if (schemaDeclared) {
    const parsed = nonEmptyString(schemaValue)
    const schemaProblem =
      parsed === undefined ? 'response.schema 若声明必须是非空字符串' : schemaReferenceProblem(parsed)
    if (schemaProblem !== undefined) {
      issues.push(declIssue('invalid-decl', schemaProblem, 'response.schema'))
    } else {
      schema = parsed
    }
  }

  if (kind === 'json' || kind === 'text') {
    if (!schemaDeclared) {
      issues.push(declIssue('invalid-decl', `response.kind 为 ${kind} 时必须声明 schema`, 'response.schema'))
    }
  } else if (kind === 'base64' || kind === 'hostFetch') {
    if (schemaDeclared) {
      issues.push(declIssue('invalid-decl', `response.kind 为 ${kind} 时不得声明 schema`, 'response.schema'))
    }
  }

  if (kind === undefined || maxBytes === undefined) return undefined
  return { kind, ...(schema === undefined ? {} : { schema }), maxBytes }
}

/** `response.schema` 必须是包内 `./schemas/` 下的相对路径，不得逃出包目录。 */
function schemaReferenceProblem(reference: string): string | undefined {
  if (!reference.startsWith(SCHEMA_REFERENCE_PREFIX)) {
    return `response.schema 必须以 ${SCHEMA_REFERENCE_PREFIX} 开头：${reference}`
  }
  const rest = reference.slice(SCHEMA_REFERENCE_PREFIX.length)
  if (rest.length === 0) return 'response.schema 必须指向 schemas/ 下的文件'
  if (rest.includes('\\') || rest.split('/').includes('..')) {
    return `response.schema 不得逃出包目录：${reference}`
  }
  return undefined
}

function parseEndpointBody(value: unknown, issues: DeclIssue[]): EndpointBodyDecl | undefined {
  if (!isRecord(value)) {
    issues.push(declIssue('invalid-decl', 'body 必须是对象', 'body'))
    return undefined
  }
  rejectUnknownFields(value, ENDPOINT_BODY_FIELDS, 'body', issues)

  const encodingValue = value['encoding']
  if (typeof encodingValue !== 'string' || !ENDPOINT_BODY_ENCODING_SET.has(encodingValue)) {
    issues.push(
      declIssue('invalid-decl', `body.encoding 必须是 ${ENDPOINT_BODY_ENCODINGS.join(' / ')} 之一`, 'body.encoding'),
    )
    return undefined
  }
  return { encoding: encodingValue as EndpointBodyEncoding }
}

function parseEndpointMatch(value: unknown, issues: DeclIssue[]): EndpointMatchDecl | undefined {
  if (!isRecord(value)) {
    issues.push(declIssue('invalid-decl', 'match 必须是对象', 'match'))
    return undefined
  }
  const before = issues.length
  rejectUnknownFields(value, ENDPOINT_MATCH_FIELDS, 'match', issues)

  let query: EndpointMatchQueryDecl | undefined
  const queryValue = value['query']
  if (queryValue !== undefined) {
    query = parseEndpointMatchQuery(queryValue, issues)
  }

  const contentTypes = readOptionalStringList(value['contentTypes'], 'match.contentTypes', issues)
  const resourceTypes = readOptionalStringList(value['resourceTypes'], 'match.resourceTypes', issues)

  if (issues.length > before) return undefined
  return {
    ...(query === undefined ? {} : { query }),
    ...(contentTypes === undefined ? {} : { contentTypes }),
    ...(resourceTypes === undefined ? {} : { resourceTypes }),
  }
}

function parseEndpointMatchQuery(value: unknown, issues: DeclIssue[]): EndpointMatchQueryDecl | undefined {
  if (!isRecord(value)) {
    issues.push(declIssue('invalid-decl', 'match.query 必须是对象', 'match.query'))
    return undefined
  }
  rejectUnknownFields(value, ENDPOINT_MATCH_QUERY_FIELDS, 'match.query', issues)

  const required = readOptionalStringList(value['required'], 'match.query.required', issues)

  let allowExtra: boolean | undefined
  const allowExtraValue = value['allowExtra']
  if (allowExtraValue !== undefined) {
    if (typeof allowExtraValue === 'boolean') allowExtra = allowExtraValue
    else issues.push(declIssue('invalid-decl', 'match.query.allowExtra 必须是布尔值', 'match.query.allowExtra'))
  }

  return {
    ...(required === undefined ? {} : { required }),
    ...(allowExtra === undefined ? {} : { allowExtra }),
  }
}

function parseEndpointIdempotency(value: unknown, issues: DeclIssue[]): EndpointIdempotencyDecl | undefined {
  if (!isRecord(value)) {
    issues.push(declIssue('invalid-decl', 'idempotency 必须是对象', 'idempotency'))
    return undefined
  }
  rejectUnknownFields(value, ENDPOINT_IDEMPOTENCY_FIELDS, 'idempotency', issues)

  const header = nonEmptyString(value['header'])
  if (header === undefined) {
    issues.push(declIssue('invalid-decl', 'idempotency.header 必须是非空字符串', 'idempotency.header'))
    return undefined
  }
  return { header }
}

/**
 * 校验端点 `params` JSON Schema（`capability-spec.ts` 的 `JsonSchema` 子集）：
 * 顶层 object + properties + required + `additionalProperties: false`，且 `required ⊆ properties`。
 */
function parseEndpointParams(value: unknown, issues: DeclIssue[]): JsonSchema | undefined {
  if (!isRecord(value)) {
    issues.push(declIssue('invalid-decl', 'params 必须是 JSON Schema 对象', 'params'))
    return undefined
  }
  rejectUnknownFields(value, PARAMS_SCHEMA_FIELDS, 'params', issues)

  if (value['type'] !== 'object') {
    issues.push(declIssue('invalid-decl', "params.type 必须为 'object'", 'params.type'))
  }
  if (value['additionalProperties'] !== false) {
    issues.push(declIssue('invalid-decl', 'params.additionalProperties 必须为 false', 'params.additionalProperties'))
  }

  const properties = parseParamsProperties(value['properties'], 'params.properties', issues, true)
  const required = parseRequiredNames(value['required'], 'params.required', properties, issues)

  if (value['type'] !== 'object' || value['additionalProperties'] !== false) return undefined
  if (properties === undefined || required === undefined) return undefined
  return { type: 'object', properties, required, additionalProperties: false }
}

function parseParamsProperties(
  value: unknown,
  path: string,
  issues: DeclIssue[],
  allowObjectNesting: boolean,
): Record<string, JsonSchemaProperty | JsonSchemaObjectProperty> | undefined {
  if (!isRecord(value)) {
    issues.push(declIssue('invalid-decl', `${path} 必须是对象`, path))
    return undefined
  }

  const entries: [string, JsonSchemaProperty | JsonSchemaObjectProperty][] = []
  let invalid = false
  for (const [name, raw] of Object.entries(value)) {
    if (name.trim().length === 0) {
      issues.push(declIssue('invalid-decl', `${path} 的属性名必须非空`, path))
      invalid = true
      continue
    }
    const parsed = parseParamsProperty(raw, `${path}.${name}`, issues, allowObjectNesting)
    if (parsed === undefined) invalid = true
    else entries.push([name, parsed])
  }
  return invalid ? undefined : Object.fromEntries(entries)
}

function parseParamsProperty(
  value: unknown,
  path: string,
  issues: DeclIssue[],
  allowObjectNesting: boolean,
): JsonSchemaProperty | JsonSchemaObjectProperty | undefined {
  if (!isRecord(value)) {
    issues.push(declIssue('invalid-decl', `${path} 必须是对象`, path))
    return undefined
  }
  rejectUnknownFields(value, PARAMS_PROPERTY_FIELDS, path, issues)

  const typeValue = value['type']
  if (typeof typeValue !== 'string' || !PARAMS_SCHEMA_TYPE_SET.has(typeValue)) {
    issues.push(
      declIssue('invalid-decl', `${path}.type 必须是 ${[...PARAMS_SCHEMA_TYPES].join(' / ')} 之一`, `${path}.type`),
    )
    return undefined
  }

  if (typeValue === 'object') {
    if (!allowObjectNesting) {
      issues.push(declIssue('invalid-decl', `${path} 只允许一层嵌套 object（工具 inputSchema 子集）`, path))
      return undefined
    }
    const properties = parseParamsProperties(value['properties'], `${path}.properties`, issues, false)
    const required = parseRequiredNames(value['required'], `${path}.required`, properties, issues)
    if (value['additionalProperties'] !== false) {
      issues.push(
        declIssue('invalid-decl', `${path}.additionalProperties 必须为 false`, `${path}.additionalProperties`),
      )
    }
    if (properties === undefined || required === undefined || value['additionalProperties'] !== false) {
      return undefined
    }
    const description = optionalDescription(value['description'], path, issues)
    return {
      type: 'object',
      ...(description === undefined ? {} : { description }),
      properties,
      required,
      additionalProperties: false,
    }
  }

  for (const forbidden of ['properties', 'required', 'additionalProperties'] as const) {
    if (value[forbidden] !== undefined) {
      issues.push(declIssue('invalid-decl', `${path} 非 object 属性不得声明 ${forbidden}`, `${path}.${forbidden}`))
    }
  }

  const description = optionalDescription(value['description'], path, issues)
  const enumValues = readOptionalEnum(value['enum'], `${path}.enum`, issues)
  const items = parseOptionalParamsItems(value['items'], `${path}.items`, issues)
  const minimum = optionalFiniteNumber(value['minimum'], `${path}.minimum`, issues)
  const maximum = optionalFiniteNumber(value['maximum'], `${path}.maximum`, issues)
  const defaultValue = readOptionalDefault(value['default'], `${path}.default`, issues)

  if (minimum !== undefined && maximum !== undefined && minimum > maximum) {
    issues.push(
      declIssue(
        'invalid-decl',
        `${path}.minimum（${minimum}）不能大于 ${path}.maximum（${maximum}）`,
        `${path}.minimum`,
      ),
    )
  }

  if (defaultValue !== undefined) {
    const typeMatches =
      (typeValue === 'string' && typeof defaultValue === 'string') ||
      (typeValue === 'number' && typeof defaultValue === 'number') ||
      (typeValue === 'integer' && typeof defaultValue === 'number' && Number.isInteger(defaultValue)) ||
      (typeValue === 'boolean' && typeof defaultValue === 'boolean')
    if (!typeMatches) {
      issues.push(declIssue('invalid-decl', `${path}.default 类型与声明类型 ${typeValue} 不一致`, `${path}.default`))
    } else if (typeof defaultValue === 'number') {
      if (minimum !== undefined && defaultValue < minimum) {
        issues.push(
          declIssue('invalid-decl', `${path}.default（${defaultValue}）小于 minimum（${minimum}）`, `${path}.default`),
        )
      }
      if (maximum !== undefined && defaultValue > maximum) {
        issues.push(
          declIssue('invalid-decl', `${path}.default（${defaultValue}）大于 maximum（${maximum}）`, `${path}.default`),
        )
      }
    }
  }

  return {
    type: typeValue as JsonSchemaPrimitiveType,
    ...(description === undefined ? {} : { description }),
    ...(enumValues === undefined ? {} : { enum: enumValues }),
    ...(items === undefined ? {} : { items }),
    ...(minimum === undefined ? {} : { minimum }),
    ...(maximum === undefined ? {} : { maximum }),
    ...(defaultValue === undefined ? {} : { default: defaultValue }),
  }
}

function parseRequiredNames(
  value: unknown,
  path: string,
  properties: Record<string, JsonSchemaProperty | JsonSchemaObjectProperty> | undefined,
  issues: DeclIssue[],
): string[] | undefined {
  if (!Array.isArray(value)) {
    issues.push(declIssue('invalid-decl', `${path} 必须是字符串数组`, path))
    return undefined
  }
  const names: string[] = []
  let invalid = false
  for (const [index, item] of value.entries()) {
    const parsed = nonEmptyString(item)
    if (parsed === undefined) {
      issues.push(declIssue('invalid-decl', `${path}[${index}] 必须是非空字符串`, `${path}[${index}]`))
      invalid = true
    } else if (!names.includes(parsed)) {
      names.push(parsed)
    }
  }
  if (invalid) return undefined
  if (properties !== undefined) {
    const missing = names.filter((name) => !Object.hasOwn(properties, name))
    if (missing.length > 0) {
      issues.push(declIssue('invalid-decl', `${path} 不得包含未声明的属性：${missing.join(', ')}`, path))
      return undefined
    }
  }
  return names
}

function optionalDescription(value: unknown, path: string, issues: DeclIssue[]): string | undefined {
  if (value === undefined) return undefined
  const parsed = nonEmptyString(value)
  if (parsed === undefined)
    issues.push(declIssue('invalid-decl', `${path}.description 必须是非空字符串`, `${path}.description`))
  return parsed
}

function readOptionalEnum(value: unknown, path: string, issues: DeclIssue[]): Array<string | number> | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.length === 0) {
    issues.push(declIssue('invalid-decl', `${path} 必须是非空标量数组`, path))
    return undefined
  }
  const items: Array<string | number> = []
  let invalid = false
  for (const [index, item] of value.entries()) {
    if (typeof item === 'string' || (typeof item === 'number' && Number.isFinite(item))) items.push(item)
    else {
      issues.push(declIssue('invalid-decl', `${path}[${index}] 必须是字符串或有限数字`, `${path}[${index}]`))
      invalid = true
    }
  }
  return invalid ? undefined : items
}

function parseOptionalParamsItems(
  value: unknown,
  path: string,
  issues: DeclIssue[],
): { type: 'string' | 'number' | 'integer' | 'boolean'; description?: string } | undefined {
  if (value === undefined) return undefined
  if (!isRecord(value)) {
    issues.push(declIssue('invalid-decl', `${path} 必须是对象`, path))
    return undefined
  }
  rejectUnknownFields(value, new Set(['type', 'description']), path, issues)
  const typeValue = value['type']
  if (typeof typeValue !== 'string' || !PARAMS_ITEMS_TYPE_SET.has(typeValue)) {
    issues.push(
      declIssue('invalid-decl', `${path}.type 必须是 string / number / integer / boolean 之一`, `${path}.type`),
    )
    return undefined
  }
  const description = optionalDescription(value['description'], path, issues)
  return {
    type: typeValue as 'string' | 'number' | 'integer' | 'boolean',
    ...(description === undefined ? {} : { description }),
  }
}

function optionalFiniteNumber(value: unknown, path: string, issues: DeclIssue[]): number | undefined {
  if (value === undefined) return undefined
  if (typeof value === 'number' && Number.isFinite(value)) return value
  issues.push(declIssue('invalid-decl', `${path} 必须是有限数字`, path))
  return undefined
}

function readOptionalDefault(value: unknown, path: string, issues: DeclIssue[]): string | number | boolean | undefined {
  if (value === undefined) return undefined
  if (typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number' && Number.isFinite(value)) return value
  issues.push(declIssue('invalid-decl', `${path} 必须是字符串 / 数字 / 布尔值`, path))
  return undefined
}

function parseCsrfDecl(value: unknown, issues: DeclIssue[]): CsrfDecl | undefined {
  if (!isRecord(value)) {
    issues.push(declIssue('invalid-decl', 'csrf 必须是对象', 'csrf'))
    return undefined
  }
  rejectUnknownFields(value, ENDPOINT_CSRF_FIELDS, 'csrf', issues)

  let source: CsrfSource | undefined
  const sourceValue = value['source']
  if (typeof sourceValue === 'string' && CSRF_SOURCE_SET.has(sourceValue)) {
    source = sourceValue as CsrfSource
  } else {
    issues.push(declIssue('invalid-decl', `csrf.source 必须是 ${CSRF_SOURCES.join(' / ')} 之一`, 'csrf.source'))
  }

  const name = nonEmptyString(value['name'])
  if (name === undefined) issues.push(declIssue('invalid-decl', 'csrf.name 必须是非空字符串', 'csrf.name'))

  let header: string | undefined
  const headerValue = value['header']
  if (headerValue !== undefined) {
    const parsed = nonEmptyString(headerValue)
    if (parsed === undefined)
      issues.push(declIssue('invalid-decl', 'csrf.header 若声明必须是非空字符串', 'csrf.header'))
    else header = parsed
  }

  if (source === undefined || name === undefined) return undefined
  return { source, name, ...(header === undefined ? {} : { header }) }
}

function parseEndpointGate(value: unknown, issues: DeclIssue[]): EndpointGateDecl | undefined {
  if (!isRecord(value)) {
    issues.push(declIssue('invalid-decl', 'gate 必须是对象', 'gate'))
    return undefined
  }
  rejectUnknownFields(value, ENDPOINT_GATE_FIELDS, 'gate', issues)

  const capability = nonEmptyString(value['capability'])
  if (capability === undefined) {
    issues.push(declIssue('invalid-decl', 'gate.capability 必须是非空字符串', 'gate.capability'))
  }

  let redact: string[] | undefined
  const redactValue = value['redact']
  if (redactValue !== undefined) {
    if (!Array.isArray(redactValue)) {
      issues.push(declIssue('invalid-decl', 'gate.redact 必须是字符串数组', 'gate.redact'))
    } else {
      const collected: string[] = []
      let invalid = false
      for (const [index, field] of redactValue.entries()) {
        const parsed = nonEmptyString(field)
        if (parsed === undefined) {
          issues.push(declIssue('invalid-decl', `gate.redact[${index}] 必须是非空字符串`, `gate.redact[${index}]`))
          invalid = true
        } else {
          collected.push(parsed)
        }
      }
      if (!invalid) redact = collected
    }
  }

  if (capability === undefined) return undefined
  return { capability, ...(redact === undefined ? {} : { redact }) }
}

function parseScriptSession(value: unknown, issues: DeclIssue[]): ScriptSessionDecl | undefined {
  if (!isRecord(value)) {
    issues.push(declIssue('invalid-decl', 'session 必须是对象', 'session'))
    return undefined
  }
  rejectUnknownFields(value, SCRIPT_SESSION_FIELDS, 'session', issues)

  const platform = nonEmptyString(value['platform'])
  if (platform === undefined)
    issues.push(declIssue('invalid-decl', 'session.platform 必须是非空字符串', 'session.platform'))

  let requireHealth: ScriptSessionHealth | undefined
  const healthValue = value['requireHealth']
  if (healthValue !== undefined) {
    if (typeof healthValue === 'string' && SCRIPT_SESSION_HEALTH_SET.has(healthValue)) {
      requireHealth = healthValue as ScriptSessionHealth
    } else {
      issues.push(
        declIssue(
          'invalid-decl',
          `session.requireHealth 必须是 ${SCRIPT_SESSION_HEALTH.join(' / ')} 之一`,
          'session.requireHealth',
        ),
      )
    }
  }

  if (platform === undefined) return undefined
  return { platform, ...(requireHealth === undefined ? {} : { requireHealth }) }
}

function parseScriptPermissions(value: unknown, issues: DeclIssue[]): ScriptPermission[] | undefined {
  if (!Array.isArray(value)) {
    issues.push(declIssue('invalid-decl', 'permissions 必须是数组', 'permissions'))
    return undefined
  }

  const permissions: ScriptPermission[] = []
  const seen = new Set<ScriptPermission>()
  let invalid = false
  for (const [index, item] of value.entries()) {
    if (typeof item !== 'string' || !SCRIPT_PERMISSION_SET.has(item)) {
      issues.push(
        declIssue(
          'invalid-decl',
          `permissions[${index}] 必须是 ${SCRIPT_PERMISSIONS.join(' / ')} 之一`,
          `permissions[${index}]`,
        ),
      )
      invalid = true
    } else {
      const permission = item as ScriptPermission
      if (!seen.has(permission)) {
        seen.add(permission)
        permissions.push(permission)
      }
    }
  }

  return invalid ? undefined : permissions
}

function parseScriptInputs(value: unknown, issues: DeclIssue[]): Record<string, ScriptInputDecl> | undefined {
  if (!isRecord(value)) {
    issues.push(declIssue('invalid-decl', 'inputs 必须是 { name: 声明 } 对象', 'inputs'))
    return undefined
  }

  const entries: [string, ScriptInputDecl][] = []
  let invalid = false
  for (const [name, rawInput] of Object.entries(value)) {
    if (name.trim().length === 0) {
      issues.push(declIssue('invalid-decl', 'inputs 的入参名必须非空', 'inputs'))
      invalid = true
      continue
    }
    const parsed = parseScriptInput(rawInput, name, issues)
    if (parsed === undefined) invalid = true
    else entries.push([name, parsed])
  }

  return invalid ? undefined : Object.fromEntries(entries)
}

function parseScriptInput(value: unknown, name: string, issues: DeclIssue[]): ScriptInputDecl | undefined {
  const path = `inputs.${name}`
  if (!isRecord(value)) {
    issues.push(declIssue('invalid-decl', `${path} 必须是对象`, path))
    return undefined
  }
  rejectUnknownFields(value, SCRIPT_INPUT_FIELDS, path, issues)

  let type: ScriptInputType | undefined
  const typeValue = value['type']
  if (typeof typeValue === 'string' && SCRIPT_INPUT_TYPE_SET.has(typeValue)) {
    type = typeValue as ScriptInputType
  } else {
    issues.push(declIssue('invalid-decl', `${path}.type 必须是 ${SCRIPT_INPUT_TYPES.join(' / ')} 之一`, `${path}.type`))
  }

  let required: boolean | undefined
  const requiredValue = value['required']
  if (requiredValue !== undefined) {
    if (typeof requiredValue === 'boolean') required = requiredValue
    else issues.push(declIssue('invalid-decl', `${path}.required 必须是布尔值`, `${path}.required`))
  }

  if (type === undefined) return undefined
  return { type, ...(required === undefined ? {} : { required }) }
}

function parseScriptOutputs(value: unknown, issues: DeclIssue[]): ScriptOutputDecl[] | undefined {
  if (!Array.isArray(value)) {
    issues.push(declIssue('invalid-decl', 'outputs 必须是数组', 'outputs'))
    return undefined
  }
  if (value.length === 0) {
    issues.push(declIssue('invalid-decl', 'outputs 至少声明一项', 'outputs'))
    return undefined
  }

  const outputs: ScriptOutputDecl[] = []
  let invalid = false
  for (const [index, rawOutput] of value.entries()) {
    const parsed = parseScriptOutput(rawOutput, index, issues)
    if (parsed === undefined) invalid = true
    else outputs.push(parsed)
  }

  return invalid ? undefined : outputs
}

function parseScriptOutput(value: unknown, index: number, issues: DeclIssue[]): ScriptOutputDecl | undefined {
  const path = `outputs[${index}]`
  if (!isRecord(value)) {
    issues.push(declIssue('invalid-decl', `${path} 必须是对象`, path))
    return undefined
  }
  rejectUnknownFields(value, SCRIPT_OUTPUT_FIELDS, path, issues)

  let kind: ScriptOutputKind | undefined
  const kindValue = value['kind']
  if (typeof kindValue === 'string' && SCRIPT_OUTPUT_KIND_SET.has(kindValue)) {
    kind = kindValue as ScriptOutputKind
  } else {
    issues.push(
      declIssue('invalid-decl', `${path}.kind 必须是 ${SCRIPT_OUTPUT_KINDS.join(' / ')} 之一`, `${path}.kind`),
    )
  }

  const name = nonEmptyString(value['name'])
  if (name === undefined) issues.push(declIssue('invalid-decl', `${path}.name 必须是非空字符串`, `${path}.name`))

  let source: string | undefined
  const sourceValue = value['source']
  if (sourceValue !== undefined) {
    const parsed = nonEmptyString(sourceValue)
    if (parsed === undefined)
      issues.push(declIssue('invalid-decl', `${path}.source 若声明必须是非空字符串`, `${path}.source`))
    else source = parsed
  }

  if (kind === undefined || name === undefined) return undefined
  return { kind, name, ...(source === undefined ? {} : { source }) }
}

function parseScriptLimits(value: unknown, issues: DeclIssue[]): ScriptLimits | undefined {
  if (!isRecord(value)) {
    issues.push(declIssue('invalid-decl', 'limits 必须是对象', 'limits'))
    return undefined
  }
  rejectUnknownFields(value, SCRIPT_LIMITS_FIELDS, 'limits', issues)

  const stepTimeout = positiveIntegerField(value, 'step_timeout_ms', 'limits', issues)
  const totalTimeout = positiveIntegerField(value, 'total_timeout_ms', 'limits', issues)
  const maxSteps = positiveIntegerField(value, 'max_steps', 'limits', issues)
  const maxPollAttempts = positiveIntegerField(value, 'max_poll_attempts', 'limits', issues)
  const maxArtifactBytes = positiveIntegerField(value, 'max_artifact_bytes', 'limits', issues)

  if (
    stepTimeout === undefined ||
    totalTimeout === undefined ||
    maxSteps === undefined ||
    maxPollAttempts === undefined ||
    maxArtifactBytes === undefined
  ) {
    return undefined
  }

  if (stepTimeout > totalTimeout) {
    issues.push(
      declIssue(
        'invalid-decl',
        `limits.step_timeout_ms（${stepTimeout}）不能大于 limits.total_timeout_ms（${totalTimeout}）`,
        'limits.step_timeout_ms',
      ),
    )
    return undefined
  }

  return {
    step_timeout_ms: stepTimeout,
    total_timeout_ms: totalTimeout,
    max_steps: maxSteps,
    max_poll_attempts: maxPollAttempts,
    max_artifact_bytes: maxArtifactBytes,
  }
}

function parseSourceField(value: unknown, name: string, issues: DeclIssue[]): SourceFieldDecl | undefined {
  const path = `fields.${name}`
  if (!isRecord(value)) {
    issues.push(declIssue('invalid-decl', `${path} 必须是对象`, path))
    return undefined
  }
  rejectUnknownFields(value, SOURCE_FIELD_FIELDS, path, issues)

  const column = nonEmptyString(value['column'])
  if (column === undefined) issues.push(declIssue('invalid-decl', `${path}.column 必须是非空字符串`, `${path}.column`))

  let unit: string | undefined
  const unitValue = value['unit']
  if (unitValue !== undefined) {
    const parsed = nonEmptyString(unitValue)
    if (parsed === undefined)
      issues.push(declIssue('invalid-decl', `${path}.unit 若声明必须是非空字符串`, `${path}.unit`))
    else unit = parsed
  }

  if (column === undefined) return undefined
  return { column, ...(unit === undefined ? {} : { unit }) }
}

/**
 * 声明对象未知字段 fail-closed：白名单外字段一律报 `invalid-decl` 并带完整字段路径。
 *
 * `parentPath` 为空表示顶层声明；`path` 只用于消息定位，不改变声明归一化结果（问题会让
 * 调用方整体拒收）。
 */
function rejectUnknownFields(
  value: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  parentPath: string,
  issues: DeclIssue[],
): void {
  for (const key of Object.keys(value)) {
    if (allowed.has(key)) continue
    const path = parentPath === '' ? key : `${parentPath}.${key}`
    issues.push(declIssue('invalid-decl', `未知字段 ${path}（声明不接受白名单外字段）`, path))
  }
}

/** 可选字符串数组：每项必须是非空字符串；缺省返回 undefined。 */
function readOptionalStringList(value: unknown, path: string, issues: DeclIssue[]): string[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) {
    issues.push(declIssue('invalid-decl', `${path} 必须是字符串数组`, path))
    return undefined
  }
  const items: string[] = []
  let invalid = false
  for (const [index, item] of value.entries()) {
    const parsed = nonEmptyString(item)
    if (parsed === undefined) {
      issues.push(declIssue('invalid-decl', `${path}[${index}] 必须是非空字符串`, `${path}[${index}]`))
      invalid = true
    } else if (!items.includes(parsed)) {
      items.push(parsed)
    }
  }
  return invalid ? undefined : items
}

/** source `detect`：必含列 / 指纹，结构校验；指纹形态宽松（`sha256:<64 hex>` 或普通字符串）。 */
function parseSourceDetect(value: unknown, issues: DeclIssue[]): SourceDetectDecl | undefined {
  if (!isRecord(value)) {
    issues.push(declIssue('invalid-decl', 'detect 必须是对象', 'detect'))
    return undefined
  }
  rejectUnknownFields(value, SOURCE_DETECT_FIELDS, 'detect', issues)

  const requiredColumns = readOptionalStringList(value['requiredColumns'], 'detect.requiredColumns', issues)
  const fingerprints = readOptionalStringList(value['fingerprints'], 'detect.fingerprints', issues)

  return {
    ...(requiredColumns === undefined ? {} : { requiredColumns }),
    ...(fingerprints === undefined ? {} : { fingerprints }),
  }
}

function positiveIntegerField(
  record: Record<string, unknown>,
  field: string,
  parentPath: string,
  issues: DeclIssue[],
): number | undefined {
  const value = record[field]
  if (!isPositiveInteger(value)) {
    issues.push(declIssue('invalid-decl', `${parentPath}.${field} 必须是正整数`, `${parentPath}.${field}`))
    return undefined
  }
  return value
}

function endpointOriginProblem(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length === 0) return 'origin 必须是非空字符串'
  if (!value.startsWith('https://')) return 'origin 必须以 https:// 开头'
  const authority = value.slice('https://'.length)
  if (authority.length === 0) return 'origin 必须包含主机'
  if (authority.startsWith(':')) return 'origin 缺少主机'
  if (authority.includes('@')) return 'origin 不得包含用户信息'
  if (/[/\\?#\s]/.test(authority)) return 'origin 只能是协议 + 主机（不得含路径、查询、片段或空白）'
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    return `origin 不是合法 URL：${value}`
  }
  if (parsed.protocol !== 'https:' || parsed.hostname === '' || parsed.hostname.includes('*')) {
    return `origin 不是合法 https origin：${value}`
  }
  if (
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.pathname !== '/' ||
    parsed.search !== '' ||
    parsed.hash !== ''
  ) {
    return 'origin 只能是协议 + 主机（不得含路径、查询、片段或用户信息）'
  }
  return undefined
}

function pathTemplateProblemOf(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length === 0) return 'pathTemplate 必须是非空字符串'
  if (!value.startsWith('/')) return 'pathTemplate 必须以 / 开头'
  if (value.startsWith('//')) return 'pathTemplate 不得包含主机（禁止以 // 开头）'
  if (value.includes('://') || value.includes('\\')) return 'pathTemplate 不得包含协议、主机或反斜杠'
  if (value.includes('..')) return 'pathTemplate 不得包含 ..'
  if (/[?#\s]/.test(value)) return 'pathTemplate 只接受路径，不得包含查询、片段或空白'
  return undefined
}

function scriptEntryProblemOf(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length === 0) return 'entry 必须是非空字符串'
  if (!value.startsWith('./')) return 'entry 必须以 ./ 开头'
  if (value.length <= 2) return 'entry 必须指向包内文件'
  if (value.includes('\\') || value.split('/').includes('..')) return 'entry 不得逃出包目录'
  return undefined
}

function parseUses(uses: string): { prefix: string; target: string } | undefined {
  const match = USES_PATTERN.exec(uses)
  if (match === null) return undefined
  const prefix = match[1]
  const target = match[2]
  if (prefix === undefined || target === undefined) return undefined
  if (prefix.trim().length === 0 || target.trim().length === 0) return undefined
  return { prefix, target }
}

function declIssue(code: DeclIssueCode, message: string, path?: string): DeclIssue {
  return path === undefined ? { code, message } : { code, message, path }
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.trim().length === 0) return undefined
  return value
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

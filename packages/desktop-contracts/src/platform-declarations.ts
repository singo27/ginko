/**
 * 平台包端点声明契约（v0.6.0）：仅保留 `endpoints.yaml` 的 `EndpointDecl` 纯类型与运行期校验。
 *
 * 已清退死的 `ScriptManifest` / `ToolDecl` / `tools.yaml` / `tool-derivation.ts`；
 * 本模块零 `node:` / `electron` / `vue` / 第三方运行时依赖。
 */

import type {
  JsonSchema,
  JsonSchemaObjectProperty,
  JsonSchemaPrimitiveType,
  JsonSchemaProperty,
} from './capability-spec'

/** 端点方法闭集。 */
export const ENDPOINT_METHODS = ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'HEAD'] as const
export type EndpointMethod = (typeof ENDPOINT_METHODS)[number]

/** 端点效果闭集：只读原语只可调 `read`，写端点由写闸门拦截保护。 */
export const ENDPOINT_EFFECTS = ['read', 'write'] as const
export type EndpointEffect = (typeof ENDPOINT_EFFECTS)[number]

/** 响应回传方式闭集。 */
export const ENDPOINT_RESPONSE_KINDS = ['json', 'text', 'base64', 'hostFetch'] as const
export type EndpointResponseKind = (typeof ENDPOINT_RESPONSE_KINDS)[number]

/** 请求体编码闭集：仅非 GET/HEAD 有意义。 */
export const ENDPOINT_BODY_ENCODINGS = ['form', 'json'] as const
export type EndpointBodyEncoding = (typeof ENDPOINT_BODY_ENCODINGS)[number]

/** 端点页内签名传输通道闭集（默认 `fetch`，可选 `xhr`）。 */
export const ENDPOINT_TRANSPORTS = ['fetch', 'xhr'] as const
export type EndpointTransport = (typeof ENDPOINT_TRANSPORTS)[number]

/** `effect: read` 允许的方法闭集：写方法必须声明 `effect: write`。 */
export const READ_ENDPOINT_METHODS = ['GET', 'HEAD', 'POST'] as const

/** CSRF token 来源闭集：`cookie` 由 main 读取，`meta` / `windowVar` 由页面或 main 注入。 */
export const CSRF_SOURCES = ['cookie', 'meta', 'windowVar'] as const
export type CsrfSource = (typeof CSRF_SOURCES)[number]

/** 声明问题码闭集。 */
export type DeclIssueCode = 'invalid-decl'

/** 一条可诊断的声明问题；`path` 在能定位到字段时给出。 */
export type DeclIssue = {
  code: DeclIssueCode
  message: string
  path?: string
}

/** 单条声明校验结果：成功返回归一化副本，失败返回全部问题。 */
export type DeclValidationResult<T> = { ok: true; decl: T } | { ok: false; issues: DeclIssue[] }

/** 端点 CSRF 声明：明文只进请求头，不进日志 / 审计。 */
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

/** 写端点 WebSocket 升级拦截策略闭集。 */
export const ENDPOINT_GATE_WS_POLICIES = ['allow', 'confirm', 'deny'] as const
export type EndpointGateWsPolicy = (typeof ENDPOINT_GATE_WS_POLICIES)[number]

/** 端点闸门声明：`capability` 由 loader 交叉校验为 `endpoint:<pkg>.<endpointId>`。 */
export type EndpointGateDecl = {
  capability: string
  redact?: readonly string[]
  wsPolicy?: EndpointGateWsPolicy
}

/** 端点请求体编码声明（仅非 GET/HEAD 有意义）。 */
export type EndpointBodyDecl = {
  encoding: EndpointBodyEncoding
}

/** `match.query` 收窄声明。 */
export type EndpointMatchQueryDecl = {
  required?: readonly string[]
  allowExtra?: boolean
}

/** 端点命中收窄声明。 */
export type EndpointMatchDecl = {
  query?: EndpointMatchQueryDecl
  contentTypes?: readonly string[]
  resourceTypes?: readonly string[]
}

/** 写端点幂等键声明。 */
export type EndpointIdempotencyDecl = {
  header: string
}

/** 一个端点声明（`endpoints.yaml` 的一条）。 */
export type EndpointDecl = {
  id: string
  method: EndpointMethod
  origin: string
  pathTemplate: string
  effect: EndpointEffect
  params?: JsonSchema
  body?: EndpointBodyDecl
  match?: EndpointMatchDecl
  idempotency?: EndpointIdempotencyDecl
  csrf?: CsrfDecl
  transport?: EndpointTransport
  headers?: Readonly<Record<string, string>>
  response: EndpointResponseDecl
  gate?: EndpointGateDecl
}

const ENDPOINT_METHOD_SET: ReadonlySet<string> = new Set<string>(ENDPOINT_METHODS)
const ENDPOINT_EFFECT_SET: ReadonlySet<string> = new Set<string>(ENDPOINT_EFFECTS)
const ENDPOINT_RESPONSE_KIND_SET: ReadonlySet<string> = new Set<string>(ENDPOINT_RESPONSE_KINDS)
const CSRF_SOURCE_SET: ReadonlySet<string> = new Set<string>(CSRF_SOURCES)
const ENDPOINT_BODY_ENCODING_SET: ReadonlySet<string> = new Set<string>(ENDPOINT_BODY_ENCODINGS)
const READ_ENDPOINT_METHOD_SET: ReadonlySet<string> = new Set<string>(READ_ENDPOINT_METHODS)
const PARAMS_ITEMS_TYPE_SET: ReadonlySet<string> = new Set<string>(['string', 'number', 'integer', 'boolean'])
const ENDPOINT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*(?:\.[A-Za-z0-9][A-Za-z0-9_-]*)+$/
const SCHEMA_REFERENCE_PREFIX = './schemas/'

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
const ENDPOINT_GATE_FIELDS: ReadonlySet<string> = new Set(['capability', 'redact', 'wsPolicy'])
const ENDPOINT_GATE_WS_POLICY_SET: ReadonlySet<string> = new Set<string>(ENDPOINT_GATE_WS_POLICIES)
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

/** 校验一条端点声明（未知字段 fail-closed）。 */
export function validateEndpointDecl(input: unknown): DeclValidationResult<EndpointDecl> {
  if (!isRecord(input)) {
    return { ok: false, issues: [declIssue('端点声明必须是对象')] }
  }

  const issues: DeclIssue[] = []
  rejectUnknownFields(input, ENDPOINT_FIELDS, '', issues)

  const id = nonEmptyString(input['id'])
  if (id === undefined) {
    issues.push(declIssue('端点 id 必须是非空字符串', 'id'))
  } else if (!ENDPOINT_ID_PATTERN.test(id)) {
    issues.push(declIssue(`端点 id 必须形如 <platform>.<name>：${id}`, 'id'))
  }

  let method: EndpointMethod | undefined
  const methodValue = input['method']
  if (typeof methodValue === 'string' && ENDPOINT_METHOD_SET.has(methodValue)) {
    method = methodValue as EndpointMethod
  } else {
    issues.push(declIssue(`method 必须是 ${ENDPOINT_METHODS.join(' / ')} 之一`, 'method'))
  }

  const originProblem = endpointOriginProblem(input['origin'])
  if (originProblem !== undefined) {
    issues.push(declIssue(originProblem, 'origin'))
  }
  const origin = typeof input['origin'] === 'string' ? input['origin'] : undefined

  const pathTemplateProblem = pathTemplateProblemOf(input['pathTemplate'])
  if (pathTemplateProblem !== undefined) {
    issues.push(declIssue(pathTemplateProblem, 'pathTemplate'))
  }
  const pathTemplate = typeof input['pathTemplate'] === 'string' ? input['pathTemplate'] : undefined

  let effect: EndpointEffect | undefined
  const effectValue = input['effect']
  if (typeof effectValue === 'string' && ENDPOINT_EFFECT_SET.has(effectValue)) {
    effect = effectValue as EndpointEffect
  } else {
    issues.push(declIssue("effect 必须是 'read' 或 'write'", 'effect'))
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
      issues.push(declIssue("transport 必须是 'fetch' 或 'xhr'", 'transport'))
    }
  }

  let headers: Readonly<Record<string, string>> | undefined
  if (input['headers'] !== undefined) {
    if (!isRecord(input['headers'])) {
      issues.push(declIssue('headers 必须是字符串键值对象', 'headers'))
    } else {
      const forbidden = new Set(['cookie', 'set-cookie', 'authorization', 'host', 'origin'])
      const clean: Record<string, string> = {}
      for (const [key, value] of Object.entries(input['headers'])) {
        if (/[\r\n\0]/.test(key)) {
          issues.push(declIssue(`headers 键不得包含换行或控制字符：${key}`, `headers.${key}`))
          continue
        }
        const trimmedKey = key.trim()
        const lower = trimmedKey.toLowerCase()
        if (lower === '' || forbidden.has(lower)) {
          issues.push(declIssue(`headers 禁止声明敏感或受控请求头：${key}`, `headers.${key}`))
          continue
        }
        if (!/^[!#$%&'*+\-.^_`|~0-9a-zA-Z]+$/.test(trimmedKey)) {
          issues.push(declIssue(`headers 键包含非法字符：${key}`, `headers.${key}`))
          continue
        }
        if (typeof value !== 'string' || value.trim() === '') {
          issues.push(declIssue(`headers.${key} 必须是非空字符串`, `headers.${key}`))
          continue
        }
        if (/[\r\n\0]/.test(value)) {
          issues.push(declIssue(`headers.${key} 不得包含 CR/LF 或 NUL 字符`, `headers.${key}`))
          continue
        }
        clean[trimmedKey] = value.trim()
      }
      if (Object.keys(clean).length > 0) headers = clean
    }
  }

  if (method !== undefined) {
    if (body !== undefined && (method === 'GET' || method === 'HEAD')) {
      issues.push(declIssue(`method 为 ${method} 时不得声明 body`, 'body'))
    }
    if (effect === 'read' && !READ_ENDPOINT_METHOD_SET.has(method)) {
      issues.push(
        declIssue(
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
    return { ok: false, issues: [declIssue('端点声明字段不完整')] }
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

function parseEndpointResponse(value: unknown, issues: DeclIssue[]): EndpointResponseDecl | undefined {
  if (!isRecord(value)) {
    issues.push(declIssue('response 必须是对象', 'response'))
    return undefined
  }
  rejectUnknownFields(value, ENDPOINT_RESPONSE_FIELDS, 'response', issues)

  let kind: EndpointResponseKind | undefined
  const kindValue = value['kind']
  if (typeof kindValue === 'string' && ENDPOINT_RESPONSE_KIND_SET.has(kindValue)) {
    kind = kindValue as EndpointResponseKind
  } else {
    issues.push(declIssue(`response.kind 必须是 ${ENDPOINT_RESPONSE_KINDS.join(' / ')} 之一`, 'response.kind'))
  }

  let maxBytes: number | undefined
  const maxBytesValue = value['maxBytes']
  if (isPositiveInteger(maxBytesValue)) {
    maxBytes = maxBytesValue
  } else {
    issues.push(declIssue('response.maxBytes 必须是正整数', 'response.maxBytes'))
  }

  const schemaValue = value['schema']
  let schema: string | undefined
  const schemaDeclared = schemaValue !== undefined
  if (schemaDeclared) {
    const parsed = nonEmptyString(schemaValue)
    const schemaProblem =
      parsed === undefined ? 'response.schema 若声明必须是非空字符串' : schemaReferenceProblem(parsed)
    if (schemaProblem !== undefined) {
      issues.push(declIssue(schemaProblem, 'response.schema'))
    } else {
      schema = parsed
    }
  }

  if (kind === 'json' || kind === 'text') {
    if (!schemaDeclared) {
      issues.push(declIssue(`response.kind 为 ${kind} 时必须声明 schema`, 'response.schema'))
    }
  } else if (kind === 'base64' || kind === 'hostFetch') {
    if (schemaDeclared) {
      issues.push(declIssue(`response.kind 为 ${kind} 时不得声明 schema`, 'response.schema'))
    }
  }

  if (kind === undefined || maxBytes === undefined) return undefined
  return { kind, ...(schema === undefined ? {} : { schema }), maxBytes }
}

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
    issues.push(declIssue('body 必须是对象', 'body'))
    return undefined
  }
  rejectUnknownFields(value, ENDPOINT_BODY_FIELDS, 'body', issues)

  const encodingValue = value['encoding']
  if (typeof encodingValue !== 'string' || !ENDPOINT_BODY_ENCODING_SET.has(encodingValue)) {
    issues.push(declIssue(`body.encoding 必须是 ${ENDPOINT_BODY_ENCODINGS.join(' / ')} 之一`, 'body.encoding'))
    return undefined
  }
  return { encoding: encodingValue as EndpointBodyEncoding }
}

function parseEndpointMatch(value: unknown, issues: DeclIssue[]): EndpointMatchDecl | undefined {
  if (!isRecord(value)) {
    issues.push(declIssue('match 必须是对象', 'match'))
    return undefined
  }
  const before = issues.length
  rejectUnknownFields(value, ENDPOINT_MATCH_FIELDS, 'match', issues)

  const query = value['query'] !== undefined ? parseEndpointMatchQuery(value['query'], issues) : undefined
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
    issues.push(declIssue('match.query 必须是对象', 'match.query'))
    return undefined
  }
  rejectUnknownFields(value, ENDPOINT_MATCH_QUERY_FIELDS, 'match.query', issues)
  const required = readOptionalStringList(value['required'], 'match.query.required', issues)
  let allowExtra: boolean | undefined
  if (value['allowExtra'] !== undefined) {
    if (typeof value['allowExtra'] === 'boolean') allowExtra = value['allowExtra']
    else issues.push(declIssue('match.query.allowExtra 必须是布尔值', 'match.query.allowExtra'))
  }
  return {
    ...(required === undefined ? {} : { required }),
    ...(allowExtra === undefined ? {} : { allowExtra }),
  }
}

function parseEndpointIdempotency(value: unknown, issues: DeclIssue[]): EndpointIdempotencyDecl | undefined {
  if (!isRecord(value)) {
    issues.push(declIssue('idempotency 必须是对象', 'idempotency'))
    return undefined
  }
  rejectUnknownFields(value, ENDPOINT_IDEMPOTENCY_FIELDS, 'idempotency', issues)
  const header = nonEmptyString(value['header'])
  if (header === undefined) {
    issues.push(declIssue('idempotency.header 必须是非空字符串', 'idempotency.header'))
    return undefined
  }
  return { header }
}

function parseEndpointParams(value: unknown, issues: DeclIssue[]): JsonSchema | undefined {
  if (!isRecord(value)) {
    issues.push(declIssue('params 必须是 JSON Schema 对象', 'params'))
    return undefined
  }
  rejectUnknownFields(value, PARAMS_SCHEMA_FIELDS, 'params', issues)

  if (value['type'] !== 'object') issues.push(declIssue("params.type 必须为 'object'", 'params.type'))
  if (value['additionalProperties'] !== false) {
    issues.push(declIssue('params.additionalProperties 必须为 false', 'params.additionalProperties'))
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
    issues.push(declIssue(`${path} 必须是对象`, path))
    return undefined
  }

  const entries: [string, JsonSchemaProperty | JsonSchemaObjectProperty][] = []
  let invalid = false
  for (const [name, raw] of Object.entries(value)) {
    if (name.trim().length === 0) {
      issues.push(declIssue(`${path} 的属性名必须非空`, path))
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
    issues.push(declIssue(`${path} 必须是对象`, path))
    return undefined
  }
  rejectUnknownFields(value, PARAMS_PROPERTY_FIELDS, path, issues)

  const typeValue = value['type']
  if (typeof typeValue !== 'string' || !PARAMS_SCHEMA_TYPES.has(typeValue)) {
    issues.push(declIssue(`${path}.type 必须是 ${[...PARAMS_SCHEMA_TYPES].join(' / ')} 之一`, `${path}.type`))
    return undefined
  }

  if (typeValue === 'object') {
    if (!allowObjectNesting) {
      issues.push(declIssue(`${path} 只允许一层嵌套 object`, path))
      return undefined
    }
    const properties = parseParamsProperties(value['properties'], `${path}.properties`, issues, false)
    const required = parseRequiredNames(value['required'], `${path}.required`, properties, issues)
    if (value['additionalProperties'] !== false) {
      issues.push(declIssue(`${path}.additionalProperties 必须为 false`, `${path}.additionalProperties`))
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
      issues.push(declIssue(`${path} 非 object 属性不得声明 ${forbidden}`, `${path}.${forbidden}`))
    }
  }

  const description = optionalDescription(value['description'], path, issues)
  const enumValues = readOptionalEnum(value['enum'], `${path}.enum`, issues)
  const items = parseOptionalParamsItems(value['items'], `${path}.items`, issues)
  const minimum = optionalFiniteNumber(value['minimum'], `${path}.minimum`, issues)
  const maximum = optionalFiniteNumber(value['maximum'], `${path}.maximum`, issues)
  const defaultValue = readOptionalDefault(value['default'], `${path}.default`, issues)

  if (minimum !== undefined && maximum !== undefined && minimum > maximum) {
    issues.push(declIssue(`${path}.minimum（${minimum}）不能大于 ${path}.maximum（${maximum}）`, `${path}.minimum`))
  }

  if (defaultValue !== undefined) {
    const typeMatches =
      (typeValue === 'string' && typeof defaultValue === 'string') ||
      (typeValue === 'number' && typeof defaultValue === 'number') ||
      (typeValue === 'integer' && typeof defaultValue === 'number' && Number.isInteger(defaultValue)) ||
      (typeValue === 'boolean' && typeof defaultValue === 'boolean')
    if (!typeMatches) {
      issues.push(declIssue(`${path}.default 类型与声明类型 ${typeValue} 不一致`, `${path}.default`))
    } else if (typeof defaultValue === 'number') {
      if (minimum !== undefined && defaultValue < minimum) {
        issues.push(declIssue(`${path}.default（${defaultValue}）小于 minimum（${minimum}）`, `${path}.default`))
      }
      if (maximum !== undefined && defaultValue > maximum) {
        issues.push(declIssue(`${path}.default（${defaultValue}）大于 maximum（${maximum}）`, `${path}.default`))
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
    issues.push(declIssue(`${path} 必须是字符串数组`, path))
    return undefined
  }
  const names: string[] = []
  let invalid = false
  for (const [index, item] of value.entries()) {
    const parsed = nonEmptyString(item)
    if (parsed === undefined) {
      issues.push(declIssue(`${path}[${index}] 必须是非空字符串`, `${path}[${index}]`))
      invalid = true
    } else if (!names.includes(parsed)) {
      names.push(parsed)
    }
  }
  if (invalid) return undefined
  if (properties !== undefined) {
    const missing = names.filter((name) => !Object.hasOwn(properties, name))
    if (missing.length > 0) {
      issues.push(declIssue(`${path} 不得包含未声明的属性：${missing.join(', ')}`, path))
      return undefined
    }
  }
  return names
}

function optionalDescription(value: unknown, path: string, issues: DeclIssue[]): string | undefined {
  if (value === undefined) return undefined
  const parsed = nonEmptyString(value)
  if (parsed === undefined) issues.push(declIssue(`${path}.description 必须是非空字符串`, `${path}.description`))
  return parsed
}

function readOptionalEnum(value: unknown, path: string, issues: DeclIssue[]): Array<string | number> | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.length === 0) {
    issues.push(declIssue(`${path} 必须是非空标量数组`, path))
    return undefined
  }
  const items: Array<string | number> = []
  let invalid = false
  for (const [index, item] of value.entries()) {
    if (typeof item === 'string' || (typeof item === 'number' && Number.isFinite(item))) items.push(item)
    else {
      issues.push(declIssue(`${path}[${index}] 必须是字符串或有限数字`, `${path}[${index}]`))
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
    issues.push(declIssue(`${path} 必须是对象`, path))
    return undefined
  }
  rejectUnknownFields(value, new Set(['type', 'description']), path, issues)
  const typeValue = value['type']
  if (typeof typeValue !== 'string' || !PARAMS_ITEMS_TYPE_SET.has(typeValue)) {
    issues.push(declIssue(`${path}.type 必须是 string / number / integer / boolean 之一`, `${path}.type`))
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
  issues.push(declIssue(`${path} 必须是有限数字`, path))
  return undefined
}

function readOptionalDefault(value: unknown, path: string, issues: DeclIssue[]): string | number | boolean | undefined {
  if (value === undefined) return undefined
  if (typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number' && Number.isFinite(value)) return value
  issues.push(declIssue(`${path} 必须是字符串 / 数字 / 布尔值`, path))
  return undefined
}

function parseCsrfDecl(value: unknown, issues: DeclIssue[]): CsrfDecl | undefined {
  if (!isRecord(value)) {
    issues.push(declIssue('csrf 必须是对象', 'csrf'))
    return undefined
  }
  rejectUnknownFields(value, ENDPOINT_CSRF_FIELDS, 'csrf', issues)

  let source: CsrfSource | undefined
  const sourceValue = value['source']
  if (typeof sourceValue === 'string' && CSRF_SOURCE_SET.has(sourceValue)) {
    source = sourceValue as CsrfSource
  } else {
    issues.push(declIssue(`csrf.source 必须是 ${CSRF_SOURCES.join(' / ')} 之一`, 'csrf.source'))
  }

  const name = nonEmptyString(value['name'])
  if (name === undefined) issues.push(declIssue('csrf.name 必须是非空字符串', 'csrf.name'))

  let header: string | undefined
  if (value['header'] !== undefined) {
    const parsed = nonEmptyString(value['header'])
    if (parsed === undefined) issues.push(declIssue('csrf.header 若声明必须是非空字符串', 'csrf.header'))
    else header = parsed
  }

  if (source === undefined || name === undefined) return undefined
  return { source, name, ...(header === undefined ? {} : { header }) }
}

function parseEndpointGate(value: unknown, issues: DeclIssue[]): EndpointGateDecl | undefined {
  if (!isRecord(value)) {
    issues.push(declIssue('gate 必须是对象', 'gate'))
    return undefined
  }
  rejectUnknownFields(value, ENDPOINT_GATE_FIELDS, 'gate', issues)

  const capability = nonEmptyString(value['capability'])
  if (capability === undefined) issues.push(declIssue('gate.capability 必须是非空字符串', 'gate.capability'))

  let redact: string[] | undefined
  if (value['redact'] !== undefined) {
    if (!Array.isArray(value['redact'])) {
      issues.push(declIssue('gate.redact 必须是字符串数组', 'gate.redact'))
    } else {
      const collected: string[] = []
      let invalid = false
      for (const [index, field] of value['redact'].entries()) {
        const parsed = nonEmptyString(field)
        if (parsed === undefined) {
          issues.push(declIssue(`gate.redact[${index}] 必须是非空字符串`, `gate.redact[${index}]`))
          invalid = true
        } else {
          collected.push(parsed)
        }
      }
      if (!invalid) redact = collected
    }
  }

  let wsPolicy: EndpointGateWsPolicy | undefined
  if (value['wsPolicy'] !== undefined) {
    const rawWsPolicy = value['wsPolicy']
    if (typeof rawWsPolicy === 'string' && ENDPOINT_GATE_WS_POLICY_SET.has(rawWsPolicy)) {
      wsPolicy = rawWsPolicy as EndpointGateWsPolicy
    } else {
      issues.push(declIssue(`gate.wsPolicy 必须是 ${ENDPOINT_GATE_WS_POLICIES.join(' / ')} 之一`, 'gate.wsPolicy'))
    }
  }

  if (capability === undefined) return undefined
  return {
    capability,
    ...(redact === undefined ? {} : { redact }),
    ...(wsPolicy === undefined ? {} : { wsPolicy }),
  }
}

function rejectUnknownFields(
  value: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  parentPath: string,
  issues: DeclIssue[],
): void {
  for (const key of Object.keys(value)) {
    if (allowed.has(key)) continue
    const path = parentPath === '' ? key : `${parentPath}.${key}`
    issues.push(declIssue(`未知字段 ${path}（声明不接受白名单外字段）`, path))
  }
}

function readOptionalStringList(value: unknown, path: string, issues: DeclIssue[]): string[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) {
    issues.push(declIssue(`${path} 必须是字符串数组`, path))
    return undefined
  }
  const items: string[] = []
  let invalid = false
  for (const [index, item] of value.entries()) {
    const parsed = nonEmptyString(item)
    if (parsed === undefined) {
      issues.push(declIssue(`${path}[${index}] 必须是非空字符串`, `${path}[${index}]`))
      invalid = true
    } else if (!items.includes(parsed)) {
      items.push(parsed)
    }
  }
  return invalid ? undefined : items
}

function endpointOriginProblem(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length === 0) return 'origin 必须是非空字符串'
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    return `origin 不是合法 URL：${value}`
  }
  const isLocalhost = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1'
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLocalhost)) {
    return 'origin 必须以 https:// 开头（本机回环 http://localhost 例外）'
  }
  if (
    parsed.hostname === '' ||
    parsed.hostname.includes('*') ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.pathname !== '/' ||
    parsed.search !== '' ||
    parsed.hash !== '' ||
    parsed.origin !== value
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

function declIssue(message: string, path?: string): DeclIssue {
  return path === undefined ? { code: 'invalid-decl', message } : { code: 'invalid-decl', message, path }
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

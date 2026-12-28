/**
 * 基于标准 `ajv` 的预编译 JSON Schema 校验器（注册期严格 fail-closed）。
 *
 * 安全纪律：
 * - 编译前先按关键字白名单做全树静态检查：任何未受支持的关键字（如 `$ref`、`if`/`then`/`else`、
 *   `not`、`patternProperties`、`dependencies`、`format` 等）以及非法约束值类型（如非数字 `maxLength`、
 *   `multipleOf <= 0`、非字符串 `required` 项等）在注册/编译期立即抛 `INVALID_INPUT`（fail-closed）；
 * - 底层由 `ajv` 预编译（`WeakMap` 缓存），完整遵循标准 JSON Schema 语义：
 *   - 正确求值 `nullable: true` 与组合子（`oneOf`/`anyOf`/`allOf`），绝不因 `nullable: true` 跳过组合子；
 *   - 支持无顶层 `type` 仅通过 `oneOf`/`anyOf`/`enum`/`const` 声明 `null` 的子 Schema；
 *   - 绝不对未声明 `nullable: true` / `type: [..., 'null']` 的可选对象字段放行 `null`。
 */
import Ajv, { type ErrorObject, type ValidateFunction } from 'ajv'
import { GinkoError } from '@ginko/browser-core'
import type { JsonSchema } from '@ginko/desktop-contracts'

const PRIMITIVE_TYPES = new Set(['string', 'number', 'integer', 'boolean', 'array', 'object', 'null'])

const SUPPORTED_KEYWORDS = new Set([
  // 元数据（无校验语义）
  '$schema',
  '$id',
  'title',
  'description',
  'default',
  'examples',
  // 类型与枚举
  'type',
  'nullable',
  'enum',
  'const',
  // 数值约束
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'multipleOf',
  // 字符串约束
  'minLength',
  'maxLength',
  'pattern',
  // 数组约束
  'items',
  'minItems',
  'maxItems',
  'uniqueItems',
  // 对象约束
  'properties',
  'required',
  'additionalProperties',
  // 组合子
  'oneOf',
  'anyOf',
  'allOf',
])

const MAX_PATTERN_LENGTH = 512
/** 检测常见灾难回溯嵌套量词（如 `(a+)+`、`(.+)*`），防止不可信动态插件 Schema 造成 ReDoS。 */
const NESTED_QUANTIFIER_RE = /\((?:[^()\\]|\\.)*[+*](?:[^()\\]|\\.)*\)[+*{]/

/** 允许的 JSON Schema 标准元 Schema URI（统一去尾部 `#` 比较；已由关键字白名单保证子集语义一致）。 */
const SUPPORTED_META_SCHEMA_URIS = new Set([
  'http://json-schema.org/draft-07/schema',
  'https://json-schema.org/draft-07/schema',
  'http://json-schema.org/draft/2019-09/schema',
  'https://json-schema.org/draft/2019-09/schema',
  'http://json-schema.org/draft/2020-12/schema',
  'https://json-schema.org/draft/2020-12/schema',
])

type RawSchema = Record<string, unknown>

type CompiledEntry = {
  readonly validate: ValidateFunction
  readonly schema: RawSchema
}

const ajvInstance = new Ajv({
  strict: true,
  strictRequired: false,
  strictTypes: false,
  allowUnionTypes: true,
  ownProperties: true,
  allErrors: true,
  validateSchema: true,
  useDefaults: false,
  coerceTypes: false,
})

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function actualTypeOf(value: unknown): string {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  return typeof value
}

function assertFiniteNumber(raw: RawSchema, key: string, location: string): void {
  const val = raw[key]
  if (val === undefined) return
  if (typeof val !== 'number' || !Number.isFinite(val)) {
    throw new GinkoError('INVALID_INPUT', `Schema 在 ${location || '<root>'} 的 ${key} 必须是有限数字`, {
      keyword: key,
      path: location,
    })
  }
}

function assertNonNegativeInteger(raw: RawSchema, key: string, location: string): void {
  const val = raw[key]
  if (val === undefined) return
  if (typeof val !== 'number' || !Number.isInteger(val) || val < 0) {
    throw new GinkoError('INVALID_INPUT', `Schema 在 ${location || '<root>'} 的 ${key} 必须是非负整数`, {
      keyword: key,
      path: location,
    })
  }
}

function assertBooleanKeyword(raw: RawSchema, key: string, location: string): void {
  const val = raw[key]
  if (val === undefined) return
  if (typeof val !== 'boolean') {
    throw new GinkoError('INVALID_INPUT', `Schema 在 ${location || '<root>'} 的 ${key} 必须是布尔值`, {
      keyword: key,
      path: location,
    })
  }
}

/**
 * 编译前全树白名单校验 + 生成供 Ajv 编译的安全副本：
 * - 任何不在 `SUPPORTED_KEYWORDS` 的关键字一律 fail-closed 抛 `INVALID_INPUT`；
 * - 所有约束关键字的值类型严格校验（杜绝静默忽略错误约束）；
 * - 遇到 `nullable: true` 且未声明 `type` 的子 Schema 时，剥离冗余 `nullable`（无 `type` 时标准 JSON Schema 本就允许 `null` 并交由组合子/枚举/常量求值，同时满足 Ajv strict 规范）。
 */
function prepareSchemaForAjv(raw: unknown, location: string, isRoot: boolean): RawSchema {
  if (!isPlainObject(raw)) {
    throw new GinkoError('INVALID_INPUT', `Schema 在 ${location || '<root>'} 必须是对象`, { path: location })
  }
  for (const key of Object.keys(raw)) {
    if (!SUPPORTED_KEYWORDS.has(key)) {
      throw new GinkoError('INVALID_INPUT', `Schema 在 ${location || '<root>'} 使用了未受支持的关键字：${key}`, {
        keyword: key,
        path: location,
      })
    }
  }

  let allowedTypes: readonly string[] | null = null
  if (raw.type !== undefined) {
    if (typeof raw.type === 'string') {
      if (!PRIMITIVE_TYPES.has(raw.type)) {
        throw new GinkoError('INVALID_INPUT', `Schema 在 ${location || '<root>'} 声明了未知类型：${raw.type}`, {
          path: location,
        })
      }
      allowedTypes = [raw.type]
    } else if (Array.isArray(raw.type) && raw.type.length > 0) {
      const types: string[] = []
      for (const item of raw.type) {
        if (typeof item !== 'string' || !PRIMITIVE_TYPES.has(item)) {
          throw new GinkoError('INVALID_INPUT', `Schema 在 ${location || '<root>'} 声明了未知类型数组项`, {
            path: location,
          })
        }
        types.push(item)
      }
      allowedTypes = types
    } else {
      throw new GinkoError('INVALID_INPUT', `Schema 在 ${location || '<root>'} 的 type 非法`, { path: location })
    }
  }
  if (isRoot && (allowedTypes === null || allowedTypes.length !== 1 || allowedTypes[0] !== 'object')) {
    throw new GinkoError('INVALID_INPUT', 'inputSchema.type 必须是 object')
  }

  if (raw.$schema !== undefined) {
    if (typeof raw.$schema !== 'string' || raw.$schema.trim() === '') {
      throw new GinkoError('INVALID_INPUT', `Schema 在 ${location || '<root>'} 的 $schema 必须是非空字符串`, {
        keyword: '$schema',
        path: location,
      })
    }
    const normalizedMetaUri = raw.$schema.trim().replace(/#$/, '')
    if (!SUPPORTED_META_SCHEMA_URIS.has(normalizedMetaUri)) {
      throw new GinkoError(
        'INVALID_INPUT',
        `Schema 在 ${location || '<root>'} 声明了未受支持的 $schema 版本：${raw.$schema}`,
        { keyword: '$schema', path: location },
      )
    }
  }
  if (raw.$id !== undefined) {
    if (typeof raw.$id !== 'string' || raw.$id.trim() === '') {
      throw new GinkoError('INVALID_INPUT', `Schema 在 ${location || '<root>'} 的 $id 必须是非空字符串`, {
        keyword: '$id',
        path: location,
      })
    }
  }

  assertBooleanKeyword(raw, 'nullable', location)
  assertBooleanKeyword(raw, 'uniqueItems', location)

  if (raw.enum !== undefined) {
    if (!Array.isArray(raw.enum) || raw.enum.length === 0) {
      throw new GinkoError('INVALID_INPUT', `Schema 在 ${location || '<root>'} 的 enum 必须是非空数组`, {
        keyword: 'enum',
        path: location,
      })
    }
  }

  assertFiniteNumber(raw, 'minimum', location)
  assertFiniteNumber(raw, 'maximum', location)
  assertFiniteNumber(raw, 'exclusiveMinimum', location)
  assertFiniteNumber(raw, 'exclusiveMaximum', location)
  if (raw.multipleOf !== undefined) {
    if (typeof raw.multipleOf !== 'number' || !Number.isFinite(raw.multipleOf) || raw.multipleOf <= 0) {
      throw new GinkoError('INVALID_INPUT', `Schema 在 ${location || '<root>'} 的 multipleOf 必须是正数`, {
        keyword: 'multipleOf',
        path: location,
      })
    }
  }

  assertNonNegativeInteger(raw, 'minLength', location)
  assertNonNegativeInteger(raw, 'maxLength', location)
  if (raw.pattern !== undefined) {
    if (typeof raw.pattern !== 'string') {
      throw new GinkoError('INVALID_INPUT', `Schema 在 ${location || '<root>'} 的 pattern 必须是字符串`, {
        keyword: 'pattern',
        path: location,
      })
    }
    if (raw.pattern.length > MAX_PATTERN_LENGTH || NESTED_QUANTIFIER_RE.test(raw.pattern)) {
      throw new GinkoError('INVALID_INPUT', `Schema 在 ${location || '<root>'} 的 pattern 存在超长或潜在 ReDoS 风险`, {
        keyword: 'pattern',
        path: location,
      })
    }
    try {
      new RegExp(raw.pattern)
    } catch {
      throw new GinkoError('INVALID_INPUT', `Schema 在 ${location || '<root>'} 的 pattern 正则无效：${raw.pattern}`, {
        keyword: 'pattern',
        path: location,
      })
    }
  }

  assertNonNegativeInteger(raw, 'minItems', location)
  assertNonNegativeInteger(raw, 'maxItems', location)

  if (raw.required !== undefined) {
    if (!Array.isArray(raw.required) || raw.required.some((k) => typeof k !== 'string')) {
      throw new GinkoError('INVALID_INPUT', `Schema 在 ${location || '<root>'} 的 required 必须是字符串数组`, {
        keyword: 'required',
        path: location,
      })
    }
  }

  const out: RawSchema = {}
  for (const key of Object.keys(raw)) {
    const val = raw[key]
    if (val === undefined) continue
    // 全树关键字已由 SUPPORTED_KEYWORDS 严格验证且禁用 $ref：剥离 $schema/$id，
    // 防止 draft-2019-09 / draft-2020-12 元 URI 编译失败及同 $id 重复编译在单例 Ajv 冲突。
    if (key === '$schema' || key === '$id') continue
    if (key === 'properties') {
      if (!isPlainObject(val)) {
        throw new GinkoError('INVALID_INPUT', `Schema 在 ${location || '<root>'} 的 properties 必须是对象`, {
          keyword: 'properties',
          path: location,
        })
      }
      const nextProps: Record<string, RawSchema> = {}
      for (const propKey of Object.keys(val)) {
        const childPath = location === '' ? propKey : `${location}.${propKey}`
        nextProps[propKey] = prepareSchemaForAjv(val[propKey], childPath, false)
      }
      out.properties = nextProps
      continue
    }
    if (key === 'items') {
      out.items = prepareSchemaForAjv(val, `${location || '<root>'}[]`, false)
      continue
    }
    if (key === 'additionalProperties') {
      if (typeof val === 'boolean') {
        out.additionalProperties = val
      } else if (isPlainObject(val)) {
        out.additionalProperties = prepareSchemaForAjv(val, `${location || '<root>'}.<additional>`, false)
      } else {
        throw new GinkoError('INVALID_INPUT', `Schema 在 ${location || '<root>'} 的 additionalProperties 非法`, {
          keyword: 'additionalProperties',
          path: location,
        })
      }
      continue
    }
    if (key === 'oneOf' || key === 'anyOf' || key === 'allOf') {
      if (!Array.isArray(val) || val.length === 0) {
        throw new GinkoError('INVALID_INPUT', `Schema 在 ${location || '<root>'} 的 ${key} 必须是非空数组`, {
          keyword: key,
          path: location,
        })
      }
      out[key] = val.map((branch, idx) => prepareSchemaForAjv(branch, `${location || '<root>'}.${key}[${idx}]`, false))
      continue
    }
    out[key] = val
  }

  // 当声明 `nullable: true` 时：
  // - 仅有 `type` 且无组合子/enum/const 时，转为标准 `type: [..., 'null']`；
  // - 含组合子（oneOf/anyOf/allOf）、缺 `type` 或带 `enum`/`const` 时，转为 `{ anyOf: [{ type: 'null' }, rest] }`，
  //   既放行 null 又确保非 null 值严格求值全部组合子与约束。
  const hasCombinator = out.oneOf !== undefined || out.anyOf !== undefined || out.allOf !== undefined
  if (out.nullable === true) {
    delete out.nullable
    if (allowedTypes !== null && !hasCombinator && out.enum === undefined && out.const === undefined) {
      out.type = allowedTypes.includes('null') ? [...allowedTypes] : [...allowedTypes, 'null']
    } else {
      return { anyOf: [{ type: 'null' }, out] }
    }
  } else if (out.nullable === false) {
    delete out.nullable
  }

  return out
}

/** 将 Ajv 的 JSON Pointer `instancePath`（如 `/ast/adAccounts/0/tags/1`）转为人类可读点/下标路径。 */
function formatInstancePath(instancePath: string): string {
  if (instancePath === '') return ''
  const segments = instancePath
    .slice(1)
    .split('/')
    .map((seg) => seg.replace(/~1/g, '/').replace(/~0/g, '~'))
  let out = ''
  for (const seg of segments) {
    if (/^\d+$/.test(seg)) {
      out += `[${seg}]`
    } else if (out === '') {
      out = seg
    } else {
      out += `.${seg}`
    }
  }
  return out
}

function readAtInstancePath(root: unknown, instancePath: string): unknown {
  if (instancePath === '') return root
  const segments = instancePath
    .slice(1)
    .split('/')
    .map((seg) => seg.replace(/~1/g, '/').replace(/~0/g, '~'))
  let cursor: unknown = root
  for (const seg of segments) {
    if (cursor === null || typeof cursor !== 'object') return undefined
    cursor = (cursor as Record<string, unknown>)[seg]
  }
  return cursor
}

function pickPrimaryError(errors: readonly ErrorObject[]): ErrorObject {
  // 保持「未声明字段」与「缺必填字段」报错优先级稳定，避免被内层分支错误掩盖
  for (const err of errors) {
    if (err.keyword === 'additionalProperties') return err
  }
  for (const err of errors) {
    if (err.keyword === 'required') return err
  }
  // 优先返回非组合子外层摘要或首个精确错误
  for (const err of errors) {
    if (err.keyword === 'oneOf' || err.keyword === 'anyOf') return err
  }
  return errors[0]!
}

function throwFormattedAjvError(errors: readonly ErrorObject[], data: unknown): never {
  const err = pickPrimaryError(errors)
  const basePath = formatInstancePath(err.instancePath)
  const prefix = basePath === '' ? '' : `${basePath}.`
  const params = err.params as Record<string, unknown>

  switch (err.keyword) {
    case 'additionalProperties': {
      const prop = String(params.additionalProperty ?? '')
      const fullPath = `${prefix}${prop}`
      throw new GinkoError('INVALID_INPUT', `未声明字段：${fullPath}`, { path: fullPath })
    }
    case 'required': {
      const prop = String(params.missingProperty ?? '')
      const fullPath = `${prefix}${prop}`
      throw new GinkoError('INVALID_INPUT', `缺少必填字段：${fullPath}`, { path: fullPath })
    }
    case 'type': {
      const actual = readAtInstancePath(data, err.instancePath)
      const actualType = actualTypeOf(actual)
      const expected = Array.isArray(params.type) ? params.type.join(' | ') : String(params.type ?? 'unknown')
      if (basePath === '') {
        throw new GinkoError('INVALID_INPUT', '入参必须是非数组对象', { path: '', expected, actualType })
      }
      throw new GinkoError('INVALID_INPUT', `字段 ${basePath} 类型应为 ${expected}，实际为 ${actualType}`, {
        path: basePath,
        expected,
        actualType,
      })
    }
    case 'enum':
      throw new GinkoError('INVALID_INPUT', `字段 ${basePath || '<root>'} 不在枚举范围内`, {
        path: basePath,
        enum: params.allowedValues,
      })
    case 'const':
      throw new GinkoError('INVALID_INPUT', `字段 ${basePath || '<root>'} 必须等于声明常量`, { path: basePath })
    case 'minimum':
      throw new GinkoError('INVALID_INPUT', `字段 ${basePath} 小于最小值 ${String(params.limit)}`, { path: basePath })
    case 'maximum':
      throw new GinkoError('INVALID_INPUT', `字段 ${basePath} 大于最大值 ${String(params.limit)}`, { path: basePath })
    case 'exclusiveMinimum':
      throw new GinkoError('INVALID_INPUT', `字段 ${basePath} 必须严格大于 ${String(params.limit)}`, {
        path: basePath,
      })
    case 'exclusiveMaximum':
      throw new GinkoError('INVALID_INPUT', `字段 ${basePath} 必须严格小于 ${String(params.limit)}`, {
        path: basePath,
      })
    case 'multipleOf':
      throw new GinkoError('INVALID_INPUT', `字段 ${basePath} 必须是 ${String(params.multipleOf)} 的倍数`, {
        path: basePath,
      })
    case 'minLength':
      throw new GinkoError('INVALID_INPUT', `字段 ${basePath} 长度不得小于 ${String(params.limit)}`, { path: basePath })
    case 'maxLength':
      throw new GinkoError('INVALID_INPUT', `字段 ${basePath} 长度不得大于 ${String(params.limit)}`, { path: basePath })
    case 'pattern':
      throw new GinkoError('INVALID_INPUT', `字段 ${basePath} 不符合格式要求`, { path: basePath })
    case 'minItems':
      throw new GinkoError('INVALID_INPUT', `字段 ${basePath} 元素个数不得少于 ${String(params.limit)}`, {
        path: basePath,
      })
    case 'maxItems':
      throw new GinkoError('INVALID_INPUT', `字段 ${basePath} 元素个数不得多于 ${String(params.limit)}`, {
        path: basePath,
      })
    case 'uniqueItems':
      throw new GinkoError('INVALID_INPUT', `字段 ${basePath} 存在重复数组元素`, { path: basePath })
    case 'oneOf':
      throw new GinkoError('INVALID_INPUT', `字段 ${basePath || '<root>'} 必须精确满足一个 oneOf 分支`, {
        path: basePath,
      })
    case 'anyOf':
      throw new GinkoError('INVALID_INPUT', `字段 ${basePath || '<root>'} 不满足任一 anyOf 约束`, { path: basePath })
    default:
      throw new GinkoError('INVALID_INPUT', `字段 ${basePath || '<root>'} 校验失败：${err.message ?? err.keyword}`, {
        path: basePath,
        keyword: err.keyword,
      })
  }
}

/**
 * 仅在 JS 调用方传入显式 `undefined` 的已声明可选字段时浅剥离该键（与 JSON 省略语义一致），
 * 绝不剥离未声明的未知键（确保 `additionalProperties: false` 依然拒绝 `{ extra: undefined }`）。
 * 正常无 `undefined` 值的热路径零拷贝直接返回原引用。
 */
function stripDeclaredUndefined(value: unknown, schema: RawSchema | undefined): unknown {
  if (schema === undefined) return value
  if (Array.isArray(value)) {
    const itemSchema = isPlainObject(schema.items) ? schema.items : undefined
    if (itemSchema === undefined) return value
    let mutated: unknown[] | null = null
    for (let i = 0; i < value.length; i += 1) {
      const next = stripDeclaredUndefined(value[i], itemSchema)
      if (next !== value[i]) {
        if (mutated === null) mutated = value.slice()
        mutated[i] = next
      }
    }
    return mutated ?? value
  }
  if (!isPlainObject(value)) return value
  const props = isPlainObject(schema.properties) ? (schema.properties as Record<string, RawSchema>) : undefined
  const addl = isPlainObject(schema.additionalProperties) ? (schema.additionalProperties as RawSchema) : undefined
  let mutated: Record<string, unknown> | null = null
  for (const key of Object.keys(value)) {
    const propVal = value[key]
    const childSchema = props !== undefined && Object.hasOwn(props, key) ? props[key] : addl
    if (propVal === undefined) {
      if (props !== undefined && Object.hasOwn(props, key)) {
        if (mutated === null) mutated = { ...value }
        delete mutated[key]
      }
      continue
    }
    if (childSchema !== undefined && typeof propVal === 'object' && propVal !== null) {
      const cleaned = stripDeclaredUndefined(propVal, childSchema)
      if (cleaned !== propVal) {
        if (mutated === null) mutated = { ...value }
        mutated[key] = cleaned
      }
    }
  }
  return mutated ?? value
}

const COMPILED_SCHEMAS = new WeakMap<object, CompiledEntry>()

function getCompiledEntry(schema: JsonSchema | Record<string, unknown>): CompiledEntry {
  let entry = COMPILED_SCHEMAS.get(schema)
  if (entry === undefined) {
    const normalized = prepareSchemaForAjv(schema, '', true)
    let validate: ValidateFunction
    try {
      validate = ajvInstance.compile(normalized)
    } catch (error) {
      throw new GinkoError(
        'INVALID_INPUT',
        `Schema 编译失败：${error instanceof Error ? error.message : String(error)}`,
      )
    }
    entry = { validate, schema: normalized }
    COMPILED_SCHEMAS.set(schema, entry)
  }
  return entry
}

/** 编译并校验 JSON Schema（注册期调用，遇到不支持关键字或非法约束立即 fail-closed 抛 `INVALID_INPUT`）。 */
export function compileJsonSchema(schema: JsonSchema | Record<string, unknown>): (args: unknown) => void {
  const entry = getCompiledEntry(schema)
  return (args: unknown) => {
    if (!isPlainObject(args)) {
      throw new GinkoError('INVALID_INPUT', '入参必须是非数组对象')
    }
    const candidate = stripDeclaredUndefined(args, entry.schema)
    if (!entry.validate(candidate)) {
      throwFormattedAjvError(entry.validate.errors ?? [], candidate)
    }
  }
}

/** 注册期校验 Schema 合法性（不执行具体数据验证，仅拒绝非法或含未支持关键字的 Schema）。 */
export function assertValidJsonSchema(schema: JsonSchema | Record<string, unknown>): void {
  getCompiledEntry(schema)
}

/** 按能力 `inputSchema` 强校验入参。失败抛 `INVALID_INPUT`。 */
export function validateAgainstJsonSchema(schema: JsonSchema, args: unknown): void {
  compileJsonSchema(schema)(args)
}

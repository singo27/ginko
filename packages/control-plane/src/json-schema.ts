/**
 * 严格预编译 JSON Schema 校验器（零 `eval` / `new Function` / 外部依赖，注册期 fail-closed）。
 *
 * 安全纪律：
 * - 编译期严格检查关键字白名单：任何未实现校验语义的 JSON Schema 关键字（如 `$ref`、`if`/`then`/`else`、
 *   `not`、`patternProperties`、`dependencies` 等）在注册/编译期立即抛 `INVALID_INPUT`（fail-closed）；
 * - 完整求值 `type`（单类型或类型数组）、`nullable`、`const`、`enum`、`minimum`/`maximum`、
 *   `exclusiveMinimum`/`exclusiveMaximum`、`multipleOf`、`minLength`/`maxLength`、`pattern`、
 *   `items`、`minItems`/`maxItems`/`uniqueItems`、`properties`、`required`（可缺省）、
 *   `additionalProperties`（boolean 或子 Schema）、`oneOf`/`anyOf`/`allOf`；
 * - 绝不对未声明 `nullable: true` 的可选对象字段静默放行 `null`。
 */
import { GinkoError } from '@ginko/browser-core'
import type { JsonSchema } from '@ginko/desktop-contracts'

const PRIMITIVE_TYPES = new Set(['string', 'number', 'integer', 'boolean', 'array', 'object', 'null'])
const OBJECT_PROTO = Object.prototype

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

type RawSchema = Record<string, unknown>
type CompiledValidator = (value: unknown, path: string) => void

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function actualTypeOf(value: unknown): string {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  return typeof value
}

function typeMismatch(path: string, expected: string, actual: unknown): never {
  const actualType = actualTypeOf(actual)
  throw new GinkoError('INVALID_INPUT', `字段 ${path || '<root>'} 类型应为 ${expected}，实际为 ${actualType}`, {
    path,
    expected,
    actualType,
  })
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') return false
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    for (let i = 0; i < a.length; i += 1) {
      if (!deepEqual(a[i], b[i])) return false
    }
    return true
  }
  const objA = a as Record<string, unknown>
  const objB = b as Record<string, unknown>
  const keysA = Object.keys(objA)
  const keysB = Object.keys(objB)
  if (keysA.length !== keysB.length) return false
  for (let i = 0; i < keysA.length; i += 1) {
    const k = keysA[i]!
    if (!Object.hasOwn(objB, k) || !deepEqual(objA[k], objB[k])) return false
  }
  return true
}

function matchesSingleType(typeName: string, value: unknown): boolean {
  switch (typeName) {
    case 'null':
      return value === null
    case 'string':
      return typeof value === 'string'
    case 'boolean':
      return typeof value === 'boolean'
    case 'number':
      return typeof value === 'number' && Number.isFinite(value)
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value)
    case 'array':
      return Array.isArray(value)
    case 'object':
      return isPlainObject(value)
    default:
      return false
  }
}

function assertSupportedSchemaKeywords(schema: RawSchema, location: string): void {
  for (const key of Object.keys(schema)) {
    if (!SUPPORTED_KEYWORDS.has(key)) {
      throw new GinkoError('INVALID_INPUT', `Schema 在 ${location || '<root>'} 使用了未受支持的关键字：${key}`, {
        keyword: key,
        path: location,
      })
    }
  }
}

function compileSubschema(raw: unknown, location: string, isRoot: boolean): CompiledValidator {
  if (!isPlainObject(raw)) {
    throw new GinkoError('INVALID_INPUT', `Schema 在 ${location || '<root>'} 必须是对象`, { path: location })
  }
  assertSupportedSchemaKeywords(raw, location)

  // 类型声明校验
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

  const nullable = raw.nullable === true || (allowedTypes !== null && allowedTypes.includes('null'))
  const hasConst = Object.hasOwn(raw, 'const')
  const constValue = raw.const
  const enumArr = Array.isArray(raw.enum) ? (raw.enum as readonly unknown[]) : null

  // 数值约束
  const minimum = typeof raw.minimum === 'number' ? raw.minimum : undefined
  const maximum = typeof raw.maximum === 'number' ? raw.maximum : undefined
  const exclusiveMinimum = typeof raw.exclusiveMinimum === 'number' ? raw.exclusiveMinimum : undefined
  const exclusiveMaximum = typeof raw.exclusiveMaximum === 'number' ? raw.exclusiveMaximum : undefined
  const multipleOf = typeof raw.multipleOf === 'number' && raw.multipleOf > 0 ? raw.multipleOf : undefined

  // 字符串约束
  const minLength = typeof raw.minLength === 'number' ? raw.minLength : undefined
  const maxLength = typeof raw.maxLength === 'number' ? raw.maxLength : undefined
  let compiledPattern: RegExp | null = null
  if (raw.pattern !== undefined) {
    if (typeof raw.pattern !== 'string') {
      throw new GinkoError('INVALID_INPUT', `Schema 在 ${location || '<root>'} 的 pattern 必须是字符串`)
    }
    try {
      compiledPattern = new RegExp(raw.pattern)
    } catch {
      throw new GinkoError('INVALID_INPUT', `Schema 在 ${location || '<root>'} 的 pattern 正则无效：${raw.pattern}`)
    }
  }

  // 数组约束
  const minItems = typeof raw.minItems === 'number' ? raw.minItems : undefined
  const maxItems = typeof raw.maxItems === 'number' ? raw.maxItems : undefined
  const uniqueItems = raw.uniqueItems === true
  const itemValidator = raw.items !== undefined ? compileSubschema(raw.items, `${location || '<root>'}[]`, false) : null

  // 对象约束
  const requiredKeys: readonly string[] = Array.isArray(raw.required)
    ? raw.required.filter((k): k is string => typeof k === 'string')
    : []
  if (raw.required !== undefined && !Array.isArray(raw.required)) {
    throw new GinkoError('INVALID_INPUT', `Schema 在 ${location || '<root>'} 的 required 必须是字符串数组`)
  }
  const reqInfos = requiredKeys.map((key) => ({
    key,
    protoCollision: key in OBJECT_PROTO,
  }))

  let propTable: Record<string, { protoCollision: boolean; validate: CompiledValidator } | undefined> | null = null
  if (raw.properties !== undefined) {
    if (!isPlainObject(raw.properties)) {
      throw new GinkoError('INVALID_INPUT', `Schema 在 ${location || '<root>'} 的 properties 必须是对象`)
    }
    propTable = Object.create(null) as Record<string, { protoCollision: boolean; validate: CompiledValidator }>
    for (const key of Object.keys(raw.properties)) {
      const childPath = location === '' ? key : `${location}.${key}`
      propTable[key] = {
        protoCollision: key in OBJECT_PROTO,
        validate: compileSubschema(raw.properties[key], childPath, false),
      }
    }
  }

  let additionalDisallowed = false
  let additionalSchemaValidator: CompiledValidator | null = null
  if (raw.additionalProperties === false) {
    additionalDisallowed = true
  } else if (isPlainObject(raw.additionalProperties)) {
    additionalSchemaValidator = compileSubschema(
      raw.additionalProperties,
      `${location || '<root>'}.<additional>`,
      false,
    )
  } else if (raw.additionalProperties !== undefined && raw.additionalProperties !== true) {
    throw new GinkoError('INVALID_INPUT', `Schema 在 ${location || '<root>'} 的 additionalProperties 非法`)
  }

  // 组合子约束
  const compileCombinator = (key: 'oneOf' | 'anyOf' | 'allOf'): CompiledValidator[] | null => {
    if (raw[key] === undefined) return null
    if (!Array.isArray(raw[key]) || raw[key].length === 0) {
      throw new GinkoError('INVALID_INPUT', `Schema 在 ${location || '<root>'} 的 ${key} 必须是非空数组`)
    }
    return raw[key].map((branch, idx) => compileSubschema(branch, `${location || '<root>'}.${key}[${idx}]`, false))
  }
  const oneOfValidators = compileCombinator('oneOf')
  const anyOfValidators = compileCombinator('anyOf')
  const allOfValidators = compileCombinator('allOf')

  return (value: unknown, path: string): void => {
    if (value === null) {
      if (nullable) {
        if (hasConst && !deepEqual(value, constValue)) {
          throw new GinkoError('INVALID_INPUT', `字段 ${path || '<root>'} 必须等于声明常量`, { path })
        }
        if (enumArr !== null && !enumArr.some((item) => deepEqual(item, value))) {
          throw new GinkoError('INVALID_INPUT', `字段 ${path || '<root>'} 不在枚举范围内`, { path, enum: enumArr })
        }
        return
      }
      if (isRoot) throw new GinkoError('INVALID_INPUT', '入参必须是非数组对象')
      typeMismatch(path, allowedTypes !== null ? allowedTypes.join(' | ') : 'non-null', value)
    }

    if (allowedTypes !== null) {
      let typeMatched = false
      for (let i = 0; i < allowedTypes.length; i += 1) {
        if (matchesSingleType(allowedTypes[i]!, value)) {
          typeMatched = true
          break
        }
      }
      if (!typeMatched) {
        if (isRoot) throw new GinkoError('INVALID_INPUT', '入参必须是非数组对象')
        typeMismatch(path, allowedTypes.join(' | '), value)
      }
    }

    if (hasConst && !deepEqual(value, constValue)) {
      throw new GinkoError('INVALID_INPUT', `字段 ${path || '<root>'} 必须等于声明常量`, { path })
    }
    if (enumArr !== null && !enumArr.some((item) => deepEqual(item, value))) {
      throw new GinkoError('INVALID_INPUT', `字段 ${path || '<root>'} 不在枚举范围内`, { path, enum: enumArr })
    }

    if (typeof value === 'number') {
      if (minimum !== undefined && value < minimum) {
        throw new GinkoError('INVALID_INPUT', `字段 ${path} 小于最小值 ${minimum}`, { path })
      }
      if (maximum !== undefined && value > maximum) {
        throw new GinkoError('INVALID_INPUT', `字段 ${path} 大于最大值 ${maximum}`, { path })
      }
      if (exclusiveMinimum !== undefined && value <= exclusiveMinimum) {
        throw new GinkoError('INVALID_INPUT', `字段 ${path} 必须严格大于 ${exclusiveMinimum}`, { path })
      }
      if (exclusiveMaximum !== undefined && value >= exclusiveMaximum) {
        throw new GinkoError('INVALID_INPUT', `字段 ${path} 必须严格小于 ${exclusiveMaximum}`, { path })
      }
      if (multipleOf !== undefined) {
        const quotient = value / multipleOf
        if (!Number.isFinite(quotient) || Math.abs(quotient - Math.round(quotient)) > 1e-9) {
          throw new GinkoError('INVALID_INPUT', `字段 ${path} 必须是 ${multipleOf} 的倍数`, { path })
        }
      }
    } else if (typeof value === 'string') {
      if (minLength !== undefined && value.length < minLength) {
        throw new GinkoError('INVALID_INPUT', `字段 ${path} 长度不得小于 ${minLength}`, { path })
      }
      if (maxLength !== undefined && value.length > maxLength) {
        throw new GinkoError('INVALID_INPUT', `字段 ${path} 长度不得大于 ${maxLength}`, { path })
      }
      if (compiledPattern !== null && !compiledPattern.test(value)) {
        throw new GinkoError('INVALID_INPUT', `字段 ${path} 不符合格式要求`, { path })
      }
    } else if (Array.isArray(value)) {
      if (minItems !== undefined && value.length < minItems) {
        throw new GinkoError('INVALID_INPUT', `字段 ${path} 元素个数不得少于 ${minItems}`, { path })
      }
      if (maxItems !== undefined && value.length > maxItems) {
        throw new GinkoError('INVALID_INPUT', `字段 ${path} 元素个数不得多于 ${maxItems}`, { path })
      }
      if (itemValidator !== null) {
        for (let i = 0; i < value.length; i += 1) {
          itemValidator(value[i], `${path}[${i}]`)
        }
      }
      if (uniqueItems) {
        for (let i = 0; i < value.length; i += 1) {
          for (let j = i + 1; j < value.length; j += 1) {
            if (deepEqual(value[i], value[j])) {
              throw new GinkoError('INVALID_INPUT', `字段 ${path} 存在重复数组元素`, { path })
            }
          }
        }
      }
    } else if (isPlainObject(value)) {
      const prefix = path === '' ? '' : `${path}.`
      for (let i = 0; i < reqInfos.length; i += 1) {
        const req = reqInfos[i]!
        const v = value[req.key]
        if (v === undefined || (req.protoCollision && !Object.hasOwn(value, req.key))) {
          const fullPath = `${prefix}${req.key}`
          throw new GinkoError('INVALID_INPUT', `缺少必填字段：${fullPath}`, { path: fullPath })
        }
      }
      if (additionalDisallowed || propTable !== null || additionalSchemaValidator !== null) {
        try {
          for (const key in value) {
            if (!Object.hasOwn(value, key)) continue
            const entry = propTable !== null ? propTable[key] : undefined
            if (entry === undefined) {
              if (additionalDisallowed) {
                const unknownPath = `${prefix}${key}`
                throw new GinkoError('INVALID_INPUT', `未声明字段：${unknownPath}`, { path: unknownPath })
              }
              if (additionalSchemaValidator !== null) {
                const propVal = value[key]
                if (propVal !== undefined) additionalSchemaValidator(propVal, `${prefix}${key}`)
              }
              continue
            }
            const propVal = value[key]
            if (propVal === undefined) continue
            entry.validate(propVal, `${prefix}${key}`)
          }
        } catch (error) {
          // 保持未声明字段报错优先于属性类型错误
          if (additionalDisallowed) {
            for (const key in value) {
              if (!Object.hasOwn(value, key)) continue
              if (propTable === null || propTable[key] === undefined) {
                const unknownPath = `${prefix}${key}`
                throw new GinkoError('INVALID_INPUT', `未声明字段：${unknownPath}`, { path: unknownPath })
              }
            }
          }
          throw error
        }
      }
    }

    if (allOfValidators !== null) {
      for (let i = 0; i < allOfValidators.length; i += 1) {
        allOfValidators[i]!(value, path)
      }
    }
    if (anyOfValidators !== null) {
      let matched = false
      for (let i = 0; i < anyOfValidators.length; i += 1) {
        try {
          anyOfValidators[i]!(value, path)
          matched = true
          break
        } catch {
          // 尝试下一个分支
        }
      }
      if (!matched) {
        throw new GinkoError('INVALID_INPUT', `字段 ${path || '<root>'} 不满足任一 anyOf 约束`, { path })
      }
    }
    if (oneOfValidators !== null) {
      let matchCount = 0
      for (let i = 0; i < oneOfValidators.length; i += 1) {
        try {
          oneOfValidators[i]!(value, path)
          matchCount += 1
        } catch {
          // 未命中该分支
        }
      }
      if (matchCount !== 1) {
        throw new GinkoError(
          'INVALID_INPUT',
          `字段 ${path || '<root>'} 必须精确满足一个 oneOf 分支（实际命中 ${matchCount} 个）`,
          { path, matchCount },
        )
      }
    }
  }
}

const COMPILED_SCHEMAS = new WeakMap<object, CompiledValidator>()

/** 编译并校验 JSON Schema（注册期调用，遇到不支持关键字立即 fail-closed 抛 `INVALID_INPUT`）。 */
export function compileJsonSchema(schema: JsonSchema | Record<string, unknown>): (args: unknown) => void {
  let compiled = COMPILED_SCHEMAS.get(schema)
  if (compiled === undefined) {
    compiled = compileSubschema(schema, '', true)
    COMPILED_SCHEMAS.set(schema, compiled)
  }
  return (args: unknown) => compiled(args, '')
}

/** 注册期校验 Schema 合法性（不执行具体数据验证，仅拒绝非法或含未支持关键字的 Schema）。 */
export function assertValidJsonSchema(schema: JsonSchema | Record<string, unknown>): void {
  compileJsonSchema(schema)
}

/** 按能力 `inputSchema` 强校验入参。失败抛 `INVALID_INPUT`。 */
export function validateAgainstJsonSchema(schema: JsonSchema, args: unknown): void {
  if (!isPlainObject(args)) {
    throw new GinkoError('INVALID_INPUT', '入参必须是非数组对象')
  }
  const validate = compileJsonSchema(schema)
  validate(args)
}

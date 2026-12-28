/**
 * 运行期 JSON Schema 子集校验（无外部依赖）。
 *
 * 权威出处：`docs/design/02-control/control-plane.md` §1、
 * `docs/decisions/0038`。网关入口强制按能力 `inputSchema` 拒绝未知字段、缺参与类型失配。
 */
import { GinkoError } from '@ginko/browser-core'
import type { JsonSchema, JsonSchemaObjectProperty, JsonSchemaProperty } from '@ginko/desktop-contracts'

const PRIMITIVE_TYPES = new Set(['string', 'number', 'integer', 'boolean', 'array', 'object'])
const OBJECT_PROTO = Object.prototype

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function typeMismatch(path: string, expected: string, actual: unknown): never {
  const actualType = actual === null ? 'null' : Array.isArray(actual) ? 'array' : typeof actual
  throw new GinkoError('INVALID_INPUT', `字段 ${path} 类型应为 ${expected}，实际为 ${actualType}`, {
    path,
    expected,
    actualType,
  })
}

function isObjectProperty(schema: JsonSchemaProperty | JsonSchemaObjectProperty): schema is JsonSchemaObjectProperty {
  return schema.type === 'object' && 'properties' in schema
}

function validatePropertyDynamic(
  path: string,
  schema: JsonSchemaProperty | JsonSchemaObjectProperty,
  value: unknown,
): void {
  if (value === null && schema.nullable === true) return
  if (!PRIMITIVE_TYPES.has(schema.type)) {
    throw new GinkoError('INVALID_INPUT', `字段 ${path} 声明了未知类型`)
  }
  if (isObjectProperty(schema)) {
    compileObjectBodyValidator(path, schema)(value)
  } else {
    validateLeafDynamic(path, schema, value)
  }
}

function validateLeafDynamic(path: string, schema: JsonSchemaProperty, value: unknown): void {
  if (value === null && schema.nullable === true) return
  switch (schema.type) {
    case 'string':
      if (typeof value !== 'string') typeMismatch(path, 'string', value)
      break
    case 'number':
      if (typeof value !== 'number' || !Number.isFinite(value)) typeMismatch(path, 'number', value)
      break
    case 'integer':
      if (typeof value !== 'number' || !Number.isInteger(value)) typeMismatch(path, 'integer', value)
      break
    case 'boolean':
      if (typeof value !== 'boolean') typeMismatch(path, 'boolean', value)
      break
    case 'array':
      if (!Array.isArray(value)) typeMismatch(path, 'array', value)
      if (schema.items !== undefined) {
        for (let index = 0; index < value.length; index += 1) {
          validatePropertyDynamic(`${path}[${index}]`, schema.items, value[index])
        }
      }
      break
    case 'object':
      if (!isPlainObject(value)) typeMismatch(path, 'object', value)
      break
    default:
      throw new GinkoError('INVALID_INPUT', `字段 ${path} 声明了未知类型`)
  }
  if (schema.enum !== undefined && !schema.enum.includes(value as string | number)) {
    throw new GinkoError('INVALID_INPUT', `字段 ${path} 不在枚举范围内`, {
      path,
      enum: schema.enum,
    })
  }
  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) {
      throw new GinkoError('INVALID_INPUT', `字段 ${path} 小于最小值 ${schema.minimum}`, { path })
    }
    if (schema.maximum !== undefined && value > schema.maximum) {
      throw new GinkoError('INVALID_INPUT', `字段 ${path} 大于最大值 ${schema.maximum}`, { path })
    }
  }
}

type CompiledPropEntry = {
  readonly protoCollision: boolean
  readonly allowOptionalNullObject: boolean
  readonly validate: (value: unknown) => void
}

function compileFastItemPredicate(
  itemSchema: JsonSchemaProperty | JsonSchemaObjectProperty,
): ((item: unknown) => boolean) | null {
  if (isObjectProperty(itemSchema)) return null
  const nullable = itemSchema.nullable === true
  const enumSet = itemSchema.enum !== undefined ? new Set<unknown>(itemSchema.enum) : null
  const min = itemSchema.minimum
  const max = itemSchema.maximum

  switch (itemSchema.type) {
    case 'string':
      return (v) => {
        if (v === null) return nullable
        if (typeof v !== 'string') return false
        return enumSet === null || enumSet.has(v)
      }
    case 'boolean':
      return (v) => {
        if (v === null) return nullable
        if (typeof v !== 'boolean') return false
        return enumSet === null || enumSet.has(v)
      }
    case 'number':
      return (v) => {
        if (v === null) return nullable
        if (typeof v !== 'number' || !Number.isFinite(v)) return false
        if (enumSet !== null && !enumSet.has(v)) return false
        if (min !== undefined && v < min) return false
        if (max !== undefined && v > max) return false
        return true
      }
    case 'integer':
      return (v) => {
        if (v === null) return nullable
        if (typeof v !== 'number' || !Number.isInteger(v)) return false
        if (enumSet !== null && !enumSet.has(v)) return false
        if (min !== undefined && v < min) return false
        if (max !== undefined && v > max) return false
        return true
      }
    default:
      return null
  }
}

function compilePropertyValidator(
  path: string,
  schema: JsonSchemaProperty | JsonSchemaObjectProperty,
): (value: unknown) => void {
  const nullable = schema.nullable === true
  if (!PRIMITIVE_TYPES.has(schema.type)) {
    const unknownMsg = `字段 ${path} 声明了未知类型`
    return (value: unknown) => {
      if (nullable && value === null) return
      throw new GinkoError('INVALID_INPUT', unknownMsg)
    }
  }
  if (isObjectProperty(schema)) {
    const nested = compileObjectBodyValidator(path, schema)
    return nullable
      ? (value: unknown) => {
          if (value === null) return
          nested(value)
        }
      : nested
  }

  const enumArr = schema.enum
  const enumSet = enumArr !== undefined ? new Set<unknown>(enumArr) : null
  const min = schema.minimum
  const max = schema.maximum
  const enumMsg = `字段 ${path} 不在枚举范围内`
  const minMsg = min !== undefined ? `字段 ${path} 小于最小值 ${min}` : ''
  const maxMsg = max !== undefined ? `字段 ${path} 大于最大值 ${max}` : ''

  switch (schema.type) {
    case 'string':
      return (value: unknown) => {
        if (nullable && value === null) return
        if (typeof value !== 'string') typeMismatch(path, 'string', value)
        if (enumSet !== null && !enumSet.has(value)) {
          throw new GinkoError('INVALID_INPUT', enumMsg, { path, enum: enumArr })
        }
      }
    case 'boolean':
      return (value: unknown) => {
        if (nullable && value === null) return
        if (typeof value !== 'boolean') typeMismatch(path, 'boolean', value)
        if (enumSet !== null && !enumSet.has(value)) {
          throw new GinkoError('INVALID_INPUT', enumMsg, { path, enum: enumArr })
        }
      }
    case 'number':
      return (value: unknown) => {
        if (nullable && value === null) return
        if (typeof value !== 'number' || !Number.isFinite(value)) typeMismatch(path, 'number', value)
        if (enumSet !== null && !enumSet.has(value)) {
          throw new GinkoError('INVALID_INPUT', enumMsg, { path, enum: enumArr })
        }
        if (min !== undefined && value < min) throw new GinkoError('INVALID_INPUT', minMsg, { path })
        if (max !== undefined && value > max) throw new GinkoError('INVALID_INPUT', maxMsg, { path })
      }
    case 'integer':
      return (value: unknown) => {
        if (nullable && value === null) return
        if (typeof value !== 'number' || !Number.isInteger(value)) typeMismatch(path, 'integer', value)
        if (enumSet !== null && !enumSet.has(value)) {
          throw new GinkoError('INVALID_INPUT', enumMsg, { path, enum: enumArr })
        }
        if (min !== undefined && value < min) throw new GinkoError('INVALID_INPUT', minMsg, { path })
        if (max !== undefined && value > max) throw new GinkoError('INVALID_INPUT', maxMsg, { path })
      }
    case 'object':
      return (value: unknown) => {
        if (nullable && value === null) return
        if (!isPlainObject(value)) typeMismatch(path, 'object', value)
        if (enumSet !== null && !enumSet.has(value)) {
          throw new GinkoError('INVALID_INPUT', enumMsg, { path, enum: enumArr })
        }
      }
    case 'array': {
      const itemSchema = schema.items
      const fastItemPred = itemSchema !== undefined ? compileFastItemPredicate(itemSchema) : null
      return (value: unknown) => {
        if (nullable && value === null) return
        if (!Array.isArray(value)) typeMismatch(path, 'array', value)
        if (itemSchema !== undefined) {
          if (fastItemPred !== null) {
            for (let index = 0; index < value.length; index += 1) {
              if (!fastItemPred(value[index])) {
                validatePropertyDynamic(`${path}[${index}]`, itemSchema, value[index])
              }
            }
          } else {
            for (let index = 0; index < value.length; index += 1) {
              validatePropertyDynamic(`${path}[${index}]`, itemSchema, value[index])
            }
          }
        }
        if (enumSet !== null && !enumSet.has(value)) {
          throw new GinkoError('INVALID_INPUT', enumMsg, { path, enum: enumArr })
        }
      }
    }
    default: {
      const unknownMsg = `字段 ${path} 声明了未知类型`
      return (value: unknown) => {
        if (nullable && value === null) return
        throw new GinkoError('INVALID_INPUT', unknownMsg)
      }
    }
  }
}

function compileObjectBodyValidator(
  basePath: string,
  schema: JsonSchema | JsonSchemaObjectProperty,
): (value: unknown) => void {
  const isRoot = basePath === ''
  const prefix = isRoot ? '' : `${basePath}.`
  const requiredKeys = schema.required
  const reqCount = requiredKeys.length
  const reqInfos = requiredKeys.map((key) => ({
    key,
    fullPath: `${prefix}${key}`,
    msg: `缺少必填字段：${prefix}${key}`,
    protoCollision: key in OBJECT_PROTO,
  }))
  const requiredSet = new Set<string>(requiredKeys)
  const additionalDisallowed = schema.additionalProperties === false

  const propTable: Record<string, CompiledPropEntry | undefined> = Object.create(null)
  for (const key of Object.keys(schema.properties)) {
    const propSchema = schema.properties[key]
    if (propSchema === undefined) continue
    const fullPath = `${prefix}${key}`
    propTable[key] = {
      protoCollision: key in OBJECT_PROTO,
      allowOptionalNullObject: !requiredSet.has(key) && isObjectProperty(propSchema),
      validate: compilePropertyValidator(fullPath, propSchema),
    }
  }

  return (value: unknown): void => {
    if (!isPlainObject(value)) {
      if (isRoot) {
        throw new GinkoError('INVALID_INPUT', '入参必须是非数组对象')
      }
      typeMismatch(basePath, 'object', value)
    }
    if (isRoot && schema.type !== 'object') {
      throw new GinkoError('INVALID_INPUT', 'inputSchema.type 必须是 object')
    }

    for (let i = 0; i < reqCount; i += 1) {
      const req = reqInfos[i]!
      const v = value[req.key]
      if (v === undefined || (req.protoCollision && !Object.hasOwn(value, req.key))) {
        throw new GinkoError('INVALID_INPUT', req.msg, { path: req.fullPath })
      }
    }

    try {
      for (const key in value) {
        const entry = propTable[key]
        if (entry === undefined) {
          if (!Object.hasOwn(value, key)) continue
          if (additionalDisallowed) {
            const unknownPath = `${prefix}${key}`
            throw new GinkoError('INVALID_INPUT', `未声明字段：${unknownPath}`, { path: unknownPath })
          }
          continue
        }
        if (entry.protoCollision && !Object.hasOwn(value, key)) continue
        const propVal = value[key]
        if (propVal === undefined) continue
        if (propVal === null && entry.allowOptionalNullObject) continue
        entry.validate(propVal)
      }
    } catch (error) {
      // 保持与旧两趟循环完全一致的报错优先级：additionalProperties=false 时未知字段优先于属性类型错误
      if (additionalDisallowed) {
        for (const key in value) {
          if (propTable[key] === undefined && Object.hasOwn(value, key)) {
            const unknownPath = `${prefix}${key}`
            throw new GinkoError('INVALID_INPUT', `未声明字段：${unknownPath}`, { path: unknownPath })
          }
        }
      }
      throw error
    }
  }
}

const COMPILED_SCHEMAS = new WeakMap<JsonSchema, (args: unknown) => void>()

/** 按能力 `inputSchema` 强校验入参。失败抛 `INVALID_INPUT`。 */
export function validateAgainstJsonSchema(schema: JsonSchema, args: unknown): void {
  let compiled = COMPILED_SCHEMAS.get(schema)
  if (compiled === undefined) {
    if (schema.type !== 'object') {
      if (!isPlainObject(args)) {
        throw new GinkoError('INVALID_INPUT', '入参必须是非数组对象')
      }
      throw new GinkoError('INVALID_INPUT', 'inputSchema.type 必须是 object')
    }
    compiled = compileObjectBodyValidator('', schema)
    COMPILED_SCHEMAS.set(schema, compiled)
  }
  compiled(args)
}

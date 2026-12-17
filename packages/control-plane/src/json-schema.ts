/**
 * 运行期 JSON Schema 子集校验（无外部依赖）。
 *
 * 权威出处：`docs/design/02-control/control-plane.md` §1、
 * `docs/decisions/0038`。网关入口强制按能力 `inputSchema` 拒绝未知字段、缺参与类型失配。
 */
import { GinkoError } from '@ginko/browser-core'
import type { JsonSchema, JsonSchemaObjectProperty, JsonSchemaProperty } from '@ginko/contracts'

const PRIMITIVE_TYPES = new Set(['string', 'number', 'integer', 'boolean', 'array', 'object'])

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

function validateProperty(path: string, schema: JsonSchemaProperty | JsonSchemaObjectProperty, value: unknown): void {
  if (value === null && schema.nullable === true) return
  if (!PRIMITIVE_TYPES.has(schema.type)) {
    throw new GinkoError('INVALID_INPUT', `字段 ${path} 声明了未知类型`)
  }
  if (isObjectProperty(schema)) {
    validateNestedObject(path, schema, value)
  } else {
    validateLeaf(path, schema, value)
  }
}

function validateLeaf(path: string, schema: JsonSchemaProperty, value: unknown): void {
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
          validateProperty(`${path}[${index}]`, schema.items, value[index])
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

function validateNestedObject(path: string, schema: JsonSchemaObjectProperty, value: unknown): void {
  if (value === null && schema.nullable === true) return
  if (!isPlainObject(value)) typeMismatch(path, 'object', value)
  for (const key of schema.required) {
    if (!Object.hasOwn(value, key) || value[key] === undefined) {
      throw new GinkoError('INVALID_INPUT', `缺少必填字段：${path}.${key}`, { path: `${path}.${key}` })
    }
  }
  if (schema.additionalProperties === false) {
    for (const key of Object.keys(value)) {
      if (!Object.hasOwn(schema.properties, key)) {
        throw new GinkoError('INVALID_INPUT', `未声明字段：${path}.${key}`, { path: `${path}.${key}` })
      }
    }
  }
  for (const [key, nested] of Object.entries(value)) {
    if (!Object.hasOwn(schema.properties, key)) continue
    const property = schema.properties[key]
    if (property === undefined || nested === undefined) continue
    if (nested === null && !schema.required.includes(key) && isObjectProperty(property)) continue
    validateProperty(`${path}.${key}`, property, nested)
  }
}

/** 按能力 `inputSchema` 强校验入参。失败抛 `INVALID_INPUT`。 */
export function validateAgainstJsonSchema(schema: JsonSchema, args: unknown): void {
  if (!isPlainObject(args)) {
    throw new GinkoError('INVALID_INPUT', '入参必须是非数组对象')
  }
  if (schema.type !== 'object') {
    throw new GinkoError('INVALID_INPUT', 'inputSchema.type 必须是 object')
  }
  for (const key of schema.required) {
    if (!Object.hasOwn(args, key) || args[key] === undefined) {
      throw new GinkoError('INVALID_INPUT', `缺少必填字段：${key}`, { path: key })
    }
  }
  if (schema.additionalProperties === false) {
    for (const key of Object.keys(args)) {
      if (!Object.hasOwn(schema.properties, key)) {
        throw new GinkoError('INVALID_INPUT', `未声明字段：${key}`, { path: key })
      }
    }
  }
  for (const [key, value] of Object.entries(args)) {
    if (!Object.hasOwn(schema.properties, key)) continue
    const property = schema.properties[key]
    if (property === undefined || value === undefined) continue
    if (value === null && !schema.required.includes(key) && isObjectProperty(property)) continue
    validateProperty(key, property, value)
  }
}

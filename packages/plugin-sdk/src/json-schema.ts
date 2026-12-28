/**
 * 插件动态工具与控制面共享的能力档位与 JSON Schema 子集类型（零运行时依赖）。
 */

/** 能力分类档位。 */
export type CapabilityTier = 'read' | 'act' | 'act.lent' | 'platform.write' | 'data.write' | 'system' | 'human-only'

/** JSON Schema 叶子类型。 */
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
  minLength?: number
  maxLength?: number
  pattern?: string
  minItems?: number
  maxItems?: number
  default?: string | number | boolean
}

/** 允许递归嵌套的 object 属性节点。 */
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

/**
 * 全仓标识符生成与校验。
 *
 * 规则（session-model §2.1 / decisions/0028）：
 * - `sessionId` 为不可变小写 ULID/nanoid 形态，禁止仅大小写不同的两个 id；
 * - 分区逻辑键恒为 `session:<id>`（`partitionKey`），严禁按店铺或业务对象拼分区名（I1）。
 *
 * 本模块只依赖 `node:crypto`，可被 core / adapters 复用；shell 不导入。
 */
import { randomBytes } from 'node:crypto'
import { GinkoError } from './errors'

/** Crockford Base32 小写字母表（ULID 标准编码，去掉 i/l/o/u 防混淆）。 */
const CROCKFORD_ALPHABET = '0123456789abcdefghjkmnpqrstvwxyz'

/** 标识符前缀（全仓唯一，新增前缀需同时更新 `ID_PREFIXES`）。 */
const ID_PREFIXES = [
  'ses', // 会话 / 身份
  'tab', // 标签
  'tmb', // 墓碑记录
  'win', // 窗口
  'bm', // 书签
  'dl', // 下载
  'pxp', // 命名代理配置
  'pair', // 配对（clientId 派生前的令牌归属）
  'grant', // 授权
  'conf', // 确认卡
  'req', // 借用 / 授权申请
  'run', // 脚本运行
  'call', // 单次调用（标签租约 callId）
  'aud', // 审计行
  'surf', // 浮层
  'dec', // 决定请求
  'auth', // HTTP 认证质询
  'pwd', // 已保存站点凭据
  'pwdp', // 页面密码保存提示
  'pwda', // 页面自动填充请求
  'notice', // 一次性提示
  'evt', // 事件信封
] as const

export type IdPrefix = (typeof ID_PREFIXES)[number]

const ID_PATTERN_CACHE = new Map<IdPrefix, RegExp>()

function idPattern(prefix: IdPrefix): RegExp {
  let pattern = ID_PATTERN_CACHE.get(prefix)
  if (!pattern) {
    pattern = new RegExp(`^${prefix}_[0-9a-hjkmnp-tv-z]{26}$`)
    ID_PATTERN_CACHE.set(prefix, pattern)
  }
  return pattern
}

/** 取 Crockford 字符（越界不可能发生，但显式收敛以满足 noUncheckedIndexedAccess）。 */
function alphabetAt(index: number): string {
  const char = CROCKFORD_ALPHABET[index]
  if (char === undefined) throw new Error(`Crockford 索引越界：${index}`)
  return char
}

function encodeTime(ms: number): string {
  if (!Number.isFinite(ms)) {
    throw new GinkoError('INVALID_INPUT', `非法时间戳：${String(ms)}`)
  }
  let value = Math.max(0, Math.floor(ms))
  let out = ''
  for (let i = 0; i < 10; i += 1) {
    out = alphabetAt(value % 32) + out
    value = Math.floor(value / 32)
  }
  return out
}

function encodeRandom(): string {
  // 10 字节 = 80 位独立 CSPRNG 熵，精确打包为 16 个 5-bit Crockford Base32 字符（零位重叠）。
  const bytes = randomBytes(10)
  let out = ''
  let buffer = 0
  let bits = 0
  for (let i = 0; i < 10; i += 1) {
    buffer = (buffer << 8) | (bytes[i] ?? 0)
    bits += 8
    while (bits >= 5) {
      bits -= 5
      out += alphabetAt((buffer >> bits) & 31)
    }
  }
  return out
}

/**
 * 生成 `<prefix>_<26 字符 ULID>` 形式的小写标识符。
 * 时间前缀保证可按创建时间粗略排序；随机段保证不可预测。
 */
export function newId(prefix: IdPrefix, now: number = Date.now()): string {
  return `${prefix}_${encodeTime(now)}${encodeRandom()}`
}

/** 是否为合法的小写标识符（前缀 + 26 位 Crockford Base32）。 */
export function isValidId(prefix: IdPrefix, value: unknown): value is string {
  return typeof value === 'string' && idPattern(prefix).test(value)
}

/** 断言为合法标识符，否则抛 `INVALID_INPUT`；返回原值便于链式使用。 */
export function assertId(prefix: IdPrefix, value: unknown, field = `${prefix}Id`): string {
  if (!isValidId(prefix, value)) {
    throw new GinkoError('INVALID_INPUT', `${field} is not a valid ${prefix}_ identifier`, {
      field,
      prefix,
    })
  }
  return value
}

/** 会话分区逻辑稳定键：恒为 `session:<id>`（I1，唯一真源）。 */
export function partitionKeyForSession(sessionId: string): string {
  return `session:${sessionId}`
}

/** 从 `browser.db` 行反解会话 id；非法键返回 `null`，不做任何字符串容错猜测。 */
export function parsePartitionKey(partitionKey: string): string | null {
  const prefix = 'session:'
  if (!partitionKey.startsWith(prefix)) return null
  const sessionId = partitionKey.slice(prefix.length)
  return isValidId('ses', sessionId) ? sessionId : null
}

/** 生成单次调用的 `callId`（标签租约围栏的一部分）。 */
export function newCallId(now: number = Date.now()): string {
  return newId('call', now)
}

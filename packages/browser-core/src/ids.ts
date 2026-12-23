/**
 * 全仓标识符生成与校验。
 *
 * 规则（session-model §2.1 / decisions/0028）：
 * - `sessionId` 为不可变小写 ULID/nanoid 形态，禁止仅大小写不同的两个 id；
 * - 分区逻辑键恒为 `session:<id>`（`partitionKey`），严禁按店铺或业务对象拼分区名（I1）。
 *
 * 本模块只依赖 `node:crypto`，可被 core / adapters 复用；shell 不导入。
 */
import { randomFillSync } from 'node:crypto'
import { GinkoError } from './errors'

/** Crockford Base32 小写字母表（ULID 标准编码，去掉 i/l/o/u 防混淆）。 */
const CROCKFORD_ALPHABET = '0123456789abcdefghjkmnpqrstvwxyz'

/** 128-byte ASCII 查表：合法 Crockford Base32 小写字符为 1，其余为 0。 */
const CROCKFORD_VALID_ASCII = new Uint8Array(128)
for (let i = 0; i < CROCKFORD_ALPHABET.length; i += 1) {
  CROCKFORD_VALID_ASCII[CROCKFORD_ALPHABET.charCodeAt(i)] = 1
}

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

const VALID_ID_PREFIXES: ReadonlySet<string> = new Set(ID_PREFIXES)

/** 1,024 项双字符查表（10 bits -> 2 位 Crockford Base32），消除单字符拼接 ConsString 链。 */
const CROCKFORD_PAIR: readonly string[] = (() => {
  const table = new Array<string>(1024)
  for (let hi = 0; hi < 32; hi += 1) {
    const ch = CROCKFORD_ALPHABET[hi]!
    const base = hi << 5
    for (let lo = 0; lo < 32; lo += 1) {
      table[base | lo] = ch + CROCKFORD_ALPHABET[lo]!
    }
  }
  return table
})()

const PREFIX_WITH_SEP: Readonly<Record<IdPrefix, string>> = (() => {
  const map = Object.create(null) as Record<IdPrefix, string>
  for (const p of ID_PREFIXES) {
    map[p] = `${p}_`
  }
  return map
})()

let cachedTimeInt = -1
let cachedTimeEncoded = ''
let cachedHigh38 = -1
let cachedHigh8Chars = ''

function encodeTime(ms: number): string {
  if (!Number.isFinite(ms)) {
    throw new GinkoError('INVALID_INPUT', `非法时间戳：${String(ms)}`)
  }
  const normalized = ms <= 0 ? 0 : Math.floor(ms)
  if (normalized === cachedTimeInt) return cachedTimeEncoded

  // 低 10 bits 对应末 2 位字符；高 38 bits 每 1,024ms 才变化一次
  const low10 = normalized % 1024
  const high38 = (normalized - low10) / 1024
  let highStr: string
  if (high38 === cachedHigh38) {
    highStr = cachedHigh8Chars
  } else {
    const p3 = high38 % 1024
    const rem1 = (high38 - p3) / 1024
    const p2 = rem1 % 1024
    const rem2 = (rem1 - p2) / 1024
    const p1 = rem2 & 1023
    const p0 = (rem2 >>> 10) & 1023
    highStr = CROCKFORD_PAIR[p0]! + CROCKFORD_PAIR[p1]! + CROCKFORD_PAIR[p2]! + CROCKFORD_PAIR[p3]!
    cachedHigh38 = high38
    cachedHigh8Chars = highStr
  }

  const out = highStr + CROCKFORD_PAIR[low10]!
  cachedTimeInt = normalized
  cachedTimeEncoded = out
  return out
}

// 2,048 × 10 字节 CSPRNG 缓冲池（20 KB）：每次取 10 个独立随机字节（80-bit CSPRNG 熵，零位重叠），系统调用摊销 2,048 倍。
const RANDOM_POOL_ENTRIES = 2_048
const RANDOM_POOL_BYTES = RANDOM_POOL_ENTRIES * 10
const randomPool = new Uint8Array(RANDOM_POOL_BYTES)
let randomPoolOffset = RANDOM_POOL_BYTES

function encodeRandom(): string {
  if (randomPoolOffset >= RANDOM_POOL_BYTES) {
    randomFillSync(randomPool)
    randomPoolOffset = 0
  }
  const base = randomPoolOffset
  randomPoolOffset += 10

  // 前 5 字节 (40 bits) -> 4 个 10-bit 双字符；后 5 字节 (40 bits) -> 4 个 10-bit 双字符
  const hi20 = (randomPool[base]! << 12) | (randomPool[base + 1]! << 4) | (randomPool[base + 2]! >> 4)
  const lo20 = ((randomPool[base + 2]! & 0x0f) << 16) | (randomPool[base + 3]! << 8) | randomPool[base + 4]!
  const hi20b = (randomPool[base + 5]! << 12) | (randomPool[base + 6]! << 4) | (randomPool[base + 7]! >> 4)
  const lo20b = ((randomPool[base + 7]! & 0x0f) << 16) | (randomPool[base + 8]! << 8) | randomPool[base + 9]!

  return (
    CROCKFORD_PAIR[(hi20 >> 10) & 1023]! +
    CROCKFORD_PAIR[hi20 & 1023]! +
    CROCKFORD_PAIR[(lo20 >> 10) & 1023]! +
    CROCKFORD_PAIR[lo20 & 1023]! +
    CROCKFORD_PAIR[(hi20b >> 10) & 1023]! +
    CROCKFORD_PAIR[hi20b & 1023]! +
    CROCKFORD_PAIR[(lo20b >> 10) & 1023]! +
    CROCKFORD_PAIR[lo20b & 1023]!
  )
}

/**
 * 生成 `<prefix>_<26 字符 ULID>` 形式的小写标识符。
 * 时间前缀保证可按创建时间粗略排序；随机段保证不可预测。
 */
export function newId(prefix: IdPrefix, now: number = Date.now()): string {
  return (PREFIX_WITH_SEP[prefix] ?? `${prefix}_`) + encodeTime(now) + encodeRandom()
}

/** 是否为合法的小写标识符（前缀 + 26 位 Crockford Base32）。 */
export function isValidId(prefix: IdPrefix, value: unknown): value is string {
  if (typeof value !== 'string' || !VALID_ID_PREFIXES.has(prefix)) return false
  const pLen = prefix.length
  if (value.length !== pLen + 27 || value.charCodeAt(pLen) !== 95) return false
  for (let i = 0; i < pLen; i += 1) {
    if (value.charCodeAt(i) !== prefix.charCodeAt(i)) return false
  }
  const end = pLen + 27
  for (let i = pLen + 1; i < end; i += 1) {
    const code = value.charCodeAt(i)
    if (code >= 128 || CROCKFORD_VALID_ASCII[code] === 0) return false
  }
  return true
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

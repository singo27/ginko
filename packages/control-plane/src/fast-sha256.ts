/**
 * 自适应混合 SHA-256 与 RFC 2104 预计算中间态 / 预置缓冲 HMAC-SHA256：
 *
 * - <= 119 字节超短消息（如 `hmacSensitiveParam` 密码/敏感字段摘要）：走纯 V8 32-bit JIT +
 *   预计算 `ipad`/`opad` 中间态 + 16-bit 双字节 Hex 查表（仅 2 次块压缩，零 C++ FFI 穿越）；
 * - > 119 字节多块消息（如 `paramsHashOf`、`AuditLog` 链哈希、`WriteGate` 请求体摘要）：
 *   走 Node 24 单次 `crypto.hash('sha256', ...)` 硬件 SHA-NI 指令（零 `Hash`/`Hmac` Stream 分配），
 *   HMAC 采用预置 `ipad` + `domain` 的复用草稿缓冲两次调用单次硬件哈希；
 * - 两条路径均遵循 FIPS 180-4 与 RFC 2104，输出 100% 逐位一致。
 */
import * as nodeCrypto from 'node:crypto'

const K = new Int32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98,
  0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8,
  0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819,
  0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
  0xc67178f2,
])

const H0_0 = 0x6a09e667 | 0
const H0_1 = 0xbb67ae85 | 0
const H0_2 = 0x3c6ef372 | 0
const H0_3 = 0xa54ff53a | 0
const H0_4 = 0x510e527f | 0
const H0_5 = 0x9b05688c | 0
const H0_6 = 0x1f83d9ab | 0
const H0_7 = 0x5be0cd19 | 0

// 65,536 项 16-bit 十六进制查表（每个 32-bit 字只需 2 次查表，消除 32 段 ConsString 分配）
const HEX16: readonly string[] = Array.from({ length: 65_536 }, (_, i) => i.toString(16).padStart(4, '0'))

const W = new Int32Array(64)
const STATE = new Int32Array(8)
const SHORT_BYTES = new Uint8Array(192)

const hasNativeOneShot = typeof (nodeCrypto as { hash?: unknown }).hash === 'function'

const nativeSha256Hex: (input: string | Uint8Array) => string = hasNativeOneShot
  ? (input) =>
      (nodeCrypto as unknown as { hash: (alg: string, data: string | Uint8Array, enc: 'hex') => string }).hash(
        'sha256',
        input,
        'hex',
      )
  : (input) => nodeCrypto.createHash('sha256').update(input).digest('hex')

const nativeSha256Buf: (input: Uint8Array) => Buffer = hasNativeOneShot
  ? (input) =>
      (nodeCrypto as unknown as { hash: (alg: string, data: Uint8Array, enc: 'buffer') => Buffer }).hash(
        'sha256',
        input,
        'buffer',
      )
  : (input) => nodeCrypto.createHash('sha256').update(input).digest()

function compressW(state: Int32Array, w: Int32Array, k: Int32Array): void {
  for (let t = 16; t < 64; t += 1) {
    const w15 = w[t - 15]!
    const s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3)
    const w2 = w[t - 2]!
    const s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10)
    w[t] = (w[t - 16]! + s0 + w[t - 7]! + s1) | 0
  }

  let a = state[0]!
  let b = state[1]!
  let c = state[2]!
  let d = state[3]!
  let e = state[4]!
  let f = state[5]!
  let g = state[6]!
  let h = state[7]!

  for (let t = 0; t < 64; t += 1) {
    const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7))
    const ch = (e & f) ^ (~e & g)
    const temp1 = (h + S1 + ch + k[t]! + w[t]!) | 0
    const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10))
    const maj = (a & b) ^ (a & c) ^ (b & c)
    const temp2 = (S0 + maj) | 0

    h = g
    g = f
    f = e
    e = (d + temp1) | 0
    d = c
    c = b
    b = a
    a = (temp1 + temp2) | 0
  }

  state[0] = (state[0]! + a) | 0
  state[1] = (state[1]! + b) | 0
  state[2] = (state[2]! + c) | 0
  state[3] = (state[3]! + d) | 0
  state[4] = (state[4]! + e) | 0
  state[5] = (state[5]! + f) | 0
  state[6] = (state[6]! + g) | 0
  state[7] = (state[7]! + h) | 0
}

function compressBlocks(state: Int32Array, buf: Uint8Array, totalPaddedBytes: number): void {
  for (let off = 0; off < totalPaddedBytes; off += 64) {
    for (let t = 0; t < 16; t += 1) {
      const x = off + (t << 2)
      W[t] = (buf[x]! << 24) | (buf[x + 1]! << 16) | (buf[x + 2]! << 8) | buf[x + 3]!
    }
    compressW(state, W, K)
  }
}

function stateToHex(state: Int32Array): string {
  const s0 = state[0]!
  const s1 = state[1]!
  const s2 = state[2]!
  const s3 = state[3]!
  const s4 = state[4]!
  const s5 = state[5]!
  const s6 = state[6]!
  const s7 = state[7]!
  return (
    HEX16[s0 >>> 16]! +
    HEX16[s0 & 0xffff]! +
    HEX16[s1 >>> 16]! +
    HEX16[s1 & 0xffff]! +
    HEX16[s2 >>> 16]! +
    HEX16[s2 & 0xffff]! +
    HEX16[s3 >>> 16]! +
    HEX16[s3 & 0xffff]! +
    HEX16[s4 >>> 16]! +
    HEX16[s4 & 0xffff]! +
    HEX16[s5 >>> 16]! +
    HEX16[s5 & 0xffff]! +
    HEX16[s6 >>> 16]! +
    HEX16[s6 & 0xffff]! +
    HEX16[s7 >>> 16]! +
    HEX16[s7 & 0xffff]!
  )
}

/** 计算 UTF-8 字符串的 SHA-256 十六进制摘要。 */
export function fastSha256Hex(input: string): string {
  const len = input.length
  // 单块纯 ASCII 超短消息（<= 55 字节）直接走 1 次 JIT 块压缩，免 C++ FFI
  if (len <= 55) {
    let ascii = true
    for (let i = 0; i < len; i += 1) {
      const c = input.charCodeAt(i)
      if (c >= 0x80) {
        ascii = false
        break
      }
      SHORT_BYTES[i] = c
    }
    if (ascii) {
      SHORT_BYTES[len] = 0x80
      SHORT_BYTES.fill(0, len + 1, 60)
      const bits = len * 8
      SHORT_BYTES[60] = (bits >>> 24) & 0xff
      SHORT_BYTES[61] = (bits >>> 16) & 0xff
      SHORT_BYTES[62] = (bits >>> 8) & 0xff
      SHORT_BYTES[63] = bits & 0xff
      STATE[0] = H0_0
      STATE[1] = H0_1
      STATE[2] = H0_2
      STATE[3] = H0_3
      STATE[4] = H0_4
      STATE[5] = H0_5
      STATE[6] = H0_6
      STATE[7] = H0_7
      compressBlocks(STATE, SHORT_BYTES, 64)
      return stateToHex(STATE)
    }
  }
  // 多块消息直接走 Node 单次硬件 SHA-NI
  return nativeSha256Hex(input)
}

export type PreparedHmacKey = {
  readonly rawKeySnapshot: Buffer
  readonly ipadMid: Int32Array
  readonly opadMid: Int32Array
  readonly ipadScratch: Buffer
  readonly outerBuf: Buffer
}

const BUFFER_HMAC_CACHE = new WeakMap<Buffer, PreparedHmacKey>()
const STRING_HMAC_CACHE = new Map<string, PreparedHmacKey>()

function createPreparedHmacKey(keyBuf: Buffer): PreparedHmacKey {
  const rawKeySnapshot = Buffer.from(keyBuf)
  const k0 = keyBuf.length > 64 ? nativeSha256Buf(keyBuf) : keyBuf
  const ipad = Buffer.alloc(64, 0x36)
  const opad = Buffer.alloc(64, 0x5c)
  for (let i = 0; i < k0.length; i += 1) {
    const b = k0[i]!
    ipad[i] = 0x36 ^ b
    opad[i] = 0x5c ^ b
  }

  const ipadMid = new Int32Array([H0_0, H0_1, H0_2, H0_3, H0_4, H0_5, H0_6, H0_7])
  compressBlocks(ipadMid, ipad, 64)

  const opadMid = new Int32Array([H0_0, H0_1, H0_2, H0_3, H0_4, H0_5, H0_6, H0_7])
  compressBlocks(opadMid, blockOf(opad), 64)

  const ipadScratch = Buffer.allocUnsafe(8_192)
  ipad.copy(ipadScratch, 0)

  const outerBuf = Buffer.allocUnsafe(96)
  opad.copy(outerBuf, 0)

  return {
    rawKeySnapshot,
    ipadMid,
    opadMid,
    ipadScratch,
    outerBuf,
  }
}

function blockOf(buf: Buffer): Uint8Array {
  return buf
}

export function getPreparedHmacKey(hmacKey: Buffer | string): PreparedHmacKey {
  if (typeof hmacKey === 'string') {
    let hit = STRING_HMAC_CACHE.get(hmacKey)
    if (hit === undefined) {
      if (STRING_HMAC_CACHE.size >= 64) STRING_HMAC_CACHE.clear()
      hit = createPreparedHmacKey(Buffer.from(hmacKey, 'utf8'))
      STRING_HMAC_CACHE.set(hmacKey, hit)
    }
    return hit
  }
  let hit = BUFFER_HMAC_CACHE.get(hmacKey)
  if (hit === undefined || !hit.rawKeySnapshot.equals(hmacKey)) {
    hit = createPreparedHmacKey(hmacKey)
    BUFFER_HMAC_CACHE.set(hmacKey, hit)
  }
  return hit
}

/**
 * 计算域分隔 HMAC-SHA256：`HMAC-SHA256(hmacKey, domainAscii + messageUtf8)`，返回 64 位小写 hex。
 *
 * I20 纪律：绝不缓存/记忆 `message` 明文（如 `hmacSensitiveParam` 的密码/OTP），
 * 且在每次压缩后立即清零暂存明文字节的草稿缓冲区间。
 */
export function fastDomainHmacSha256Hex(
  hmacKey: Buffer | string,
  domainBytes: Uint8Array,
  domainStr: string,
  message: string,
): string {
  const pre = getPreparedHmacKey(hmacKey)
  const msgLen = message.length
  const domLen = domainBytes.length
  let digestHex: string | undefined

  // 超短纯 ASCII 消息（总内层尾长 <= 119 字节，最多 2 个内层块 + 1 个外层块）：走零 FFI 预计算中间态路径
  if (domLen + msgLen <= 119) {
    let ascii = true
    for (let i = 0; i < domLen; i += 1) SHORT_BYTES[i] = domainBytes[i]!
    for (let i = 0; i < msgLen; i += 1) {
      const c = message.charCodeAt(i)
      if (c >= 0x80) {
        ascii = false
        break
      }
      SHORT_BYTES[domLen + i] = c
    }
    if (ascii) {
      const innerLen = domLen + msgLen
      SHORT_BYTES[innerLen] = 0x80
      const paddedLen = innerLen <= 55 ? 64 : 128
      SHORT_BYTES.fill(0, innerLen + 1, paddedLen - 4)
      const totalBits = (64 + innerLen) * 8
      SHORT_BYTES[paddedLen - 4] = (totalBits >>> 24) & 0xff
      SHORT_BYTES[paddedLen - 3] = (totalBits >>> 16) & 0xff
      SHORT_BYTES[paddedLen - 2] = (totalBits >>> 8) & 0xff
      SHORT_BYTES[paddedLen - 1] = totalBits & 0xff

      const ipadMid = pre.ipadMid
      STATE[0] = ipadMid[0]!
      STATE[1] = ipadMid[1]!
      STATE[2] = ipadMid[2]!
      STATE[3] = ipadMid[3]!
      STATE[4] = ipadMid[4]!
      STATE[5] = ipadMid[5]!
      STATE[6] = ipadMid[6]!
      STATE[7] = ipadMid[7]!
      compressBlocks(STATE, SHORT_BYTES, paddedLen)
      SHORT_BYTES.fill(0, 0, paddedLen)

      W[0] = STATE[0]!
      W[1] = STATE[1]!
      W[2] = STATE[2]!
      W[3] = STATE[3]!
      W[4] = STATE[4]!
      W[5] = STATE[5]!
      W[6] = STATE[6]!
      W[7] = STATE[7]!
      W[8] = 0x80000000 | 0
      W[9] = 0
      W[10] = 0
      W[11] = 0
      W[12] = 0
      W[13] = 0
      W[14] = 0
      W[15] = 768

      const opadMid = pre.opadMid
      STATE[0] = opadMid[0]!
      STATE[1] = opadMid[1]!
      STATE[2] = opadMid[2]!
      STATE[3] = opadMid[3]!
      STATE[4] = opadMid[4]!
      STATE[5] = opadMid[5]!
      STATE[6] = opadMid[6]!
      STATE[7] = opadMid[7]!
      compressW(STATE, W, K)
      digestHex = stateToHex(STATE)
    } else {
      SHORT_BYTES.fill(0, 0, domLen + msgLen)
    }
  }

  if (digestHex === undefined) {
    // 多块消息：走预置 ipad 草稿缓冲 + Node 单次硬件 SHA-NI
    const prefixLen = 64 + domLen
    const scratch = pre.ipadScratch
    if (prefixLen + msgLen * 3 <= scratch.length) {
      for (let i = 0; i < domLen; i += 1) scratch[64 + i] = domainBytes[i]!
      const written = scratch.write(message, prefixLen, 'utf8')
      const end = prefixLen + written
      const innerDigest = nativeSha256Buf(scratch.subarray(0, end))
      scratch.fill(0, 64, end)
      innerDigest.copy(pre.outerBuf, 64)
      digestHex = nativeSha256Hex(pre.outerBuf)
    } else {
      digestHex = nodeCrypto
        .createHmac('sha256', pre.rawKeySnapshot)
        .update(domainStr, 'utf8')
        .update(message, 'utf8')
        .digest('hex')
    }
  }

  return digestHex
}

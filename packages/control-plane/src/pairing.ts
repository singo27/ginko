/**
 * 配对服务：harness 接入的唯一凭证发放 / 校验入口。
 *
 * 权威出处：`docs/design/02-control/mcp-protocol.md` §1（令牌握手）、
 * `docs/design/02-control/security.md` S8（配对物料）、`docs/design/01-browser/browser-shell.md` §4.2（配对向导）。
 *
 * 铁律：
 * - 明文令牌**只在创建当次返回一次**，数据库只存 `sha256(token)`；
 * - 每个 harness 独立令牌、可单独吊销；吊销后下一次调用返回 `PAIRING_INVALID`；
 * - 令牌不进入审计 / 日志 / 数据目录。
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { GinkoError } from '@ginko/browser-core'
import type { BrowserStore, Clock, PairingRecord } from '@ginko/browser-core'

export type HarnessKind = PairingRecord['harnessKind']

export type CreatePairingInput = {
  displayName: string
  harnessKind: HarnessKind
}

export type CreatedPairing = {
  pairing: PairingRecord
  /** 明文令牌：只在本次返回，调用方负责写入客户端配置；服务端不再持有。 */
  token: string
}

const HARNESS_KINDS: readonly HarnessKind[] = ['claude-code', 'codex', 'cursor', 'generic', 'companion']
const DISPLAY_NAME_MAX = 64
/** `last_seen_at` 写库节流间隔（毫秒）：避免每次 HTTP MCP 请求都触发 SQLite 写入放大。 */
export const PAIRING_LAST_SEEN_THROTTLE_MS = 60_000

/** 判定配对记录是否为插件伴生进程内部凭据（0032 / 决策 0067）。 */
export function isCompanionPairing(pairing: Pick<PairingRecord, 'harnessKind'> | null | undefined): boolean {
  return pairing?.harnessKind === 'companion'
}

export type PairingServiceOptions = {
  store: BrowserStore
  clock: Clock
  /** 令牌随机源（测试可注入确定性实现）。 */
  randomBytes?: (size: number) => Buffer
}

export class PairingService {
  private readonly store: BrowserStore
  private readonly clock: Clock
  private readonly random: (size: number) => Buffer
  private readonly lastSeenWrittenAt = new Map<string, number>()

  constructor(options: PairingServiceOptions) {
    this.store = options.store
    this.clock = options.clock
    this.random = options.randomBytes ?? ((size) => randomBytes(size))
  }

  /** 新建配对：生成高熵令牌（`ginko_pat_<random>`），只落 sha256。 */
  create(input: CreatePairingInput): CreatedPairing {
    const displayName = input.displayName.trim()
    if (displayName === '' || [...displayName].length > DISPLAY_NAME_MAX) {
      throw new GinkoError('INVALID_INPUT', `displayName 长度必须在 1..${DISPLAY_NAME_MAX} 字符`)
    }
    if (!HARNESS_KINDS.includes(input.harnessKind)) {
      throw new GinkoError('INVALID_INPUT', `未知 harnessKind：${String(input.harnessKind)}`)
    }
    const token = `ginko_pat_${this.random(32).toString('base64url')}`
    const now = this.clock.now()
    const clientId = `harness:${this.random(9).toString('hex')}`
    const pairing: PairingRecord = {
      clientId,
      displayName,
      harnessKind: input.harnessKind,
      tokenSha256: sha256Hex(token),
      createdAt: now,
      lastSeenAt: null,
      revokedAt: null,
    }
    this.store.insertPairing(pairing)
    return { pairing, token }
  }

  list(): PairingRecord[] {
    return this.store.listPairings()
  }

  revoke(clientId: string): void {
    this.lastSeenWrittenAt.delete(clientId)
    this.store.revokePairing(clientId, this.clock.now())
  }

  /** 彻底删除已吊销配对（未吊销拒绝，必须先 revoke 以断连并回收 Grant / 借出标签）。 */
  delete(clientId: string): void {
    this.lastSeenWrittenAt.delete(clientId)
    this.store.deletePairing(clientId)
  }

  /** 校验令牌并返回配对身份；未知 / 已吊销一律返回 null（调用方转 PAIRING_INVALID）。`last_seen_at` 按 60s 节流落库。 */
  authenticate(token: string): PairingRecord | null {
    if (typeof token !== 'string' || !token.startsWith('ginko_pat_')) return null
    const expectedHash = sha256Hex(token)
    const pairing = this.store.getPairingByTokenHash(expectedHash)
    if (pairing === null || pairing.revokedAt !== null) return null
    const actualBuf = Buffer.from(pairing.tokenSha256, 'utf8')
    const expectedBuf = Buffer.from(expectedHash, 'utf8')
    if (actualBuf.length !== expectedBuf.length || !timingSafeEqual(actualBuf, expectedBuf)) return null
    const now = this.clock.now()
    const prevWritten = this.lastSeenWrittenAt.get(pairing.clientId)
    if (prevWritten === undefined || now - prevWritten >= PAIRING_LAST_SEEN_THROTTLE_MS) {
      this.store.markPairingSeen(pairing.clientId, now)
      this.lastSeenWrittenAt.set(pairing.clientId, now)
      return { ...pairing, lastSeenAt: now }
    }
    return { ...pairing, lastSeenAt: pairing.lastSeenAt ?? prevWritten }
  }

  /** 全部已吊销 / 已存在 clientId（诊断与向导使用）。 */
  get(clientId: string): PairingRecord | null {
    return this.store.getPairing(clientId)
  }
}

/** sha256 十六进制（令牌与敏感值 HMAC 之外的通用哈希）。 */
export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

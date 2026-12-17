/**
 * 配对服务单测（mcp-protocol §1 / security.md S8）：令牌只存 sha256、吊销即时生效。
 */
import { describe, expect, it } from 'vitest'
import { MemoryBrowserStore } from '@ginko/browser-core'
import { ManualClock } from '@ginko/browser-core'
import { PairingService, sha256Hex } from '../src/pairing'
import { GinkoError } from '@ginko/browser-core'

function setup() {
  const store = new MemoryBrowserStore()
  const clock = new ManualClock(1_700_000_000_000)
  let counter = 0
  const pairing = new PairingService({
    store,
    clock,
    randomBytes: (size) => Buffer.alloc(size, ++counter),
  })
  return { store, clock, pairing }
}

describe('PairingService：令牌发放与鉴权', () => {
  it('创建配对：令牌只返回一次、库中只存 sha256', () => {
    const { store, pairing } = setup()
    const created = pairing.create({ displayName: '运营主力 Claude', harnessKind: 'claude-code' })
    expect(created.token.startsWith('ginko_pat_')).toBe(true)
    expect(created.pairing.clientId.startsWith('harness:')).toBe(true)
    const record = store.getPairing(created.pairing.clientId)
    expect(record).not.toBeNull()
    expect(record?.tokenSha256).toBe(sha256Hex(created.token))
    expect(JSON.stringify(record)).not.toContain(created.token)
  })

  it('令牌握手成功并更新 lastSeenAt', () => {
    const { pairing, clock } = setup()
    const created = pairing.create({ displayName: 'Cursor', harnessKind: 'cursor' })
    clock.advance(5_000)
    const authenticated = pairing.authenticate(created.token)
    expect(authenticated?.clientId).toBe(created.pairing.clientId)
    expect(authenticated?.lastSeenAt).toBe(clock.now())
  })

  it('吊销后握手立即失败；未知令牌 / 非法格式返回 null', () => {
    const { pairing } = setup()
    const created = pairing.create({ displayName: 'Codex', harnessKind: 'codex' })
    pairing.revoke(created.pairing.clientId)
    expect(pairing.authenticate(created.token)).toBeNull()
    expect(pairing.authenticate('ginko_pat_unknown')).toBeNull()
    expect(pairing.authenticate('not-a-token')).toBeNull()
  })

  it('delete 只允许删除已吊销凭据；未吊销拒绝，删除后不可查', () => {
    const { pairing } = setup()
    const created = pairing.create({ displayName: '通用 MCP 接入', harnessKind: 'generic' })
    expect(() => pairing.delete(created.pairing.clientId)).toThrow(GinkoError)
    pairing.revoke(created.pairing.clientId)
    pairing.delete(created.pairing.clientId)
    expect(pairing.get(created.pairing.clientId)).toBeNull()
    expect(pairing.list()).toEqual([])
  })

  it('名称 / 类型校验', () => {
    const { pairing } = setup()
    expect(() => pairing.create({ displayName: '   ', harnessKind: 'generic' })).toThrow(GinkoError)
    expect(() => pairing.create({ displayName: 'x', harnessKind: 'vscode' as unknown as 'generic' })).toThrow(
      GinkoError,
    )
  })
})

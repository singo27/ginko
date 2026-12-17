/**
 * MCP `initialize` 代次协商单测。
 *
 * 真实 harness（Claude Code / Cursor 等官方 MCP SDK v2 客户端）先探测 modern `server/discover`，
 * 未实现时回退 legacy `initialize` 并请求 `2025-11-25`。服务端若固定回 `2026-07-28`，
 * 客户端会以「Server's protocol version is not supported」拒绝连接。
 */
import { describe, expect, it } from 'vitest'
import {
  LEGACY_MCP_PROTOCOL_VERSIONS,
  MCP_PROTOCOL_VERSION,
  negotiateMcpProtocolVersion,
} from '../../src/adapters/mcp/mcp-server'

describe('MCP initialize 代次协商', () => {
  it('回显客户端请求的 legacy 代次（真实 harness 回退路径）', () => {
    for (const version of LEGACY_MCP_PROTOCOL_VERSIONS) {
      expect(negotiateMcpProtocolVersion(version)).toBe(version)
    }
    expect(LEGACY_MCP_PROTOCOL_VERSIONS[0]).toBe('2025-11-25')
  })

  it('未知 / 缺省 / 非字符串回退最新 legacy 代次（不回显 modern 修订）', () => {
    expect(negotiateMcpProtocolVersion(undefined)).toBe('2025-11-25')
    expect(negotiateMcpProtocolVersion(42)).toBe('2025-11-25')
    expect(negotiateMcpProtocolVersion('1999-01-01')).toBe('2025-11-25')
    expect(negotiateMcpProtocolVersion(MCP_PROTOCOL_VERSION)).toBe('2025-11-25')
  })
})

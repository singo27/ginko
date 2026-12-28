import { describe, expect, it } from 'vitest'
import { SHELL_OUTBOUND_PROTOCOL_VERSION } from '@ginko/desktop-contracts'
import { isCompatibleShellProtocol, protocolMismatchMessage } from '../../src/shell/protocol-guard'

describe('shell protocol guard', () => {
  it('welcome.protocolVersion 必须等于 SHELL_OUTBOUND_PROTOCOL_VERSION', () => {
    expect(isCompatibleShellProtocol(SHELL_OUTBOUND_PROTOCOL_VERSION)).toBe(true)
    expect(isCompatibleShellProtocol(SHELL_OUTBOUND_PROTOCOL_VERSION + 1)).toBe(false)
    expect(protocolMismatchMessage(99)).toContain('期望 1')
    expect(protocolMismatchMessage(99)).toContain('实际 99')
  })
})

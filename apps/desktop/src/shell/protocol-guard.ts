/**
 * 壳层出站协议版本守卫（`docs/design/01-browser/window-and-surface.md` §9）：不匹配时 fail-fast。
 */
import { SHELL_OUTBOUND_PROTOCOL_VERSION } from '@ginko/desktop-contracts'

export function isCompatibleShellProtocol(protocolVersion: number): boolean {
  return protocolVersion === SHELL_OUTBOUND_PROTOCOL_VERSION
}

export function protocolMismatchMessage(actual: number): string {
  return `壳层协议版本不匹配（期望 ${SHELL_OUTBOUND_PROTOCOL_VERSION}，实际 ${actual}）。请升级应用后重试。`
}

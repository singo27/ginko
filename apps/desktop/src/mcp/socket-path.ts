/**
 * 本机 MCP Socket 路径解析（跨平台单一真源）。
 *
 * - macOS / Linux：`<userData>/mcp.sock`（`0600`）；
 * - Windows：`\\.\pipe\ginko-mcp-<installId>` 命名管道（每安装随机名 + 当前用户 ACL，
 *   不使用用户名或固定名，见 `mcp-protocol.md` §1 / `security.md` S8）。
 */
import { randomBytes } from 'node:crypto'

export const MCP_INSTALL_ID_SETTING_KEY = 'mcpInstallId'

/** 生成每安装随机的管道标识（小写十六进制）。 */
export function generateInstallId(random: (size: number) => Buffer = randomBytes): string {
  return random(8).toString('hex')
}

/**
 * 解析本机 MCP 端点路径。
 * @param platform `process.platform`（测试注入）
 * @param userDataDir `<userData>` 目录
 * @param installId Windows 命名管道需要；缺省时用调用方保证已生成的值
 */
export function resolveMcpEndpointPath(platform: NodeJS.Platform, userDataDir: string, installId: string): string {
  if (platform === 'win32') {
    if (!/^[a-z0-9]{8,64}$/.test(installId)) {
      throw new Error(`非法 installId：${installId}`)
    }
    return `\\\\.\\pipe\\ginko-mcp-${installId}`
  }
  const base = userDataDir.endsWith('/') ? userDataDir.slice(0, -1) : userDataDir
  return `${base}/mcp.sock`
}

/** 端点是否 Unix Domain Socket（需要 chmod / unlink）。 */
export function isUnixSocketPath(platform: NodeJS.Platform): boolean {
  return platform !== 'win32'
}

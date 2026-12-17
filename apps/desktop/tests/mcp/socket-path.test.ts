/** 本机 MCP 端点路径单测（跨平台命名与安全约束）。 */
import { describe, expect, it } from 'vitest'
import { generateInstallId, isUnixSocketPath, resolveMcpEndpointPath } from '../../src/mcp/socket-path'

describe('MCP 端点路径解析', () => {
  it('macOS / Linux 使用 userData 下的 mcp.sock', () => {
    expect(resolveMcpEndpointPath('darwin', '/Users/x/Library/Application Support/Ginko', 'abcd1234')).toBe(
      '/Users/x/Library/Application Support/Ginko/mcp.sock',
    )
    expect(resolveMcpEndpointPath('linux', '/home/x/.config/ginko', 'abcd1234')).toBe('/home/x/.config/ginko/mcp.sock')
    expect(isUnixSocketPath('darwin')).toBe(true)
    expect(isUnixSocketPath('linux')).toBe(true)
  })

  it('Windows 使用每安装随机命名管道，不暴露用户名', () => {
    const path = resolveMcpEndpointPath('win32', 'C:\\Users\\x\\AppData', 'a1b2c3d4')
    expect(path).toBe('\\\\.\\pipe\\ginko-mcp-a1b2c3d4')
    expect(path.includes('Users')).toBe(false)
    expect(isUnixSocketPath('win32')).toBe(false)
    expect(() => resolveMcpEndpointPath('win32', 'C:\\x', 'BAD ID')).toThrow()
  })

  it('installId 生成小写十六进制且长度合规', () => {
    let counter = 0
    const installId = generateInstallId((size) => Buffer.alloc(size, ++counter))
    expect(installId).toMatch(/^[a-f0-9]{16}$/)
  })
})

/**
 * 本机回环 MCP Streamable HTTP 端口状态投影与热重绑（0025）。
 */
import type { Context } from '../../bedrock/api'
import { GinkoError } from '@ginko/browser-core'
import type { McpHttpRuntimeStatus } from '@ginko/desktop-contracts'
import { DEFAULT_MCP_HTTP_PORT } from '../../../adapters/mcp/http-transport'
import { removeMcpRuntimeInfo, writeMcpRuntimeInfo } from '../../../mcp/runtime-info'
import { logRecord } from '../../diagnostics'
import type { McpServerService } from '../../bedrock/api'

export const MCP_HTTP_PORT_SETTING_KEY = 'mcp.httpPort'

export function syncMcpRuntimeFile(ctx: Context, mcpServer: McpServerService): void {
  const { paths, clock, logger } = ctx.core
  if (paths.userDataDir === '') return
  const status = buildMcpHttpStatus(ctx, mcpServer)
  try {
    writeMcpRuntimeInfo(paths.userDataDir, {
      pid: process.pid,
      httpUrl: status.url,
      configuredPort: status.configuredPort,
      actualPort: status.actualPort,
      portFallback: status.portFallback,
      socketPath: paths.mcpSocketPath,
      updatedAt: clock.now(),
    })
  } catch (error) {
    logger?.write(
      logRecord({
        level: 'warn',
        subsystem: 'mcp.server',
        event: 'runtime_info.write_failed',
        msg: '写入 mcp-runtime.json 失败',
        data: { error: error instanceof Error ? error.message : String(error) },
      }),
    )
  }
}

export function clearMcpRuntimeFile(userDataDir: string): void {
  if (userDataDir === '') return
  removeMcpRuntimeInfo(userDataDir, process.pid)
}

export function buildMcpHttpStatus(ctx: Context, mcpServer: McpServerService): McpHttpRuntimeStatus {
  const { paths } = ctx.core
  const disabledByEnv = paths.mcpHttpDisabledByEnv === true
  const overriddenByEnv = paths.mcpHttpOverriddenByEnv === true
  const url = mcpServer.httpUrl ?? paths.mcpHttpUrl ?? ''
  const actualPort = mcpServer.httpPort ?? null
  const configuredPort =
    mcpServer.httpConfiguredPort ?? (typeof paths.mcpHttpPort === 'number' ? paths.mcpHttpPort : DEFAULT_MCP_HTTP_PORT)
  const portFallback = mcpServer.httpPortFallback === true
  return {
    enabled: url !== '' && actualPort !== null,
    url,
    configuredPort,
    actualPort,
    portFallback,
    disabledByEnv,
    overriddenByEnv,
  }
}

export async function setMcpHttpPort(
  ctx: Context,
  mcpServer: McpServerService,
  port: number,
): Promise<{ mcpHttp: McpHttpRuntimeStatus }> {
  if (ctx.core.paths.mcpHttpDisabledByEnv === true || ctx.core.paths.mcpHttpOverriddenByEnv === true) {
    throw new GinkoError('INVALID_INPUT', '当前端口由环境变量 GINKO_MCP_HTTP_PORT 控制，无法在设置中修改')
  }
  if (!Number.isInteger(port) || port < 1024 || port > 65_535) {
    throw new GinkoError('INVALID_INPUT', '端口必须是 1024–65535 之间的整数')
  }
  if (typeof mcpServer.rebindHttpPort !== 'function') {
    throw new GinkoError('STAGE_UNAVAILABLE', '当前运行环境不支持热重绑 MCP HTTP 端口')
  }
  const bound = await mcpServer.rebindHttpPort(port)
  ctx.core.paths.mcpHttpPort = port
  ctx.core.paths.mcpHttpUrl = bound.url
  ctx.core.store.setSetting(MCP_HTTP_PORT_SETTING_KEY, port, ctx.core.clock.now())
  syncMcpRuntimeFile(ctx, mcpServer)
  ctx.core.onAudit({ type: 'mcp_http_port_updated', port, actualPort: bound.actualPort })
  ctx.windowManager.broadcastAll()
  return { mcpHttp: buildMcpHttpStatus(ctx, mcpServer) }
}

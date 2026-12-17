/**
 * 本机运行态描述文件（`<userData>/mcp-runtime.json`，`0600`）：
 * 供 `ginko mcp status` 与 `ginko mcp` stdio 兜底发现活跃端口、UDS / Win 管道与进程状态。
 *
 * 安全红线（S1 / 0025）：严禁写入任何 Bearer Token、配对秘钥或凭据。
 */
import { chmodSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const MCP_RUNTIME_FILE_NAME = 'mcp-runtime.json'

export type McpRuntimeInfo = {
  pid: number
  httpUrl: string
  configuredPort: number
  actualPort: number | null
  portFallback: boolean
  socketPath: string
  updatedAt: number
}

export function resolveDefaultUserDataDir(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string {
  const explicit = env.GINKO_USER_DATA_DIR?.trim()
  if (explicit !== undefined && explicit !== '') return explicit
  const appDirName = env.GINKO_DEV === '1' ? 'Ginko-Dev' : 'Ginko'
  if (platform === 'darwin') {
    return join(home, 'Library', 'Application Support', appDirName)
  }
  if (platform === 'win32') {
    const appData = env.APPDATA?.trim() || join(home, 'AppData', 'Roaming')
    return join(appData, appDirName)
  }
  const xdgConfig = env.XDG_CONFIG_HOME?.trim() || join(home, '.config')
  return join(xdgConfig, appDirName)
}

export function runtimeInfoPathFor(userDataDir: string): string {
  return join(userDataDir, MCP_RUNTIME_FILE_NAME)
}

export function writeMcpRuntimeInfo(userDataDir: string, info: McpRuntimeInfo): string {
  mkdirSync(userDataDir, { recursive: true, mode: 0o700 })
  const target = runtimeInfoPathFor(userDataDir)
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`
  // 白名单序列化，物理杜绝意外字段（尤其是令牌）落盘。
  const sanitized: McpRuntimeInfo = {
    pid: info.pid,
    httpUrl: info.httpUrl,
    configuredPort: info.configuredPort,
    actualPort: info.actualPort,
    portFallback: info.portFallback,
    socketPath: info.socketPath,
    updatedAt: info.updatedAt,
  }
  writeFileSync(tmp, `${JSON.stringify(sanitized, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  if (process.platform !== 'win32') {
    try {
      chmodSync(tmp, 0o600)
    } catch {
      // 忽略不支持 chmod 的文件系统
    }
  }
  renameSync(tmp, target)
  return target
}

export function readMcpRuntimeInfo(userDataDir: string): McpRuntimeInfo | null {
  try {
    const raw = readFileSync(runtimeInfoPathFor(userDataDir), 'utf8')
    const parsed = JSON.parse(raw) as Partial<McpRuntimeInfo>
    if (
      typeof parsed.pid !== 'number' ||
      !Number.isInteger(parsed.pid) ||
      parsed.pid <= 0 ||
      typeof parsed.httpUrl !== 'string' ||
      typeof parsed.configuredPort !== 'number' ||
      (parsed.actualPort !== null && typeof parsed.actualPort !== 'number') ||
      typeof parsed.portFallback !== 'boolean' ||
      typeof parsed.socketPath !== 'string' ||
      typeof parsed.updatedAt !== 'number'
    ) {
      return null
    }
    return {
      pid: parsed.pid,
      httpUrl: parsed.httpUrl,
      configuredPort: parsed.configuredPort,
      actualPort: parsed.actualPort,
      portFallback: parsed.portFallback,
      socketPath: parsed.socketPath,
      updatedAt: parsed.updatedAt,
    }
  } catch {
    return null
  }
}

export function removeMcpRuntimeInfo(userDataDir: string, expectedPid?: number): void {
  if (expectedPid !== undefined) {
    const current = readMcpRuntimeInfo(userDataDir)
    if (current !== null && current.pid !== expectedPid) return
  }
  try {
    unlinkSync(runtimeInfoPathFor(userDataDir))
  } catch {
    // 已删除或不存在均忽略
  }
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

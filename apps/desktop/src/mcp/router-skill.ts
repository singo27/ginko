/**
 * 本机常见 AI Agent 目录的极薄 Router Skill 探测与安全写入引擎（0032 P1 / Stage L3 符号链接加固）。
 *
 * 供 `ginko-cli.ts`（CLI 轨道）与 `control-mcp`（设置页 GUI 轨道）共用：
 * - 零 Electron 依赖、零商业插件词；
 * - 严格按 `GINKO_ROUTER_SKILL_MARKER` 判定托管所有权，默认严禁覆写用户自写或第三方文件；
 * - 全链路 `lstatSync` 检查符号链接，绝不跟随或覆写任何符号链接（即使 `--force` 也拒绝）；
 * - 已同步目录再次写入幂等返回 `unchanged`。
 */
import { randomUUID } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import {
  buildGinkoRouterSkillMarkdown,
  GINKO_ROUTER_SKILL_MARKER,
  ROUTER_SKILL_AGENT_IDS,
  type RouterSkillAgentId,
  type RouterSkillSyncResult,
  type RouterSkillTargetStatus,
} from '@ginko/desktop-contracts'

type TargetSpec = {
  readonly agentId: RouterSkillAgentId
  readonly label: string
  readonly rootSegments: readonly string[]
}

const TARGET_SPECS: readonly TargetSpec[] = [
  { agentId: 'claude-code', label: 'Claude Code', rootSegments: ['.claude'] },
  { agentId: 'codex', label: 'Codex', rootSegments: ['.codex'] },
  { agentId: 'cursor', label: 'Cursor', rootSegments: ['.cursor'] },
  { agentId: 'antigravity', label: 'Antigravity', rootSegments: ['.gemini', 'antigravity'] },
  { agentId: 'agents-shared', label: '通用 Agent 目录', rootSegments: ['.agents'] },
]

export function isRouterSkillAgentId(value: string): value is RouterSkillAgentId {
  return (ROUTER_SKILL_AGENT_IDS as readonly string[]).includes(value)
}

function isExistingDirectory(dirPath: string): boolean {
  try {
    return statSync(dirPath).isDirectory()
  } catch {
    return false
  }
}

function lstatSafe(filePath: string) {
  try {
    return lstatSync(filePath)
  } catch {
    return null
  }
}

function hasSymlinkInChain(baseHomeDir: string, relativeSegments: readonly string[]): boolean {
  let cursor = baseHomeDir
  for (const segment of relativeSegments) {
    cursor = join(cursor, segment)
    const st = lstatSafe(cursor)
    if (st !== null && st.isSymbolicLink()) return true
  }
  return false
}

/** 原子安全写入：同目录 `O_EXCL|O_NOFOLLOW` 临时文件 + 落盘前再复核目标非符号链接 + 原子 rename。 */
export function writeFileAtomicNoFollow(targetPath: string, content: string, mode = 0o644): void {
  const existing = lstatSafe(targetPath)
  if (existing !== null && existing.isSymbolicLink()) {
    throw new Error(`检测到符号链接路径，拒绝写入：${targetPath}`)
  }
  const dir = dirname(targetPath)
  const tmpPath = join(dir, `.${basename(targetPath)}.tmp-${process.pid}-${randomUUID()}`)
  const openFlags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0)
  let fd: number | null = null
  try {
    fd = openSync(tmpPath, openFlags, mode)
    writeFileSync(fd, content, 'utf8')
    closeSync(fd)
    fd = null
    if (process.platform !== 'win32') {
      try {
        chmodSync(tmpPath, mode)
      } catch {
        // 忽略个别文件系统不支持 chmod
      }
    }
    const targetBeforeRename = lstatSafe(targetPath)
    if (targetBeforeRename !== null && targetBeforeRename.isSymbolicLink()) {
      throw new Error(`检测到符号链接路径，拒绝写入：${targetPath}`)
    }
    renameSync(tmpPath, targetPath)
  } catch (error) {
    if (fd !== null) {
      try {
        closeSync(fd)
      } catch {
        // ignore
      }
    }
    try {
      unlinkSync(tmpPath)
    } catch {
      // ignore
    }
    throw error
  }
}

function normalizeNewlines(text: string): string {
  return text.replace(/\r\n/g, '\n')
}

function inspectSingleTarget(spec: TargetSpec, baseHomeDir: string, expectedMarkdown: string): RouterSkillTargetStatus {
  const relativeSegments = [...spec.rootSegments, 'skills', 'ginko', 'SKILL.md']
  const rootDir = join(baseHomeDir, ...spec.rootSegments)
  const targetPath = join(baseHomeDir, ...relativeSegments)
  const detected = isExistingDirectory(rootDir)

  if (hasSymlinkInChain(baseHomeDir, relativeSegments)) {
    return {
      agentId: spec.agentId,
      label: spec.label,
      rootDir,
      targetPath,
      detected,
      status: 'conflict',
    }
  }

  const stat = lstatSafe(targetPath)
  if (stat === null) {
    return {
      agentId: spec.agentId,
      label: spec.label,
      rootDir,
      targetPath,
      detected,
      status: 'missing',
    }
  }

  let status: RouterSkillTargetStatus['status'] = 'conflict'
  try {
    if (stat.isFile()) {
      const existing = normalizeNewlines(readFileSync(targetPath, 'utf8'))
      if (existing === expectedMarkdown) {
        status = 'synced'
      } else if (existing.includes(GINKO_ROUTER_SKILL_MARKER)) {
        status = 'outdated'
      } else {
        status = 'conflict'
      }
    }
  } catch {
    status = 'conflict'
  }

  return {
    agentId: spec.agentId,
    label: spec.label,
    rootDir,
    targetPath,
    detected,
    status,
  }
}

/** 只读探测 5 个常见本机 Agent 技能目录的存在性与 Ginko Router Skill 同步状态。 */
export function inspectRouterSkillTargets(options?: { homeDir?: string }): RouterSkillTargetStatus[] {
  const baseHomeDir = options?.homeDir ?? homedir()
  const expectedMarkdown = normalizeNewlines(buildGinkoRouterSkillMarkdown())
  return TARGET_SPECS.map((spec) => inspectSingleTarget(spec, baseHomeDir, expectedMarkdown))
}

/**
 * 按选定 `agentIds` 显式写入极薄 Ginko Router Skill：
 * - 任一路径段为符号链接时无条件拒绝（返回 `outcome: 'error'`，即使 `--force` 也不跟随符号链接）；
 * - 已同步直接返回 `unchanged`（幂等）；
 * - 存在且不含 `GINKO_ROUTER_SKILL_MARKER` 时默认返回 `skipped_conflict`（仅 `force === true` 才覆写）；
 * - 缺失或已过期（含托管标记）则建目录并写入最新正文，返回 `written`。
 */
export function syncRouterSkillTargets(
  agentIds: readonly RouterSkillAgentId[],
  options?: { homeDir?: string; force?: boolean },
): { results: RouterSkillSyncResult[]; targets: RouterSkillTargetStatus[] } {
  const baseHomeDir = options?.homeDir ?? homedir()
  const force = options?.force === true
  const expectedMarkdown = normalizeNewlines(buildGinkoRouterSkillMarkdown())

  const uniqueIds: RouterSkillAgentId[] = []
  for (const id of agentIds) {
    if (isRouterSkillAgentId(id) && !uniqueIds.includes(id)) {
      uniqueIds.push(id)
    }
  }

  const specById = new Map<RouterSkillAgentId, TargetSpec>(TARGET_SPECS.map((spec) => [spec.agentId, spec]))
  const results: RouterSkillSyncResult[] = []

  for (const agentId of uniqueIds) {
    const spec = specById.get(agentId)
    if (spec === undefined) continue
    const relativeSegments = [...spec.rootSegments, 'skills', 'ginko', 'SKILL.md']
    const targetPath = join(baseHomeDir, ...relativeSegments)
    if (hasSymlinkInChain(baseHomeDir, relativeSegments)) {
      results.push({
        agentId,
        targetPath,
        outcome: 'error',
        message: '检测到符号链接路径，出于安全考虑拒绝写入',
      })
      continue
    }
    const current = inspectSingleTarget(spec, baseHomeDir, expectedMarkdown)
    if (current.status === 'synced') {
      results.push({ agentId, targetPath: current.targetPath, outcome: 'unchanged' })
      continue
    }
    if (current.status === 'conflict' && !force) {
      results.push({
        agentId,
        targetPath: current.targetPath,
        outcome: 'skipped_conflict',
        message: '路径已存在非 Ginko 托管文件，已自动保护跳过',
      })
      continue
    }
    try {
      mkdirSync(dirname(current.targetPath), { recursive: true })
      if (hasSymlinkInChain(baseHomeDir, relativeSegments)) {
        results.push({
          agentId,
          targetPath: current.targetPath,
          outcome: 'error',
          message: '检测到符号链接路径，出于安全考虑拒绝写入',
        })
        continue
      }
      writeFileAtomicNoFollow(current.targetPath, expectedMarkdown, 0o644)
      results.push({ agentId, targetPath: current.targetPath, outcome: 'written' })
    } catch (error) {
      results.push({
        agentId,
        targetPath: current.targetPath,
        outcome: 'error',
        message: error instanceof Error ? error.message : String(error),
      })
    }
  }

  return {
    results,
    targets: inspectRouterSkillTargets({ homeDir: baseHomeDir }),
  }
}

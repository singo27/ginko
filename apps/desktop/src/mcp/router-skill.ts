/**
 * 本机常见 AI Agent 目录的极薄 Router Skill 探测与安全写入引擎（0032 P1 / Stage L3 符号链接加固）。
 *
 * 供 `ginko-cli.ts`（CLI 轨道）与 `control-mcp`（设置页 GUI 轨道）共用：
 * - 零 Electron 依赖、零商业插件词；
 * - 严格按 `GINKO_ROUTER_SKILL_MARKER` 判定托管所有权，默认严禁覆写用户自写或第三方文件；
 * - 全链路 `lstatSync` 检查符号链接，绝不跟随或覆写任何符号链接（即使 `--force` 也拒绝）；
 * - 已同步目录再次写入幂等返回 `unchanged`。
 */
import { lstatSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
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

function hasSymlinkInChain(rootDir: string, targetPath: string): boolean {
  const chain = [join(rootDir, 'skills'), join(rootDir, 'skills', 'ginko'), targetPath]
  for (const segment of chain) {
    const st = lstatSafe(segment)
    if (st !== null && st.isSymbolicLink()) return true
  }
  return false
}

function normalizeNewlines(text: string): string {
  return text.replace(/\r\n/g, '\n')
}

function inspectSingleTarget(spec: TargetSpec, baseHomeDir: string, expectedMarkdown: string): RouterSkillTargetStatus {
  const rootDir = join(baseHomeDir, ...spec.rootSegments)
  const targetPath = join(rootDir, 'skills', 'ginko', 'SKILL.md')
  const detected = isExistingDirectory(rootDir)

  if (hasSymlinkInChain(rootDir, targetPath)) {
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
    const rootDir = join(baseHomeDir, ...spec.rootSegments)
    const targetPath = join(rootDir, 'skills', 'ginko', 'SKILL.md')
    if (hasSymlinkInChain(rootDir, targetPath)) {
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
      writeFileSync(current.targetPath, expectedMarkdown, 'utf8')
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

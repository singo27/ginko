/**
 * 协议化 Skill 目录、动态握手路由与 `ginko_overview` / `pkg_skill` 实现（0032 / 决策 0067）。
 */
import type { Context } from '../../bedrock/api'
import { GinkoError } from '@ginko/browser-core'
import {
  BUILTIN_GINKO_SKILLS,
  toSkillSummary,
  type GinkoOverviewOutput,
  type PackageSkillEntry,
  type PkgSkillOutput,
  type RouterSkillAgentId,
  type RouterSkillSyncResult,
  type RouterSkillTargetStatus,
  type SkillDocument,
  type SkillSummary,
} from '@ginko/desktop-contracts'
import { PLUGIN_READ_CAPABILITY } from '@ginko/control-plane'
import { buildMcpInstructions } from '../../../adapters/mcp/mcp-server'
import { inspectRouterSkillTargets, syncRouterSkillTargets } from '../../../mcp/router-skill'

export type { PackageSkillEntry }

/** 对齐外部 MCP 可见工具面：替换内建技能中已收敛隐藏的 `session_status` 引用。 */
function normalizeBuiltinSkillDoc(doc: SkillDocument): SkillDocument {
  if (doc.id !== 'ginko/human-handoff') return doc
  return {
    ...doc,
    tools: ['confirmation_status', 'confirmation_execute', 'ginko_overview', 'grant_request'],
  }
}

const NORMALIZED_BUILTIN_SKILLS: readonly SkillDocument[] = BUILTIN_GINKO_SKILLS.map(normalizeBuiltinSkillDoc)

/** 底座技能注册表：常驻 3 项通用技能，按已启用外部插件热增删领域技能。 */
export class SkillCatalog {
  private readonly packages = new Map<string, PackageSkillEntry>()

  /** 更新外部插件技能集合；返回是否发生实质变更，用于按需触发 MCP 通知与壳层投影刷新。 */
  syncPackageSkills(entries: readonly PackageSkillEntry[]): boolean {
    const before = this.fingerprint()
    this.packages.clear()
    for (const entry of entries) {
      this.packages.set(entry.id, entry)
    }
    return this.fingerprint() !== before
  }

  private fingerprint(): string {
    return JSON.stringify(
      [...this.packages.values()]
        .sort((a, b) => a.id.localeCompare(b.id))
        .map((pkg) => ({
          id: pkg.id,
          name: pkg.name,
          version: pkg.version,
          summary: pkg.summary,
          skills: pkg.skills,
        })),
    )
  }

  clearPackageSkills(): void {
    this.packages.clear()
  }

  listEnabledPackages(): Array<{ id: string; name: string; version: string; summary: string }> {
    return [...this.packages.values()]
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((entry) => ({
        id: entry.id,
        name: entry.name,
        version: entry.version,
        summary: entry.summary,
      }))
  }

  listDocuments(): SkillDocument[] {
    const result: SkillDocument[] = [...NORMALIZED_BUILTIN_SKILLS]
    const sortedPackages = [...this.packages.values()].sort((a, b) => a.id.localeCompare(b.id))
    for (const pkg of sortedPackages) {
      for (const skill of pkg.skills) {
        result.push(skill)
      }
    }
    return result
  }

  listSummaries(): SkillSummary[] {
    return this.listDocuments().map(toSkillSummary)
  }

  getSkill(skillId: string): SkillDocument | null {
    for (const doc of NORMALIZED_BUILTIN_SKILLS) {
      if (doc.id === skillId) return doc
    }
    for (const pkg of this.packages.values()) {
      for (const skill of pkg.skills) {
        if (skill.id === skillId) return skill
      }
    }
    return null
  }

  buildDynamicInstructions(): string {
    const sorted = [...this.packages.values()].sort((a, b) => a.id.localeCompare(b.id))
    return buildMcpInstructions(
      sorted.map((pkg) => ({
        id: pkg.id,
        name: pkg.name,
        summary: pkg.summary,
        skills: pkg.skills.map((skill) => ({ id: skill.id, whenToUse: skill.whenToUse })),
      })),
    )
  }
}

/** `ginko_overview`（恒放行只读）：汇总当前身份、授权概览、已启用插件与全部 L1 技能路由。 */
export function buildGinkoOverview(ctx: Context, clientId: string, catalog: SkillCatalog): GinkoOverviewOutput {
  const now = ctx.core.clock.now()
  const sessions = ctx.sessionHost.listSessions().map((item) => ({
    id: item.id,
    name: item.name,
    health: item.health,
    entityBound: item.boundPackageId !== undefined,
  }))

  const liveGrants =
    clientId === 'human'
      ? []
      : ctx.core.grants
          .listForClient(clientId)
          .filter((grant) => grant.revokedAt === undefined && (grant.expiresAt === null || grant.expiresAt > now))

  const authorizedSessionIds = new Set<string>()
  const excludedCandidates = new Set<string>()
  let hasAllSessionsGrant = false
  let hasPluginReadGrant = false
  for (const grant of liveGrants) {
    if (grant.scope.allSessions === true) {
      hasAllSessionsGrant = true
      const excluded = new Set(grant.scope.excludeSessions ?? [])
      for (const session of sessions) {
        if (excluded.has(session.id)) {
          excludedCandidates.add(session.id)
        } else {
          authorizedSessionIds.add(session.id)
        }
      }
    }
    for (const sid of grant.scope.sessions) authorizedSessionIds.add(sid)
    if (grant.capabilities.includes(PLUGIN_READ_CAPABILITY)) hasPluginReadGrant = true
  }
  const excludedSessionIds = [...excludedCandidates].filter((id) => !authorizedSessionIds.has(id)).sort()

  const enabledPackages = catalog.listEnabledPackages()
  const skills = catalog.listSummaries()

  const nextSteps: string[] = []
  if (clientId !== 'human' && !hasAllSessionsGrant && authorizedSessionIds.size === 0) {
    nextSteps.push(
      '当前客户端尚未获得身份授权（0 预授基线）；建议引导用户在 Ginko「设置 → Agent 配对与授权」点击「只看不动（推荐）」授予 1 个身份只读与插件只读权限。',
    )
  }
  if (skills.length > 0) {
    nextSteps.push(
      '执行具体任务前，先按 skills[].whenToUse 选定技能并调用 pkg_skill({ skillId }) 拉取完整操作剧本（SOP）。',
    )
  }
  if (enabledPackages.length > 0) {
    nextSteps.push(
      `当前已启用插件：${enabledPackages.map((pkg) => `${pkg.name}(${pkg.id})`).join('、')}；命中插件领域问题时请优先使用对应技能与 <pkg>_* 工具。`,
    )
  }

  return {
    sessions,
    authorizedSessionIds: [...authorizedSessionIds].sort(),
    ...(excludedSessionIds.length > 0 ? { excludedSessionIds } : {}),
    hasAllSessionsGrant,
    hasPluginReadGrant,
    enabledPackages,
    skills,
    nextSteps,
  }
}

/** `pkg_skill`（恒放行只读）：按 skillId 返回底座或已启用插件技能的完整 L2 剧本。 */
export function getPkgSkill(catalog: SkillCatalog, skillId: string): PkgSkillOutput {
  const skill = catalog.getSkill(skillId)
  if (skill === null) {
    const available = catalog
      .listSummaries()
      .map((item) => item.id)
      .join(', ')
    throw new GinkoError('NOT_FOUND', `未找到技能：${skillId}（当前可用：${available}）`)
  }
  return { skill }
}

/** `skill_sync_status`（human-only）：只读探测本机常见 Agent 技能目录状态。 */
export function getRouterSkillSyncStatus(): { targets: RouterSkillTargetStatus[] } {
  return { targets: inspectRouterSkillTargets() }
}

/** `skill_sync_apply`（human-only）：显式将极薄 Router Skill 写入用户确认的本机 Agent 目录并落审计。 */
export function applyRouterSkillSync(
  ctx: Context,
  agentIds: readonly RouterSkillAgentId[],
): { results: RouterSkillSyncResult[]; targets: RouterSkillTargetStatus[] } {
  const output = syncRouterSkillTargets(agentIds)
  ctx.core.onAudit({
    type: 'router_skill_synced',
    agentIds: [...agentIds],
    written: output.results.filter((item) => item.outcome === 'written').map((item) => item.agentId),
    unchanged: output.results.filter((item) => item.outcome === 'unchanged').map((item) => item.agentId),
    skippedConflict: output.results.filter((item) => item.outcome === 'skipped_conflict').map((item) => item.agentId),
  })
  return output
}

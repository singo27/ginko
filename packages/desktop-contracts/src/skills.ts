/**
 * 协议化 Skill 契约：单一真源位于 `@ginko/plugin-sdk`，内部桌面契约按需重导出。
 */
export {
  BUILTIN_GINKO_SKILLS,
  GINKO_ROUTER_SKILL_MARKER,
  ROUTER_SKILL_AGENT_IDS,
  buildGinkoRouterSkillMarkdown,
  parseSkillMarkdown,
  toSkillSummary,
  type GinkoOverviewOutput,
  type PackageSkillEntry,
  type PkgSkillOutput,
  type RouterSkillAgentId,
  type RouterSkillSyncResult,
  type RouterSkillTargetStatus,
  type SkillDocument,
  type SkillFrontmatter,
  type SkillParseResult,
  type SkillSourceKind,
  type SkillSummary,
} from '@ginko/plugin-sdk'

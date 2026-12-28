/**
 * 伴生子进程 V8 堆内存护栏与计划卡清洗辅助（从 `companion-discovery.ts` 拆出，守 `check:host` ≤350 行）。
 */
import {
  clampCompanionMaxOldSpaceMb,
  DEFAULT_COMPANION_MAX_OLD_SPACE_MB,
  type CompanionManifest,
  type CompanionPlanSummary,
} from '@ginko/desktop-contracts'

/** 计算单个伴生子进程最终生效的 V8 老生代堆上限（MiB，强制夹取至 `[256, 4096]` 安全范围）。 */
export function resolveCompanionMaxOldSpaceMb(
  manifest?: Pick<CompanionManifest, 'maxOldSpaceSizeMb'>,
  hostOverrideMb?: number,
): number {
  if (hostOverrideMb !== undefined) return clampCompanionMaxOldSpaceMb(hostOverrideMb)
  if (manifest?.maxOldSpaceSizeMb !== undefined) return clampCompanionMaxOldSpaceMb(manifest.maxOldSpaceSizeMb)
  return DEFAULT_COMPANION_MAX_OLD_SPACE_MB
}

/** 生成注入伴生子进程 `NODE_OPTIONS` 的 V8 堆上限标志。 */
export function formatCompanionNodeOptions(maxOldSpaceSizeMb: number): string {
  return `--max-old-space-size=${clampCompanionMaxOldSpaceMb(maxOldSpaceSizeMb)}`
}

/**
 * 为伴生进程 CLI 启动参数注入 `--max-old-space-size=<MiB>`：
 * 打包态 Electron Fuses 锁定 `EnableNodeOptionsEnvironmentVariable=0` 时，CLI 参数仍对 `ELECTRON_RUN_AS_NODE=1` 生效。
 */
export function injectCompanionV8Args(
  args: readonly string[],
  envOrMb?: Readonly<Record<string, string>> | number,
): string[] {
  if (args.some((arg) => arg.startsWith('--max-old-space-size='))) return [...args]
  let flag: string
  if (typeof envOrMb === 'number') {
    flag = formatCompanionNodeOptions(envOrMb)
  } else {
    const match = /(?:^|\s)(--max-old-space-size=(\d+))(?:\s|$)/.exec(envOrMb?.['NODE_OPTIONS'] ?? '')
    const parsedMb = match?.[2] !== undefined ? Number.parseInt(match[2], 10) : DEFAULT_COMPANION_MAX_OLD_SPACE_MB
    flag = formatCompanionNodeOptions(parsedMb)
  }
  return [flag, ...args]
}

export function buildCompanionSpawnEnv(input: {
  baseEnv: NodeJS.ProcessEnv
  buildChildEnv: (
    baseEnv: NodeJS.ProcessEnv,
    overrides: Readonly<Record<string, string>>,
    maxOldSpaceSizeMb?: number,
  ) => Record<string, string>
  companionId: string
  packageId: string
  userDataDir: string
  pluginDataDir: string
  controlSecret: string
  mcpUrl: string | null
  registryUrl: string | null
  tokenFilePath?: string
  legacyBindingsJson: string | null
  manifest?: Pick<CompanionManifest, 'maxOldSpaceSizeMb'>
  hostOverrideMb?: number
}): Record<string, string> {
  const heapMb = resolveCompanionMaxOldSpaceMb(input.manifest, input.hostOverrideMb)
  return input.buildChildEnv(
    input.baseEnv,
    {
      ELECTRON_RUN_AS_NODE: '1',
      GINKO_COMPANION_ID: input.companionId,
      GINKO_PACKAGE_ID: input.packageId,
      GINKO_USER_DATA_DIR: input.userDataDir,
      GINKO_PLUGIN_DATA_DIR: input.pluginDataDir,
      GINKO_COMPANION_CONTROL_SECRET: input.controlSecret,
      ...(input.mcpUrl !== null ? { GINKO_MCP_URL: input.mcpUrl } : {}),
      ...(input.registryUrl !== null ? { GINKO_PACKAGE_REGISTRY_URL: input.registryUrl } : {}),
      ...(input.tokenFilePath !== undefined ? { GINKO_COMPANION_TOKEN_FILE: input.tokenFilePath } : {}),
      ...(input.legacyBindingsJson !== null ? { GINKO_LEGACY_BINDINGS_JSON: input.legacyBindingsJson } : {}),
    },
    heapMb,
  )
}

/** 裁剪并归一化伴生上报的计划卡列表（防超长文本/脏字段污染快照投影）。 */
export function normalizeCompanionPlans(rawPlans: readonly CompanionPlanSummary[]): CompanionPlanSummary[] {
  const out: CompanionPlanSummary[] = []
  for (const plan of rawPlans) {
    if (typeof plan !== 'object' || plan === null) continue
    if (
      typeof plan.planId !== 'string' ||
      typeof plan.entityRef !== 'string' ||
      typeof plan.sessionId !== 'string' ||
      typeof plan.schedule !== 'string'
    ) {
      continue
    }
    const status =
      plan.status === 'active' || plan.status === 'running' || plan.status === 'paused' ? plan.status : 'paused'
    out.push({
      planId: plan.planId.slice(0, 128),
      entityRef: plan.entityRef.slice(0, 128),
      sessionId: plan.sessionId.slice(0, 128),
      schedule: plan.schedule.slice(0, 64),
      status,
      ...(plan.pauseReason === undefined ? {} : { pauseReason: plan.pauseReason }),
      ...(typeof plan.pauseSessionId === 'string' && plan.pauseSessionId.trim() !== ''
        ? { pauseSessionId: plan.pauseSessionId.slice(0, 128) }
        : {}),
      ...(typeof plan.pauseAdvertiserId === 'string' && plan.pauseAdvertiserId.trim() !== ''
        ? { pauseAdvertiserId: plan.pauseAdvertiserId.slice(0, 128) }
        : {}),
      ...(typeof plan.lastRunAt === 'number' ? { lastRunAt: plan.lastRunAt } : {}),
      ...(typeof plan.lastSummary === 'string' ? { lastSummary: plan.lastSummary.slice(0, 240) } : {}),
      pendingDays: Array.isArray(plan.pendingDays)
        ? plan.pendingDays.filter((d): d is string => typeof d === 'string').slice(0, 64)
        : [],
    })
  }
  return out
}

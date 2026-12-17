export function sanitizeElectronEnv(
  rawEnv?: NodeJS.ProcessEnv,
  overrides?: Record<string, string>,
): NodeJS.ProcessEnv

export function splitCliArgs(rawArgv?: readonly string[]): {
  electronFlags: string[]
  appArgs: string[]
}

export function assertAllowedElectronFlag(flag: string): void

export function resolvePlatformElectronFlags(options?: {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  userFlags?: readonly string[]
  headless?: boolean
}): string[]

export function buildElectronSpawnSpec(options: {
  appPath: string
  rawArgv?: readonly string[]
  extraElectronFlags?: readonly string[]
  env?: NodeJS.ProcessEnv
  extraEnv?: Record<string, string>
  platform?: NodeJS.Platform
  headless?: boolean
}): {
  args: string[]
  env: NodeJS.ProcessEnv
}

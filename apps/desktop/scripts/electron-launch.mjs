/**
 * Electron 进程启动参数与环境变量统一组装器（供 dev / start / bench / m1-check 共用）。
 *
 * 分层与顺序纪律：
 * 1. Chromium / Ozone / GPU 早期旗标必须排在 `<appPath>` **之前**：
 *    `electron [chromiumFlags...] <appPath> [appArgs...]`；
 * 2. 统一剔除父进程可能残留的 `ELECTRON_RUN_AS_NODE`（防退化为纯 Node）；
 * 3. Linux Wayland 会话默认保持原生 Wayland，并在未显式指定 GL/ANGLE 旗标时自动补
 *    `--use-angle=opengl`（消除 Electron 45 默认 ANGLE Vulkan 与 Wayland 的冲突报错）；
 * 4. 兼容 `GINKO_OZONE_PLATFORM` 与 `ELECTRON_OZONE_PLATFORM_HINT`（`wayland` / `x11` /
 *    `headless` / `auto`），显式转为 `--ozone-platform=<target>` CLI 旗标；`headless: true`
 *    走 Chromium `--headless`（静默、无可见窗口），不注入 `--ozone-platform=headless`；
 * 5. 拦截违背安全不变量（I12 / S5）的高危远程调试与安全降级旗标。
 */

/** 严禁从启动包装层透传给 Electron 的高危旗标前缀（I12 / S5）。 */
const FORBIDDEN_FLAG_PREFIXES = [
  '--remote-debugging-port',
  '--remote-debugging-pipe',
  '--remote-allow-origins',
  '--disable-web-security',
  '--allow-running-insecure-content',
  '--ignore-certificate-errors',
  '--gpu-launcher',
  '--renderer-cmd-prefix',
  '--utility-cmd-prefix',
  '--browser-subprocess-path',
]

/**
 * 净化传给 Electron 子进程的环境变量：剥离 `ELECTRON_RUN_AS_NODE` 并合并覆盖项。
 * @param {NodeJS.ProcessEnv} [rawEnv]
 * @param {Record<string, string>} [overrides]
 * @returns {NodeJS.ProcessEnv}
 */
export function sanitizeElectronEnv(rawEnv = process.env, overrides = {}) {
  const { ELECTRON_RUN_AS_NODE: _electronRunAsNode, ...clean } = rawEnv
  void _electronRunAsNode
  return { ...clean, ...overrides }
}

/**
 * 将脚本尾随 CLI 参数拆分为「前置给 Electron/Chromium 的 `--*` 旗标」与「后置给应用的参数」。
 * `--` 分隔符之后的全部参数原样归入 `appArgs`。
 *
 * @param {readonly string[]} [rawArgv]
 * @returns {{ electronFlags: string[]; appArgs: string[] }}
 */
export function splitCliArgs(rawArgv = []) {
  /** @type {string[]} */
  const electronFlags = []
  /** @type {string[]} */
  const appArgs = []
  let passthroughAppArgs = false

  for (const arg of rawArgv) {
    if (passthroughAppArgs) {
      appArgs.push(arg)
      continue
    }
    if (arg === '--') {
      passthroughAppArgs = true
      continue
    }
    if (arg.startsWith('-')) {
      assertAllowedElectronFlag(arg)
      electronFlags.push(arg)
    } else {
      appArgs.push(arg)
    }
  }

  return { electronFlags, appArgs }
}

/**
 * 校验单个 Chromium/Electron CLI 旗标未触碰 I12/S5 安全禁区。
 * @param {string} flag
 */
export function assertAllowedElectronFlag(flag) {
  const normalized = flag.trim().toLowerCase()
  const name = normalized.split('=')[0] ?? normalized
  for (const forbidden of FORBIDDEN_FLAG_PREFIXES) {
    if (name === forbidden || normalized.startsWith(`${forbidden}=`)) {
      throw new Error(`禁止传入违反安全边界（I12/S5）的 Chromium 旗标：${flag}`)
    }
  }
}

/**
 * @param {readonly string[]} flags
 * @param {readonly string[]} prefixes
 */
function hasAnyFlagPrefix(flags, prefixes) {
  return flags.some((flag) => {
    const lower = flag.toLowerCase()
    return prefixes.some((prefix) => lower === prefix || lower.startsWith(`${prefix}=`))
  })
}

/**
 * @param {readonly string[]} flags
 * @param {string} prefix
 * @returns {string | null}
 */
function getFlagValue(flags, prefix) {
  const target = `${prefix.toLowerCase()}=`
  for (const flag of flags) {
    if (flag.toLowerCase().startsWith(target)) {
      return flag.slice(target.length).trim().toLowerCase()
    }
  }
  return null
}

/**
 * @param {NodeJS.ProcessEnv} env
 */
function isWaylandSession(env) {
  return env.XDG_SESSION_TYPE?.toLowerCase() === 'wayland' || Boolean(env.WAYLAND_DISPLAY)
}

/**
 * 解析平台默认显示与 GPU 早期旗标（仅在调用方未显式传对应开关时补齐）。
 *
 * @param {{
 *   platform?: NodeJS.Platform
 *   env?: NodeJS.ProcessEnv
 *   userFlags?: readonly string[]
 *   headless?: boolean
 * }} [options]
 * @returns {string[]}
 */
export function resolvePlatformElectronFlags(options = {}) {
  const platform = options.platform ?? process.platform
  const env = options.env ?? process.env
  const userFlags = options.userFlags ?? []
  const headless = options.headless === true

  /** @type {string[]} */
  const defaults = []
  let effectiveOzone = getFlagValue(userFlags, '--ozone-platform')

  if (effectiveOzone === null) {
    if (headless) {
      // 静默模式用 Chromium 自己的 `--headless`，**不要**换成 `--ozone-platform=headless`：
      // 后者在 Electron 45 + 无 EGL 配置的机器上 GPU 进程初始化即 SIGSEGV（自测进程直接崩掉、不产出报告），
      // 而 `--headless` 仍走正常合成路径、窗口不上屏，自测用例可全量执行。
      defaults.push('--headless')
    } else if (platform === 'linux') {
      const rawHint = (env.GINKO_OZONE_PLATFORM ?? env.ELECTRON_OZONE_PLATFORM_HINT ?? '').trim().toLowerCase()
      if (rawHint === 'x11' || rawHint === 'wayland' || rawHint === 'headless') {
        effectiveOzone = rawHint
        defaults.push(`--ozone-platform=${rawHint}`)
      } else if (rawHint === 'auto') {
        effectiveOzone = isWaylandSession(env) ? 'wayland' : 'x11'
        defaults.push(`--ozone-platform=${effectiveOzone}`)
      }
    }
  }

  if (platform === 'linux' && !headless) {
    const runningOnWayland = effectiveOzone === 'wayland' || (effectiveOzone === null && isWaylandSession(env))
    const hasCustomGpuBackend = hasAnyFlagPrefix(userFlags, [
      '--use-angle',
      '--use-gl',
      '--disable-gpu',
      '--in-process-gpu',
    ])
    if (runningOnWayland && !hasCustomGpuBackend) {
      defaults.push('--use-angle=opengl')
    }
  }

  return defaults
}

/**
 * 组装最终传给 `spawn(electronBinary, spec.args, { env: spec.env })` 的参数与环境。
 *
 * @param {{
 *   appPath: string
 *   rawArgv?: readonly string[]
 *   extraElectronFlags?: readonly string[]
 *   env?: NodeJS.ProcessEnv
 *   extraEnv?: Record<string, string>
 *   platform?: NodeJS.Platform
 *   headless?: boolean
 * }} options
 * @returns {{ args: string[]; env: NodeJS.ProcessEnv }}
 */
export function buildElectronSpawnSpec(options) {
  const { electronFlags, appArgs } = splitCliArgs(options.rawArgv ?? [])
  const extraFlags = [...(options.extraElectronFlags ?? [])]
  for (const flag of extraFlags) assertAllowedElectronFlag(flag)

  const combinedUserFlags = [...extraFlags, ...electronFlags]
  const env = sanitizeElectronEnv(options.env ?? process.env, options.extraEnv ?? {})
  const platformFlags = resolvePlatformElectronFlags({
    platform: options.platform ?? process.platform,
    env,
    userFlags: combinedUserFlags,
    headless: options.headless === true,
  })

  return {
    args: [...platformFlags, ...combinedUserFlags, options.appPath, ...appArgs],
    env,
  }
}

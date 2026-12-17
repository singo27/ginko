/**
 * 壳层主题偏好与生效主题（跨 main / renderer 共享的纯函数与常量）。
 *
 * 权威出处：`docs/design/01-browser/browser-shell.md` §3.1。
 * - **默认浅色**，可显式切换为深色或跟随系统（`prefers-color-scheme`）；
 * - 主题偏好由 main 持有（持久化于 `app_settings`），壳层只读快照、只发 `ui.setThemePreference`；
 * - main 负责同步 `nativeTheme.themeSource`、原生窗口底色与系统按钮配色。
 */

/** 主题偏好：跟随系统 / 深色 / 浅色。 */
export type ThemePreference = 'system' | 'dark' | 'light'

/** 生效主题（解析「跟随系统」之后，只有深 / 浅）。 */
export type EffectiveTheme = 'dark' | 'light'

/** 生效主题模式别名（供宿主与插件视图窄桥共享）。 */
export type ThemeMode = EffectiveTheme

/** 旧版壳层 localStorage 键：仅用于一次性迁移识别，新实现不再写入。 */
export const THEME_STORAGE_KEY = 'ginko:shell-theme'

/** main 侧 `app_settings` 里的主题偏好键（唯一真源）。 */
export const THEME_PREFERENCE_SETTING_KEY = 'ui.themePreference'

/** 未设置过偏好时的默认值：浅色。 */
export const DEFAULT_THEME_PREFERENCE: ThemePreference = 'light'

/** 解析持久化值；非法值返回 `null`（调用方回退默认值）。 */
export function parseThemePreference(raw: unknown): ThemePreference | null {
  return raw === 'system' || raw === 'dark' || raw === 'light' ? raw : null
}

/** 解析生效主题：`system` 时按系统深浅取向，其余按显式偏好。 */
export function resolveEffectiveTheme(preference: ThemePreference, systemPrefersDark: boolean): EffectiveTheme {
  if (preference === 'system') return systemPrefersDark ? 'dark' : 'light'
  return preference
}

/** 与壳层主题 token 对齐的原生窗口底色（`--color-canvas`）。 */
export const THEME_WINDOW_BACKGROUND: Record<EffectiveTheme, string> = Object.freeze({
  dark: '#12141a',
  light: '#e6ebf2',
})

/** 系统窗口按钮 Overlay 配色（与 `--color-canvas` / `--color-text-secondary` 对齐）。 */
export type ThemeChromePalette = {
  color: string
  symbolColor: string
}

export const THEME_CHROME_PALETTE: Record<EffectiveTheme, ThemeChromePalette> = Object.freeze({
  dark: Object.freeze({ color: '#12141a', symbolColor: '#adb5c4' }),
  light: Object.freeze({ color: '#e6ebf2', symbolColor: '#434c5d' }),
})

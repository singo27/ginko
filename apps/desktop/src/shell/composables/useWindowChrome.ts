/**
 * 窗口 chrome（browser-shell §1.1）：系统窗口按钮 Overlay 安全区与主题同步。
 *
 * 只处理「运行时几何 + 原生窗口装饰」——`TabStrip` 的 `controlsInset` 是顶栏唯一的系统按钮动态几何让位；
 * 具体色值来自 styles.css（`getComputedStyle` 读取），读不到时按当前生效主题回退 `THEME_CHROME_PALETTE`。
 */
import { computed, getCurrentInstance, nextTick, onMounted, onScopeDispose, ref, type Ref, watch } from 'vue'
import {
  THEME_CHROME_PALETTE,
  computeWindowControlsInset,
  usesTitleBarOverlay,
  windowControlsSpacerWidth,
} from '@ginko/desktop-contracts'
import type { ThemePreference } from '@ginko/desktop-contracts'
import { useShellStore } from '../store'

type WindowControlsOverlayApi = EventTarget & {
  getTitlebarAreaRect: () => DOMRect
}

export function useWindowChrome(rootEl: Ref<HTMLElement | null>) {
  const store = useShellStore()
  const platform = computed(() => store.platform)

  const measuredControlsInset = ref<number | null>(null)
  /** 右侧系统按钮安全区：仅 Windows 原生 WCO 需要留白；macOS 红绿灯在左、Linux 壳层自绘三键均返回 null。 */
  const controlsInset = computed(() => windowControlsSpacerWidth(platform.value, measuredControlsInset.value))
  let windowControlsOverlay: WindowControlsOverlayApi | null = null

  function updateControlsInset(): void {
    if (windowControlsOverlay === null) return
    try {
      const rect = windowControlsOverlay.getTitlebarAreaRect()
      measuredControlsInset.value = computeWindowControlsInset(window.innerWidth, rect)
    } catch {
      measuredControlsInset.value = null
    }
  }

  function bindWindowControlsOverlay(): void {
    if (!usesTitleBarOverlay(platform.value) || windowControlsOverlay !== null) return
    const overlay = (navigator as Navigator & { windowControlsOverlay?: WindowControlsOverlayApi })
      .windowControlsOverlay
    if (overlay === undefined || typeof overlay.getTitlebarAreaRect !== 'function') {
      // API 不可用时保留 null → Windows 安全区回退 138px
      window.addEventListener('resize', updateControlsInset)
      return
    }
    windowControlsOverlay = overlay
    overlay.addEventListener('geometrychange', updateControlsInset)
    window.addEventListener('resize', updateControlsInset)
    updateControlsInset()
  }

  /** 设置主题偏好：main 是唯一真源（持久化 + nativeTheme + 广播），壳层只发意图。 */
  function chooseThemePreference(preference: ThemePreference): void {
    void store.setThemePreference(preference)
  }

  let systemThemeQuery: MediaQueryList | null = null
  /** 系统深浅切换：仅「跟随系统」偏好会改变生效主题，随后由 watcher 同步 main。 */
  function onSystemThemeChange(event: MediaQueryListEvent): void {
    store.applySystemTheme(event.matches)
  }

  function bindSystemThemeQuery(): void {
    if (systemThemeQuery !== null) return
    try {
      systemThemeQuery = globalThis.matchMedia?.('(prefers-color-scheme: dark)') ?? null
    } catch {
      systemThemeQuery = null
    }
    systemThemeQuery?.addEventListener('change', onSystemThemeChange)
  }

  /** 上报标题栏主题配色，main 同步系统窗口按钮 Overlay（仅 Windows；macOS/Linux 空操作）。 */
  let lastReportedChrome: string | null = null
  let reportSeq = 0
  async function reportWindowControls(): Promise<void> {
    if (!usesTitleBarOverlay(platform.value) || rootEl.value === null) return
    const styles = getComputedStyle(rootEl.value)
    const fallback = THEME_CHROME_PALETTE[store.ui.theme]
    const payload = {
      color: styles.getPropertyValue('--color-canvas').trim() || fallback.color,
      symbolColor: styles.getPropertyValue('--color-text-secondary').trim() || fallback.symbolColor,
    }
    const key = JSON.stringify(payload)
    if (key === lastReportedChrome) return
    const seq = ++reportSeq
    lastReportedChrome = key
    try {
      const result = await store.shellUi('layout_updateWindowControls', payload)
      if (result === null && seq === reportSeq) lastReportedChrome = null
    } catch {
      // 窗口按钮配色属装饰层，失败不阻塞壳层；回滚去重缓存以允许后续重试
      if (seq === reportSeq) lastReportedChrome = null
    }
  }

  if (getCurrentInstance() !== null) {
    onMounted(() => {
      bindWindowControlsOverlay()
      bindSystemThemeQuery()
      void reportWindowControls()
    })
  }

  onScopeDispose(() => {
    window.removeEventListener('resize', updateControlsInset)
    windowControlsOverlay?.removeEventListener('geometrychange', updateControlsInset)
    windowControlsOverlay = null
    systemThemeQuery?.removeEventListener('change', onSystemThemeChange)
    systemThemeQuery = null
  })

  // 快照到达后 platform 才可信（此前 store 默认 'macos'）：重新绑定安全区并上报配色。
  watch(
    () => store.snapshot?.app.platform,
    () => {
      bindWindowControlsOverlay()
      void reportWindowControls()
    },
  )

  // 深浅主题切换后按新 token 重新上报系统按钮 Overlay 配色。
  watch(
    () => store.ui.theme,
    async () => {
      await nextTick()
      lastReportedChrome = null
      void reportWindowControls()
    },
  )

  return { controlsInset, chooseThemePreference }
}

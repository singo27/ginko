/**
 * 导航与地址栏 / 页内查找的共享状态（模块级单例：地址栏与查找条由不同组件渲染，但焦点
 * 与输入值必须是一份）。所有业务动作仍经能力注册表（I13）。
 */
import { computed, ref } from 'vue'
import {
  DEFAULT_ADDRESS_BAR_PINS,
  DEFAULT_CLOSE_BEHAVIOR,
  DEFAULT_DATA_PANEL_ID,
  DEFAULT_SEARCH_ENGINE_TEMPLATE,
  DEFAULT_SHELL_TRANSPARENCY,
  DEFAULT_THEME_PREFERENCE,
  normalizeAddressBarPins,
  normalizeShellTransparency,
  searchEngineName,
  type AddressBarPinKey,
  type DataPanelId,
  type ShellTransparency,
} from '@ginko/desktop-contracts'
import type { SettingsSection } from '../store'
import { useShellStore } from '../store'
import { registerShellComposableReset } from './reset'
import { usePairing } from './usePairing'
import { useRecords } from './useRecords'

/** 地址栏输入框（stopFind 归还焦点时复用）。 */
const addressInput = ref<HTMLInputElement | null>(null)
/** 页内查找输入框（Cmd/Ctrl+F 打开后聚焦）。 */
const findInput = ref<HTMLInputElement | null>(null)
const addressValue = ref('')
const findQuery = ref('')

registerShellComposableReset(() => {
  addressInput.value = null
  findInput.value = null
  addressValue.value = ''
  findQuery.value = ''
})

export function useNavigation() {
  const store = useShellStore()
  const ui = computed(() => store.ui)
  const sessions = computed(() => store.sessions)
  const activeTab = computed(() => store.activeTab)
  const find = computed(() => store.find)
  const preferences = computed(
    () =>
      store.snapshot?.app.preferences ?? {
        bookmarkBarVisible: false,
        addressBarPins: { ...DEFAULT_ADDRESS_BAR_PINS },
        searchEngineTemplate: DEFAULT_SEARCH_ENGINE_TEMPLATE,
        homeUrl: '',
        themePreference: DEFAULT_THEME_PREFERENCE,
        shellTransparency: DEFAULT_SHELL_TRANSPARENCY,
        uiScale: 1 as const,
        closeBehavior: DEFAULT_CLOSE_BEHAVIOR,
        hideClientUserAgent: false,
        spellcheck: false,
      },
  )
  const spellcheckEnabled = computed(
    () => (preferences.value as typeof preferences.value & { spellcheck?: boolean }).spellcheck === true,
  )
  const shellTransparency = computed(() => normalizeShellTransparency(preferences.value.shellTransparency))
  const addressBarPins = computed(() => normalizeAddressBarPins(preferences.value.addressBarPins))
  const secure = computed(() => (activeTab.value?.url ?? '').startsWith('https://'))
  const defaultSearchName = computed(() => searchEngineName(preferences.value.searchEngineTemplate))

  // ── 方式 A：数据 / 设置独立页入口（进入配对 / 动作记录分栏时按原语义拉取数据） ──
  async function openData(panel: DataPanelId = DEFAULT_DATA_PANEL_ID): Promise<void> {
    await store.selectDataView(panel)
  }

  async function openSettings(section: SettingsSection): Promise<void> {
    await store.selectSettingsView(section)
    if (section === 'pairing') await usePairing().loadPairings()
    if (section === 'records') await useRecords().loadTimeline()
  }

  // ── 地址栏 / 导航 ───────────────────────────────────────────────────────
  const DANGEROUS_PROTOCOL_RE = /^(javascript|file|data|blob|chrome|view-source):/i

  /** 地址栏本地预判：明确危险协议直接拦下并给红框，不把明显非法的输入送进导航。 */
  const unsupportedProtocol = computed(() => DANGEROUS_PROTOCOL_RE.test(addressValue.value.trim()))

  async function submitAddress(): Promise<void> {
    const input = addressValue.value.trim()
    if (input === '') return
    if (DANGEROUS_PROTOCOL_RE.test(input)) {
      store.pushNotice('error', `不支持该协议：${input.split(':')[0] ?? ''}`)
      return
    }
    // 跨身份粘贴时 main 会直接生成决定浮层（返回 confirm-paste），壳层无需再弹窗；
    // 正常导航提交后释放地址栏输入框焦点，避免地址栏残留聚焦高亮并与网页输入框争抢焦点。
    const res = await store.invoke('nav_go', { input })
    if (res !== null && res.kind !== 'confirm-paste') {
      addressInput.value?.blur()
    }
  }

  function selectAllOnFocus(event: FocusEvent): void {
    const input = event.target as HTMLInputElement
    requestAnimationFrame(() => input.select())
  }

  function openBookmark(url: string, options: { background?: boolean } = {}): void {
    if (options.background === true) {
      void store.invoke('tab_open', { url, activate: false })
      return
    }
    void store.closeSettings()
    if (store.ui.rightView !== 'session') {
      void store.selectSessionView()
    }
    void store.invoke('nav_go', { input: url })
  }

  async function toggleBookmarkBar(): Promise<void> {
    await store.invoke('settings_update', {
      patch: { bookmarkBarVisible: !preferences.value.bookmarkBarVisible },
    })
  }

  async function toggleSpellcheck(): Promise<void> {
    await store.invoke('settings_update', {
      patch: { spellcheck: !spellcheckEnabled.value } as never,
    })
  }

  async function setAddressBarPin(key: AddressBarPinKey, pinned: boolean): Promise<void> {
    await store.invoke('settings_update', {
      patch: { addressBarPins: { [key]: pinned } },
    })
  }

  async function resetAddressBarPins(): Promise<void> {
    await store.invoke('settings_update', {
      patch: { addressBarPins: { ...DEFAULT_ADDRESS_BAR_PINS } },
    })
  }

  async function onSearchEngineChange(event: Event): Promise<void> {
    const template = (event.target as HTMLSelectElement).value
    await store.invoke('settings_update', { patch: { searchEngineTemplate: template } })
  }

  /** 主页按钮：main 按偏好决定去已设置的主页地址还是内置起始页。 */
  async function goHome(): Promise<void> {
    await store.invoke('nav_home', {})
  }

  /** 保存壳层毛玻璃透明度档位（macOS 生效）。 */
  async function setShellTransparency(level: ShellTransparency): Promise<void> {
    await store.invoke('settings_update', { patch: { shellTransparency: level } })
  }

  /** 保存主页地址（空串 = 回到内置起始页）。 */
  async function saveHomeUrl(homeUrl: string): Promise<void> {
    await store.invoke('settings_update', { patch: { homeUrl } })
  }

  // ── 页内查找（Layer 4 非模态悬浮胶囊，0056） ───────────────────────────
  function openFind(): void {
    void store.selectSessionView().then(() => store.invoke('find_start', {}))
  }

  async function onFindInput(): Promise<void> {
    await store.invoke('find_update', { query: findQuery.value })
  }

  async function onFindEnter(backward: boolean): Promise<void> {
    await store.invoke('find_next', { forward: !backward })
  }

  async function stopFind(): Promise<void> {
    // 焦点由 main 交还网页（`find_stop` 处理），壳层不再抢回地址栏。
    await store.invoke('find_stop', {})
  }

  return {
    ui,
    sessions,
    activeTab,
    find,
    preferences,
    spellcheckEnabled,
    shellTransparency,
    addressBarPins,
    secure,
    defaultSearchName,
    addressInput,
    findInput,
    addressValue,
    findQuery,
    openData,
    openSettings,
    submitAddress,
    unsupportedProtocol,
    selectAllOnFocus,
    openBookmark,
    toggleBookmarkBar,
    toggleSpellcheck,
    setShellTransparency,
    setAddressBarPin,
    resetAddressBarPins,
    onSearchEngineChange,
    goHome,
    saveHomeUrl,
    openFind,
    onFindInput,
    onFindEnter,
    stopFind,
  }
}

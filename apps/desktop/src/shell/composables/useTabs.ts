/**
 * 标签条状态与动作：标签列表 / 弹性容量 / 拖拽排序 / Agent 独立次行标签组 / 后台只读镜像。
 *
 * 标签数据本身只来自快照（Pinia）；这里只放壳层瞬态（拖拽中的 tabId、Agent 组展开态、已读提示刷新时钟）。
 */
import { computed, ref } from 'vue'
import { useShellStore } from '../store'

/** 「已被读取」提示的展示窗口（毫秒）。 */
export { READ_TAB_HINT_MS } from '@ginko/contracts'
/** 每个客户端分组默认展开显示的胶囊上限（超出折叠为 +N，可一键展开）。 */
export const AGENT_GROUP_COLLAPSE_LIMIT = 6

/** 已读提示刷新时钟（500ms tick，模块级单例，壳层生命周期内只装一个定时器）。 */
const readHintClock = ref(Date.now())
let readHintTimer: ReturnType<typeof setInterval> | null = null

function ensureReadHintClock(): void {
  if (readHintTimer !== null) return
  readHintTimer = setInterval(() => {
    readHintClock.value = Date.now()
  }, 500)
}

let dragTabId: string | null = null
const expandedClientIds = ref<string[]>([])

export function useTabs() {
  const store = useShellStore()
  ensureReadHintClock()

  const tabs = computed(() => store.tabs)
  const activeTab = computed(() => store.activeTab)
  const maxVisibleTabsPerSession = computed(() => store.maxVisibleTabsPerSession)
  const agentTabs = computed(() => store.snapshot?.window.agentTabs ?? store.overlayAgentTabs)
  const agentNeedsHumanCount = computed(() => agentTabs.value.filter((tab) => Boolean(tab.needsHuman)).length)
  const visibleTabCount = computed(() => {
    const clientVisible = agentTabs.value.filter((tab) => tab.render === 'visible').length
    return store.tabs.length + clientVisible
  })
  const atTabCapacity = computed(() => visibleTabCount.value >= maxVisibleTabsPerSession.value)

  const mirroringTabId = computed(() => store.snapshot?.window.mirroringTabId ?? store.overlayMirroringTabId)
  const mirrorFrame = computed(() => store.mirrorFrame)
  const agentGroups = computed(() => {
    const agentTabList = agentTabs.value
    const groups = new Map<string, { clientId: string; clientName: string; tabs: typeof agentTabList }>()
    for (const tab of agentTabList) {
      const group = groups.get(tab.clientId)
      if (group === undefined) {
        groups.set(tab.clientId, {
          clientId: tab.clientId,
          clientName: tab.clientName,
          tabs: [tab],
        })
      } else {
        group.tabs.push(tab)
      }
    }
    return [...groups.values()].map((group) => {
      const expanded = expandedClientIds.value.includes(group.clientId)
      const visibleTabs = expanded ? group.tabs : group.tabs.slice(0, AGENT_GROUP_COLLAPSE_LIMIT)
      const hiddenCount = Math.max(0, group.tabs.length - visibleTabs.length)
      return {
        ...group,
        expanded,
        visibleTabs,
        hiddenCount,
      }
    })
  })

  function toggleAgentGroupExpand(clientId: string): void {
    if (expandedClientIds.value.includes(clientId)) {
      expandedClientIds.value = expandedClientIds.value.filter((id) => id !== clientId)
    } else {
      expandedClientIds.value = [...expandedClientIds.value, clientId]
    }
  }

  function activateTab(tabId: string): void {
    if (store.ui.rightView !== 'session') {
      void store.selectSessionView()
    }
    void store.invoke('tab.activate', { tabId })
  }

  function closeTab(tabId: string): void {
    void store.invoke('tab.close', { tabId })
  }

  function newTab(): void {
    if (store.ui.rightView !== 'session') {
      void store.selectSessionView()
    }
    void store.invoke('tab.open', {})
  }

  function onDragStart(tabId: string): void {
    dragTabId = tabId
  }

  function onDropOnTab(index: number): void {
    if (dragTabId === null) return
    void store.invoke('tab.reorder', { tabId: dragTabId, toIndex: index })
    dragTabId = null
  }

  function openTabMenu(tabId: string): void {
    void store.invoke('tab.showMenu', { tabId })
  }

  /** 点击 Agent 标签胶囊主体：只预览不中断任务（② 激活带拦截层观看，③ 打开只读镜像）。 */
  async function inspectAgentTab(agentTab: { tabId: string; render: 'visible' | 'background' }): Promise<void> {
    if (agentTab.render === 'background') {
      await startMirrorFor(agentTab.tabId)
      return
    }
    if (mirroringTabId.value !== null) {
      await stopMirrorFor()
    }
    await store.invoke('tab.activate', { tabId: agentTab.tabId })
  }

  async function takeOverAgentTab(tabId: string): Promise<void> {
    if (mirroringTabId.value === tabId) {
      await stopMirrorFor()
    }
    const result = await store.invoke('tab.takeOver', { tabId })
    if (result?.newTabId) {
      store.pushNotice('info', '已接管后台标签：已在当前身份新开人的标签处理该页面')
    }
  }

  async function startMirrorFor(tabId: string): Promise<void> {
    // main 依镜像态自行隐藏 page 平面，壳层不再驱动原生可见性
    await store.invoke('tab.startMirror', { tabId })
  }

  async function stopMirrorFor(): Promise<void> {
    await store.invoke('tab.stopMirror', {})
  }

  return {
    tabs,
    activeTab,
    maxVisibleTabsPerSession,
    visibleTabCount,
    atTabCapacity,
    agentTabs,
    agentNeedsHumanCount,
    agentGroups,
    mirroringTabId,
    mirrorFrame,
    readHintClock,
    toggleAgentGroupExpand,
    activateTab,
    closeTab,
    newTab,
    onDragStart,
    onDropOnTab,
    openTabMenu,
    inspectAgentTab,
    takeOverAgentTab,
    startMirrorFor,
    stopMirrorFor,
  }
}

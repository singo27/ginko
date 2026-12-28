/**
 * 地址栏自动补全（Omnibox）会话隔离状态与键盘导航编排。
 *
 * 切换身份时立即清空内存书签/历史缓存并递增请求代次，彻底阻断在途异步请求跨会话串味。
 */
import { computed, onScopeDispose, ref, watch } from 'vue'
import type { BookmarkSummary, HistorySummary } from '@ginko/desktop-contracts'
import { isImeComposing } from '../ime'
import { buildOmniboxSuggestions, type OmniboxSuggestion } from '../omnibox'
import { useShellStore } from '../store'
import { useNavigation } from './useNavigation'

const HISTORY_DEBOUNCE_MS = 60
const HISTORY_SEARCH_LIMIT = 12

export function useOmnibox(options: { onResetAddress?: () => void } = {}) {
  const store = useShellStore()
  const { addressInput, addressValue, defaultSearchName, submitAddress, unsupportedProtocol } = useNavigation()

  const isOpen = ref(false)
  const activeIndex = ref(0)
  const sessionBookmarks = ref<BookmarkSummary[]>([])
  const sessionBookmarkFavicons = ref<Record<string, string>>({})
  const sessionHistory = ref<HistorySummary[]>([])

  let loadedBookmarkSessionId: string | null = null
  let loadedBookmarkRevision = -1
  let bookmarkReqSeq = 0
  let historyReqSeq = 0
  let historyDebounceTimer: ReturnType<typeof setTimeout> | null = null

  const activeSessionId = computed(() => store.activeSession?.id ?? store.snapshot?.window.activeSessionId ?? null)

  const suggestions = computed<OmniboxSuggestion[]>(() => {
    if (!isOpen.value || unsupportedProtocol.value) return []
    return buildOmniboxSuggestions({
      query: addressValue.value,
      activeSessionId: activeSessionId.value,
      activeTabId: store.activeTab?.tabId ?? null,
      searchEngineName: defaultSearchName.value,
      tabs: store.tabs,
      bookmarks: sessionBookmarks.value,
      bookmarkFavicons: sessionBookmarkFavicons.value,
      history: sessionHistory.value,
    })
  })

  function clearHistoryTimer(): void {
    if (historyDebounceTimer !== null) {
      clearTimeout(historyDebounceTimer)
      historyDebounceTimer = null
    }
  }

  function clearSessionCaches(): void {
    bookmarkReqSeq += 1
    historyReqSeq += 1
    clearHistoryTimer()
    loadedBookmarkSessionId = null
    loadedBookmarkRevision = -1
    sessionBookmarks.value = []
    sessionBookmarkFavicons.value = {}
    sessionHistory.value = []
    isOpen.value = false
    activeIndex.value = 0
  }

  async function ensureSessionBookmarks(sessionId: string): Promise<void> {
    const rev = store.bookmarksRevision
    if (loadedBookmarkSessionId === sessionId && loadedBookmarkRevision === rev) return
    const seq = (bookmarkReqSeq += 1)
    const result = await store.invoke('bookmark_list', { scope: 'session', sessionId })
    if (seq !== bookmarkReqSeq || activeSessionId.value !== sessionId) return
    loadedBookmarkSessionId = sessionId
    loadedBookmarkRevision = rev
    sessionBookmarks.value = (result?.bookmarks ?? []).filter(
      (item) => item.scope === 'session' && item.sessionId === sessionId,
    )
    sessionBookmarkFavicons.value = result?.favicons ?? {}
  }

  async function querySessionHistory(sessionId: string, rawQuery: string): Promise<void> {
    const trimmed = rawQuery.trim()
    if (trimmed === '') {
      sessionHistory.value = []
      return
    }
    const seq = (historyReqSeq += 1)
    const result = await store.invoke('history_search', {
      sessionId,
      query: trimmed,
      limit: HISTORY_SEARCH_LIMIT,
    })
    if (seq !== historyReqSeq || activeSessionId.value !== sessionId) return
    sessionHistory.value = result?.entries ?? []
  }

  function handleInput(immediate = false): void {
    const trimmed = addressValue.value.trim()
    const sessionId = activeSessionId.value
    if (trimmed === '' || unsupportedProtocol.value) {
      clearHistoryTimer()
      sessionHistory.value = []
      isOpen.value = false
      activeIndex.value = 0
      return
    }
    isOpen.value = true
    activeIndex.value = 0
    if (sessionId === null) return
    void ensureSessionBookmarks(sessionId)
    clearHistoryTimer()
    if (immediate) {
      void querySessionHistory(sessionId, trimmed)
      return
    }
    historyDebounceTimer = setTimeout(() => {
      historyDebounceTimer = null
      if (activeSessionId.value === sessionId && isOpen.value) {
        void querySessionHistory(sessionId, addressValue.value)
      }
    }, HISTORY_DEBOUNCE_MS)
  }

  function closeDropdown(): void {
    clearHistoryTimer()
    isOpen.value = false
    activeIndex.value = 0
  }

  async function selectSuggestion(item: OmniboxSuggestion): Promise<void> {
    const currentSessionId = activeSessionId.value
    closeDropdown()
    if (item.kind === 'tab') {
      if (currentSessionId === null || item.sessionId !== currentSessionId) return
      const activeUrl = store.activeTab?.url ?? ''
      addressValue.value = activeUrl === 'about:blank' ? '' : activeUrl
      await store.invoke('tab_activate', { tabId: item.tabId, sessionId: item.sessionId })
      addressInput.value?.blur()
      return
    }
    if (item.kind === 'bookmark' || item.kind === 'history') {
      if (currentSessionId === null || item.sessionId !== currentSessionId) return
      addressValue.value = item.url
      const res = await store.invoke('nav_go', { input: item.url })
      if (res !== null && res.kind !== 'confirm-paste') {
        addressInput.value?.blur()
      }
      return
    }
    addressValue.value = item.rawInput
    await submitAddress()
  }

  function handleKeydown(event: KeyboardEvent): void {
    if (isImeComposing(event)) return
    if (event.key === 'ArrowDown') {
      if (!isOpen.value) {
        if (addressValue.value.trim() !== '' && !unsupportedProtocol.value) {
          event.preventDefault()
          handleInput(true)
        }
        return
      }
      const total = suggestions.value.length
      if (total === 0) return
      event.preventDefault()
      activeIndex.value = (activeIndex.value + 1) % total
      return
    }
    if (event.key === 'ArrowUp') {
      if (!isOpen.value) return
      const total = suggestions.value.length
      if (total === 0) return
      event.preventDefault()
      activeIndex.value = (activeIndex.value - 1 + total) % total
      return
    }
    if (event.key === 'Enter') {
      event.preventDefault()
      if (isOpen.value && suggestions.value.length > 0) {
        const chosen = suggestions.value[activeIndex.value] ?? suggestions.value[0]
        if (chosen !== undefined) {
          void selectSuggestion(chosen)
          return
        }
      }
      closeDropdown()
      void submitAddress()
      return
    }
    if (event.key === 'Escape') {
      event.preventDefault()
      if (isOpen.value) {
        closeDropdown()
        return
      }
      options.onResetAddress?.()
    }
  }

  watch(activeSessionId, (next, prev) => {
    if (next !== prev) clearSessionCaches()
  })

  watch(
    () => store.bookmarksRevision,
    () => {
      loadedBookmarkRevision = -1
      const sid = activeSessionId.value
      if (isOpen.value && sid !== null) void ensureSessionBookmarks(sid)
    },
  )

  watch(suggestions, (list) => {
    if (activeIndex.value >= list.length) {
      activeIndex.value = 0
    }
  })

  onScopeDispose(() => {
    clearHistoryTimer()
  })

  return {
    isOpen,
    activeIndex,
    suggestions,
    handleInput,
    handleKeydown,
    selectSuggestion,
    closeDropdown,
    clearSessionCaches,
  }
}

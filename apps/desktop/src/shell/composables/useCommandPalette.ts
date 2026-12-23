/**
 * 全局快速跳转 / 命令面板（Cmd/Ctrl + K）状态与动作执行。
 */
import { computed, ref, watch } from 'vue'
import {
  buildCommandPaletteItems,
  commandPaletteGroupLabel,
  type CommandPaletteGroup,
  type CommandPaletteItem,
} from '../command-palette'
import { isImeComposing } from '../ime'
import { useShellStore } from '../store'
import { useIdentities } from './useIdentities'

export type CommandPaletteSection = {
  group: CommandPaletteGroup
  label: string
  entries: Array<{ item: CommandPaletteItem; flatIndex: number }>
}

export function useCommandPalette() {
  const store = useShellStore()
  const { selectSession, openSessionInNewWindow, openIdentityEditor, requestDeleteIdentity, closeIdentitySwitcher } =
    useIdentities()

  const query = ref('')
  const highlight = ref(0)

  const items = computed<CommandPaletteItem[]>(() =>
    buildCommandPaletteItems({
      query: query.value,
      activeSessionId: store.activeSession?.id ?? null,
      activeRightView: store.ui.rightView,
      activePackageId: store.ui.activePackageId,
      activeSettingsSection: store.ui.settingsSection,
      sessions: store.sessions,
      tabs: store.tabs,
      startedPackageIds: store.startedPackageIds,
      installedPackages: store.installedPackages,
    }),
  )

  const groupedSections = computed<CommandPaletteSection[]>(() => {
    const sections: CommandPaletteSection[] = []
    const byGroup = new Map<CommandPaletteGroup, CommandPaletteSection>()
    items.value.forEach((item, flatIndex) => {
      let section = byGroup.get(item.group)
      if (section === undefined) {
        section = {
          group: item.group,
          label: commandPaletteGroupLabel(item.group),
          entries: [],
        }
        byGroup.set(item.group, section)
        sections.push(section)
      }
      section.entries.push({ item, flatIndex })
    })
    return sections
  })

  async function executeItem(item: CommandPaletteItem, options: { newWindow?: boolean } = {}): Promise<void> {
    if (item.group === 'identity') {
      if (options.newWindow === true) await openSessionInNewWindow(item.sessionId)
      else await selectSession(item.sessionId)
      return
    }
    if (item.group === 'tab') {
      await closeIdentitySwitcher()
      if (store.snapshot !== null && store.ui.rightView !== 'session') {
        await store.selectSessionView()
      } else if (store.snapshot === null) {
        await store.invoke('ui_setViewMode', { mode: { kind: 'browse' } })
      }
      await store.invoke('tab_activate', { tabId: item.tabId, sessionId: item.sessionId })
      return
    }
    if (item.group === 'workbench') {
      await closeIdentitySwitcher()
      await store.setViewMode({ kind: 'workspace', packageId: item.packageId, panel: item.panel })
      return
    }
    await store.openSettingsFromOverlay(item.section)
  }

  function handleKeydown(event: KeyboardEvent): void {
    if (isImeComposing(event)) return
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      const total = items.value.length
      if (total === 0) return
      const delta = event.key === 'ArrowDown' ? 1 : -1
      highlight.value = (highlight.value + delta + total) % total
      return
    }
    if (event.key === 'Enter') {
      event.preventDefault()
      const target = items.value[highlight.value] ?? items.value[0]
      if (target !== undefined) {
        void executeItem(target, { newWindow: event.shiftKey })
      }
      return
    }
    if (event.key === 'Escape') {
      event.preventDefault()
      closeIdentitySwitcher()
    }
  }

  watch(query, () => {
    highlight.value = 0
  })

  watch(items, (list) => {
    if (highlight.value >= list.length) {
      highlight.value = 0
    }
  })

  return {
    query,
    highlight,
    items,
    groupedSections,
    activeSession: computed(() => store.activeSession),
    executeItem,
    handleKeydown,
    openSessionInNewWindow,
    openIdentityEditor,
    requestDeleteIdentity,
    closePalette: closeIdentitySwitcher,
  }
}

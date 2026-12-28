<!--
  地址栏工具图标右键快捷菜单（Layer 4 `popover:toolbar-item-menu`）：
  - 允许就地切换对应入口的常驻/按需状态，或跳转「设置 › 外观与搜索」集中自定义；
  - 复用 Layer 4 锚定 Popover 几何与 Esc / 点外关闭纪律，零新增原生槽位与能力。
-->
<template>
  <PopoverSurface
    :surface-id="surface.surfaceId"
    :anchor="anchor"
    :width="216"
    :preferred-max-height="180"
    @close="close"
  >
    <div data-testid="toolbar-item-menu-popover" class="flex flex-col">
      <div class="px-2 pb-1.5 pt-0.5 text-2xs font-medium text-text-muted">{{ itemMeta.label }}</div>

      <button type="button" data-testid="toolbar-menu-toggle-pin" class="shell-menu-item" @click="togglePin">
        <span>{{ toggleActionLabel }}</span>
      </button>

      <template v-if="itemKey === 'devtools'">
        <div class="my-1 border-t border-border-subtle" />
        <div class="px-2 pb-1 pt-0.5 text-2xs font-medium text-text-muted">停靠位置</div>
        <button type="button" class="shell-menu-item" @click="setDevToolsDock('right')">
          <span>{{ currentDevToolsDock === 'right' ? '✓ ' : '' }}右侧停靠</span>
        </button>
        <button type="button" class="shell-menu-item" @click="setDevToolsDock('bottom')">
          <span>{{ currentDevToolsDock === 'bottom' ? '✓ ' : '' }}底部停靠</span>
        </button>
        <button type="button" class="shell-menu-item" @click="setDevToolsDock('detach')">
          <span>{{ currentDevToolsDock === 'detach' ? '✓ ' : '' }}独立窗口</span>
        </button>
      </template>

      <div class="my-1 border-t border-border-subtle" />

      <button type="button" data-testid="toolbar-menu-customize" class="shell-menu-item" @click="openCustomizeSettings">
        <span>自定义地址栏…</span>
      </button>
    </div>
  </PopoverSurface>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import {
  isAddressBarPinKey,
  type AddressBarPinKey,
  type DevToolsDockMode,
  type OverlayAnchorRect,
  type SurfaceSpec,
} from '@ginko/desktop-contracts'
import { useNavigation } from '../../composables/useNavigation'
import { useShellStore } from '../../store'
import PopoverSurface from '../overlay/PopoverSurface.vue'

const ITEM_META: Record<AddressBarPinKey, { label: string; onDemandWhenUnpinned: boolean }> = {
  home: { label: '主页按钮', onDemandWhenUnpinned: false },
  agent: { label: 'Agent 受控', onDemandWhenUnpinned: true },
  inbox: { label: '授权与待确认', onDemandWhenUnpinned: true },
  downloads: { label: '下载', onDemandWhenUnpinned: true },
  permissions: { label: '站点权限', onDemandWhenUnpinned: false },
  history: { label: '浏览历史', onDemandWhenUnpinned: false },
  bookmarks: { label: '书签', onDemandWhenUnpinned: false },
  devtools: { label: '开发者工具', onDemandWhenUnpinned: true },
}

const props = defineProps<{ surface: SurfaceSpec }>()
const anchor = computed<OverlayAnchorRect>(() =>
  props.surface.geometry.kind === 'anchored' ? props.surface.geometry.anchor : { x: 0, y: 0, width: 0, height: 0 },
)

const store = useShellStore()
const { addressBarPins, setAddressBarPin } = useNavigation()

const itemKey = computed<AddressBarPinKey>(() => {
  const raw =
    props.surface.content.key === 'popover:toolbar-item-menu' ? props.surface.content.props.itemKey : undefined
  return isAddressBarPinKey(raw) ? raw : 'bookmarks'
})
const itemMeta = computed(() => ITEM_META[itemKey.value])
const isPinned = computed(() => addressBarPins.value[itemKey.value])
const currentDevToolsDock = computed<DevToolsDockMode>(() => store.snapshot?.window.devTools?.dock ?? 'right')
const toggleActionLabel = computed(() => {
  if (itemMeta.value.onDemandWhenUnpinned) {
    return isPinned.value ? '仅在活跃时显示' : '常驻地址栏'
  }
  return isPinned.value ? '从地址栏隐藏' : '常驻地址栏'
})

async function close(): Promise<void> {
  await store.closeSurface(props.surface.surfaceId)
}

async function togglePin(): Promise<void> {
  await setAddressBarPin(itemKey.value, !isPinned.value)
  await close()
}

async function setDevToolsDock(dock: DevToolsDockMode): Promise<void> {
  await store.invoke('devtools_toggle', { action: 'set-dock', dock })
  await close()
}

async function openCustomizeSettings(): Promise<void> {
  await close()
  await store.selectSettingsView('appearance')
}
</script>

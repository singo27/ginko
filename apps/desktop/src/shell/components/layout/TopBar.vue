<!--
  48px 去品牌同轴顶栏（browser-shell §1.1、`decisions/0056` 及现行对齐规则）：
  - 高度固定 48px（上 8 + 标签 32 + 下 8，光学中线 y = 24），透出 canvas 底面、无底分割线；
  - 去除 Ginko 品牌字，释放标签容量；
  - 全平台标签起点统一对齐右侧主卡片左沿（展开 w-[228px]、收齐 w-[72px]）并 220ms 宽度同步过渡；
    macOS 收齐态退至 w-[86px] 以避让系统红绿灯；
  - Win/Linux 左上于 x = 10..62（52px 轨，中心 x = 36、y = 24）渲染纯四杏图形标（pointer-events-none，
    纯拖拽区，展开↔收齐零位移）；右侧 Windows 留 WCO 安全区占位，Linux 由壳层自绘三键（Layer 0）。
-->
<template>
  <header
    data-testid="topbar"
    :class="
      cn('app-drag-region flex h-12 shrink-0 items-center bg-transparent', platform === 'macos' ? 'pr-2.5' : 'pr-0')
    "
  >
    <div
      data-testid="topbar-leading"
      :class="cn('app-drag-region shell-topbar-transition flex h-full shrink-0 items-center', leadingWidthClass)"
    >
      <div
        v-if="platform !== 'macos'"
        data-testid="topbar-brand-mark"
        class="pointer-events-none ml-2.5 flex h-full w-[52px] shrink-0 items-center justify-center text-text-secondary"
        aria-hidden="true"
      >
        <svg
          width="22"
          height="22"
          viewBox="0 0 22 22"
          fill="none"
          xmlns="http://www.w3.org/2000/svg"
          aria-hidden="true"
        >
          <defs>
            <path
              id="ginko-topbar-blade"
              d="M 0,-72 C -26,-98 -66,-132 -94,-168 C -105,-182 -100,-202 -82,-216 C -62,-231 -34,-236 -19,-225 C -11,-219 -7,-206 -4,-196 C 0,-209 8,-234 28,-242 C 56,-252 88,-238 101,-216 C 111,-200 105,-181 92,-164 C 64,-128 26,-96 0,-72 Z"
            />
            <path
              id="ginko-topbar-stem"
              d="M 0,0 C -2,-26 -1,-50 0,-75"
              fill="none"
              stroke="currentColor"
              stroke-width="8.5"
              stroke-linecap="round"
            />
          </defs>
          <g transform="translate(10.8 19.4) scale(0.066)">
            <g transform="rotate(-35) scale(0.92)">
              <use href="#ginko-topbar-stem" stroke-opacity="0.35" />
              <use href="#ginko-topbar-blade" fill="currentColor" fill-opacity="0.28" />
            </g>
            <g transform="rotate(-12) scale(1.00)">
              <use href="#ginko-topbar-stem" stroke-opacity="0.55" />
              <use href="#ginko-topbar-blade" fill="currentColor" fill-opacity="0.48" />
            </g>
            <g transform="rotate(12) scale(0.99)">
              <use href="#ginko-topbar-stem" stroke-opacity="0.76" />
              <use href="#ginko-topbar-blade" fill="currentColor" fill-opacity="0.72" />
            </g>
            <g transform="rotate(35) scale(0.91)">
              <use href="#ginko-topbar-stem" stroke-opacity="0.96" />
              <use href="#ginko-topbar-blade" fill="currentColor" fill-opacity="0.96" />
            </g>
          </g>
        </svg>
      </div>
    </div>

    <TabStrip :controls-inset="controlsInset" />
    <WindowControls v-if="showCustomWindowControls" />
  </header>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { usesCustomWindowControls } from '@ginko/desktop-contracts'
import { cn } from '../../cn'
import { useShellStore } from '../../store'
import TabStrip from '../browser/TabStrip.vue'
import WindowControls from './WindowControls.vue'

defineProps<{ controlsInset: number | null }>()

const store = useShellStore()
const ui = computed(() => store.ui)
const platform = computed(() => store.platform)
const showCustomWindowControls = computed(() => usesCustomWindowControls(platform.value))
const leadingWidthClass = computed(() => {
  if (!ui.value.sidebarCollapsed) return 'w-[228px]'
  return platform.value === 'macos' ? 'w-[86px]' : 'w-[72px]'
})
</script>

<!--
  Linux 纯无边框窗口右上自绘三键（browser-shell §1.1）：
  - 渲染于 Layer 0 chrome 顶栏右侧，打开 Layer 4 模态与遮罩时自然落于其下，彻底根治原生 WCO 压切模态圆角与亮块补丁；
  - 光学居中对齐 48px 顶栏中线（y = 24），右边缘与主卡片 OUTER=10 对齐，走 shellUi `window_control` 直通主进程窗口控制。
-->
<template>
  <div data-testid="window-controls" class="shell-window-controls app-no-drag" @dblclick.stop>
    <button
      type="button"
      data-testid="window-minimize"
      class="shell-window-control-btn"
      title="最小化"
      aria-label="最小化"
      @click="sendControl('minimize')"
    >
      <svg
        width="12"
        height="12"
        viewBox="0 0 12 12"
        fill="none"
        stroke="currentColor"
        stroke-width="1.5"
        stroke-linecap="round"
        aria-hidden="true"
      >
        <line x1="2" y1="6" x2="10" y2="6" />
      </svg>
    </button>

    <button
      type="button"
      data-testid="window-maximize"
      class="shell-window-control-btn"
      :title="maximized ? '还原窗口' : '最大化'"
      :aria-label="maximized ? '还原窗口' : '最大化'"
      @click="sendControl('toggleMaximize')"
    >
      <svg
        v-if="maximized"
        width="12"
        height="12"
        viewBox="0 0 12 12"
        fill="none"
        stroke="currentColor"
        stroke-width="1.35"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true"
      >
        <rect x="2" y="3.75" width="6.25" height="6.25" rx="1.15" />
        <path d="M4.25 3.75V2.75A1 1 0 0 1 5.25 1.75h4a1 1 0 0 1 1 1v4a1 1 0 0 1-1 1H8.25" />
      </svg>
      <svg
        v-else
        width="12"
        height="12"
        viewBox="0 0 12 12"
        fill="none"
        stroke="currentColor"
        stroke-width="1.35"
        stroke-linejoin="round"
        aria-hidden="true"
      >
        <rect x="2.25" y="2.25" width="7.5" height="7.5" rx="1.25" />
      </svg>
    </button>

    <button
      type="button"
      data-testid="window-close"
      class="shell-window-control-btn shell-window-control-close"
      title="关闭窗口"
      aria-label="关闭窗口"
      @click="sendControl('close')"
    >
      <svg
        width="12"
        height="12"
        viewBox="0 0 12 12"
        fill="none"
        stroke="currentColor"
        stroke-width="1.5"
        stroke-linecap="round"
        aria-hidden="true"
      >
        <line x1="2.5" y1="2.5" x2="9.5" y2="9.5" />
        <line x1="9.5" y1="2.5" x2="2.5" y2="9.5" />
      </svg>
    </button>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import type { WindowControlAction } from '@ginko/desktop-contracts'
import { useShellStore } from '../../store'

const store = useShellStore()
const maximized = computed(() => store.windowMaximized)

function sendControl(action: WindowControlAction): void {
  void store.shellUi('window_control', { action })
}
</script>

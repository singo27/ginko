<!--
  态 3：标准极简浏览视图（browser-shell §1.1、`decisions/0056` 零视口抖动）：
  - 52px 地址栏（共享 card 底面，内置 [Agent N] 与 [待确认 N] 动态胶囊）；
  - 唯一可选低频静态布局行：BookmarkBar（用户主动开关，0 / 30px）；
  - 高频动态态（Agent 受控标签 / 待确认收件箱 / 页内查找）全部由 Layer 4 浮层承接，
    PageViewport 矩形高度在高频事件下 0 像素变动。
-->
<template>
  <!-- 1. 地址栏（52px） -->
  <AddressBar />

  <!-- 2. 静态书签栏（默认关闭，唯一可选布局行） -->
  <BookmarkBar />

  <!-- 3. 页面内容承载矩形（原生网页 WebContentsView 严格贴合此区域） -->
  <main class="relative min-h-0 flex-1">
    <PageViewport />

    <!-- 后台标签只读镜像覆盖层 -->
    <MirrorOverlay />
  </main>
</template>

<script setup lang="ts">
import AddressBar from './AddressBar.vue'
import BookmarkBar from './BookmarkBar.vue'
import MirrorOverlay from './MirrorOverlay.vue'
import PageViewport from './PageViewport.vue'
</script>

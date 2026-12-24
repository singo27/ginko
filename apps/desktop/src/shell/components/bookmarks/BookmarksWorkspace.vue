<!-- 书签管理器（设置 › 个人数据）：单栏可折叠大纲（双作用域切换 + 搜索定位 + 原生右键菜单 + 原地展开/收起 + 行内新建编辑 + 三区拖拽排序入夹 + 导入导出）。 -->
<template>
  <div
    data-testid="bookmarks-workspace"
    class="flex min-h-0 flex-1 flex-col bg-card"
    @click="closeMenus"
    @keydown.esc="onWorkspaceEscape"
  >
    <BookmarksToolbar
      :active-scope="activeScope"
      :active-session="activeSession"
      :global-count="globalBookmarkNodes.length"
      :session-count="sessionBookmarkNodes.length"
      :query="query"
      :busy="busy"
      :more-menu-open="moreMenuOpen"
      :drop-target-key="dropTargetKey"
      @switch-scope="switchScope"
      @update:query="query = $event"
      @open-create="openCreateForm"
      @toggle-more-menu="toggleMoreMenu"
      @expand-all="expandAllFolders"
      @collapse-all="collapseAllFolders"
      @import-html="runImportHtml"
      @export-html="runExportHtml"
      @set-drop-target="dropTargetKey = $event"
      @clear-drop-target="clearDropTarget"
      @drop-to-root="(scope, root, ev) => dropToRoot(scope, root, ev)"
    />

    <main class="min-h-0 flex-1 overflow-y-auto px-4 py-3 text-xs" @contextmenu.prevent="openBlankContextMenu">
      <div
        v-if="message !== ''"
        class="mb-2.5 flex items-center justify-between gap-2 rounded-[var(--radius-item)] border border-border-subtle bg-well/60 px-3 py-1.5 text-text-secondary"
        data-testid="bookmarks-message"
      >
        <span class="min-w-0 truncate">{{ message }}</span>
        <button
          type="button"
          class="shrink-0 text-text-muted hover:text-text-primary"
          aria-label="关闭提示"
          @click="message = ''"
        >
          ×
        </button>
      </div>

      <BookmarksCreateBar
        :creating-kind="creatingKind"
        :target-label="targetLabel"
        :focus-token="createFocusToken"
        :busy="busy"
        @create-folder="createFolder"
        @create-bookmark="createBookmark"
        @cancel="creatingKind = null"
      />

      <template v-if="searching">
        <div class="mb-2 flex items-center justify-between text-text-muted">
          <span>搜索「{{ query.trim() }}」· 共 {{ searchResults.length }} 项（右键可复制、编辑或定位所在文件夹）</span>
        </div>
        <div
          v-if="searchResults.length > 0"
          class="divide-y divide-border-subtle rounded-[var(--radius-item)] border border-border-subtle bg-card"
        >
          <BookmarksRowItem
            v-for="node in searchResults"
            :key="node.bookmarkId"
            mode="search"
            :node="node"
            :highlighted="highlightedId === node.bookmarkId"
            :editing="editingId === node.bookmarkId"
            :menu-open="rowMenuId === node.bookmarkId"
            :confirm-remove="confirmRemoveId === node.bookmarkId"
            :item-count="folderItemCount(node)"
            :favicon-src="faviconForUrl(node.url)"
            :active-session="activeSession"
            @open-url="(url, bg) => openBookmark(url, { background: bg })"
            @open-background="openInBackground"
            @open-folder-background="openFolderInBackground"
            @copy-url="copyBookmarkUrl"
            @reveal-node="revealNodeInOutline"
            @toggle-menu="toggleRowMenu"
            @context-menu="(item) => openRowContextMenu(item, true)"
            @start-edit="startEdit"
            @save-edit="saveEdit"
            @cancel-edit="editingId = null"
            @move-other-scope="moveToOtherScope"
            @remove="remove"
          />
        </div>
        <div
          v-else
          class="flex flex-col items-center justify-center rounded-[var(--radius-item)] border border-dashed border-border-subtle py-12 text-center text-text-muted"
        >
          <p>没有匹配的书签。</p>
        </div>
      </template>

      <div v-else class="space-y-3">
        <BookmarksOutlineSection
          v-for="section in outlineRootSections"
          :key="`${activeScope}-${section.root}`"
          :active-scope="activeScope"
          :section="section"
          :expanded-keys="expandedKeys"
          :drag-id="dragId"
          :drop-target-key="dropTargetKey"
          :row-drop-state="rowDropState"
          :highlighted-id="highlightedId"
          :editing-id="editingId"
          :row-menu-id="rowMenuId"
          :confirm-remove-id="confirmRemoveId"
          :item-counts="childCountMap"
          :favicon-for-url="faviconForUrl"
          :active-session="activeSession"
          @toggle-root="toggleRoot"
          @root-context-menu="openRootContextMenu"
          @toggle-folder="toggleFolderRow"
          @open-create-at="(kind, target) => openCreateFormAt(kind, target)"
          @open-url="(url, bg) => openBookmark(url, { background: bg })"
          @open-background="openInBackground"
          @open-folder-background="openFolderInBackground"
          @copy-url="copyBookmarkUrl"
          @toggle-menu="toggleRowMenu"
          @context-menu="(item) => openRowContextMenu(item, false)"
          @start-edit="startEdit"
          @save-edit="saveEdit"
          @cancel-edit="editingId = null"
          @move-other-scope="moveToOtherScope"
          @remove="remove"
          @set-drop-target="dropTargetKey = $event"
          @clear-drop-target="clearDropTarget"
          @drop-to-root="(scope, root, ev) => dropToRoot(scope, root, ev)"
          @drop-to-folder="(scope, root, folderId, ev) => dropToFolder(scope, root, folderId, ev)"
          @drag-start="onRowDragStart"
          @drag-over="onRowDragOver"
          @drop-row="onRowDrop"
          @drag-end="onDragEnd"
        />
      </div>
    </main>
  </div>
</template>

<script setup lang="ts">
import BookmarksCreateBar from './BookmarksCreateBar.vue'
import BookmarksOutlineSection from './BookmarksOutlineSection.vue'
import BookmarksRowItem from './BookmarksRowItem.vue'
import BookmarksToolbar from './BookmarksToolbar.vue'
import { useBookmarksWorkspace } from './useBookmarksWorkspace'

const {
  activeScope,
  activeSession,
  globalBookmarkNodes,
  sessionBookmarkNodes,
  query,
  dragId,
  dropTargetKey,
  rowDropState,
  highlightedId,
  message,
  busy,
  expandedKeys,
  moreMenuOpen,
  rowMenuId,
  creatingKind,
  createFocusToken,
  editingId,
  confirmRemoveId,
  searching,
  searchResults,
  childCountMap,
  outlineRootSections,
  targetLabel,
  faviconForUrl,
  openBookmark,
  toggleRoot,
  toggleFolderRow,
  expandAllFolders,
  collapseAllFolders,
  switchScope,
  folderItemCount,
  revealNodeInOutline,
  closeMenus,
  toggleMoreMenu,
  toggleRowMenu,
  openRowContextMenu,
  openRootContextMenu,
  openBlankContextMenu,
  openCreateForm,
  openCreateFormAt,
  createFolder,
  createBookmark,
  startEdit,
  saveEdit,
  openInBackground,
  openFolderInBackground,
  copyBookmarkUrl,
  moveToOtherScope,
  remove,
  runImportHtml,
  runExportHtml,
  clearDropTarget,
  onDragEnd,
  onRowDragStart,
  onRowDragOver,
  onRowDrop,
  dropToFolder,
  dropToRoot,
  onWorkspaceEscape,
} = useBookmarksWorkspace()
</script>

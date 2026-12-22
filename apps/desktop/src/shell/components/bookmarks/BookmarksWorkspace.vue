<!-- 书签管理器（设置 › 个人数据）：单栏可折叠大纲（顶部双作用域切换 + 唯一搜索框 + 原地展开/收起目录 + 对齐 URL / 行内新建编辑 / 拖拽与一键跨作用域迁移 / 导入导出）。 -->
<template>
  <div
    data-testid="bookmarks-workspace"
    class="flex min-h-0 flex-1 flex-col bg-card"
    @click="closeMenus"
    @keydown.esc="onWorkspaceEscape"
  >
    <!-- 顶部工具栏：作用域切换 + 搜索框 + 添加书签/新建文件夹 + 更多菜单 -->
    <div class="flex shrink-0 flex-wrap items-center gap-2 border-b border-border-subtle bg-card px-4 py-2 text-xs">
      <!-- 双作用域分段切换（同时支持拖拽书签到另一作用域） -->
      <div
        class="flex shrink-0 items-center rounded-[var(--radius-sm)] bg-well p-0.5"
        role="tablist"
        aria-label="书签作用域"
      >
        <button
          type="button"
          role="tab"
          :aria-selected="activeScope === 'global'"
          data-testid="bookmarks-scope-global"
          :class="
            cn(
              'flex items-center gap-1.5 rounded-[var(--radius-sm)] px-2.5 py-1 text-xs transition-colors',
              activeScope === 'global'
                ? 'bg-card font-medium text-text-primary shadow-xs'
                : 'text-text-secondary hover:text-text-primary',
              dropTargetKey === 'scope:global' ? 'ring-1 ring-accent bg-accent/10 text-accent' : '',
            )
          "
          @click="switchScope('global')"
          @dragover.prevent="dropTargetKey = 'scope:global'"
          @dragleave="clearDropTarget('scope:global')"
          @drop.stop.prevent="dropToRoot('global', 'toolbar')"
        >
          <span>全局书签</span>
          <span class="text-2xs text-text-muted">{{ globalBookmarkNodes.length }}</span>
        </button>

        <button
          v-if="activeSession !== null"
          type="button"
          role="tab"
          :aria-selected="activeScope === 'session'"
          data-testid="bookmarks-scope-session"
          :class="
            cn(
              'flex items-center gap-1.5 rounded-[var(--radius-sm)] px-2.5 py-1 text-xs transition-colors',
              activeScope === 'session'
                ? 'bg-card font-medium text-text-primary shadow-xs'
                : 'text-text-secondary hover:text-text-primary',
              dropTargetKey === 'scope:session' ? 'ring-1 ring-accent bg-accent/10 text-accent' : '',
            )
          "
          @click="switchScope('session')"
          @dragover.prevent="dropTargetKey = 'scope:session'"
          @dragleave="clearDropTarget('scope:session')"
          @drop.stop.prevent="dropToRoot('session', 'toolbar')"
        >
          <span
            :class="cn('shell-identity-dot h-1.5 w-1.5 shrink-0 rounded-full', identityClass(activeSession.color))"
          />
          <span class="max-w-[120px] truncate">{{ activeSession.name }}</span>
          <span class="text-2xs text-text-muted">{{ sessionBookmarkNodes.length }}</span>
        </button>
      </div>

      <div class="relative min-w-[180px] flex-1 max-w-[320px]">
        <svg
          width="13"
          height="13"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          class="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-text-muted"
          aria-hidden="true"
        >
          <circle cx="11" cy="11" r="8" />
          <path d="m21 21-4.3-4.3" />
        </svg>
        <input
          v-model="query"
          data-testid="bookmarks-manager-search"
          class="shell-field !mb-0 !h-7 !w-full !pr-7 !pl-8 !text-xs"
          placeholder="搜索全部书签标题或网址"
        />
        <button
          v-if="query !== ''"
          type="button"
          class="absolute top-1/2 right-1.5 flex h-4 w-4 -translate-y-1/2 items-center justify-center rounded text-text-muted hover:bg-well hover:text-text-primary"
          aria-label="清除搜索"
          @click="query = ''"
        >
          <svg
            width="11"
            height="11"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2.2"
            aria-hidden="true"
          >
            <path d="M18 6 6 18M6 6l12 12" />
          </svg>
        </button>
      </div>

      <span class="flex-1" />

      <button
        type="button"
        class="shell-btn !h-7 shrink-0 gap-1"
        data-testid="bookmarks-new-bookmark"
        :disabled="busy"
        @click.stop="openCreateForm('url')"
      >
        <svg
          width="12"
          height="12"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2.2"
          aria-hidden="true"
        >
          <path d="M12 5v14M5 12h14" />
        </svg>
        <span>添加书签</span>
      </button>

      <button
        type="button"
        class="shell-btn !h-7 shrink-0 gap-1"
        data-testid="bookmarks-new-folder"
        :disabled="busy"
        @click.stop="openCreateForm('folder')"
      >
        <svg
          width="12"
          height="12"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          aria-hidden="true"
        >
          <path d="M12 10v6M9 13h6M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
        </svg>
        <span>新建文件夹</span>
      </button>

      <div class="relative shrink-0" @click.stop>
        <button
          type="button"
          class="shell-nav-btn"
          :class="{ active: moreMenuOpen }"
          data-testid="bookmarks-more-menu"
          aria-label="更多操作"
          :aria-expanded="moreMenuOpen"
          :disabled="busy"
          @click="toggleMoreMenu"
        >
          <svg
            width="14"
            height="14"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            aria-hidden="true"
          >
            <circle cx="12" cy="5" r="1.5" fill="currentColor" />
            <circle cx="12" cy="12" r="1.5" fill="currentColor" />
            <circle cx="12" cy="19" r="1.5" fill="currentColor" />
          </svg>
        </button>
        <div
          v-if="moreMenuOpen"
          class="shell-dropdown-menu absolute top-full right-0 z-30 mt-1 w-40 p-1 text-xs"
          role="menu"
        >
          <button
            type="button"
            class="flex w-full items-center gap-2 rounded-[var(--radius-sm)] px-2.5 py-1.5 text-left text-text-primary transition-colors hover:bg-well"
            role="menuitem"
            @click="expandAllFolders"
          >
            展开全部文件夹
          </button>
          <button
            type="button"
            class="flex w-full items-center gap-2 rounded-[var(--radius-sm)] px-2.5 py-1.5 text-left text-text-primary transition-colors hover:bg-well"
            role="menuitem"
            @click="collapseAllFolders"
          >
            收起全部文件夹
          </button>
          <div class="my-1 border-t border-border-subtle" role="separator" />
          <button
            type="button"
            class="flex w-full items-center gap-2 rounded-[var(--radius-sm)] px-2.5 py-1.5 text-left text-text-primary transition-colors hover:bg-well"
            data-testid="bookmarks-import"
            role="menuitem"
            :disabled="busy"
            @click="runImportHtml"
          >
            导入 HTML…
          </button>
          <button
            type="button"
            class="flex w-full items-center gap-2 rounded-[var(--radius-sm)] px-2.5 py-1.5 text-left text-text-primary transition-colors hover:bg-well"
            data-testid="bookmarks-export"
            role="menuitem"
            :disabled="busy"
            @click="runExportHtml"
          >
            导出 HTML…
          </button>
        </div>
      </div>
    </div>

    <!-- 单栏主体 -->
    <main class="min-h-0 flex-1 overflow-y-auto px-4 py-3 text-xs">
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

      <!-- 行内新建表单：显示目标路径，回车提交，Esc 取消 -->
      <form
        v-if="creatingKind === 'folder'"
        class="mb-3 flex flex-wrap items-center gap-2 rounded-[var(--radius-item)] border border-accent/40 bg-well/60 px-3 py-2"
        @submit.prevent="createFolder"
        @keydown.esc.stop="cancelCreate"
      >
        <span class="shrink-0 rounded bg-card px-1.5 py-0.5 text-2xs text-text-muted">位置：{{ targetLabel }}</span>
        <input
          ref="newFolderInput"
          v-model="newFolderTitle"
          data-testid="bookmarks-new-folder-title"
          class="shell-field !mb-0 !h-7 min-w-[180px] flex-1 !text-xs"
          placeholder="输入新文件夹名称，回车创建"
        />
        <button type="submit" class="shell-btn-primary !h-7 shrink-0" :disabled="busy || newFolderTitle.trim() === ''">
          创建
        </button>
        <button type="button" class="shell-btn !h-7 shrink-0" @click="cancelCreate">取消</button>
      </form>

      <form
        v-else-if="creatingKind === 'url'"
        class="mb-3 flex flex-wrap items-center gap-2 rounded-[var(--radius-item)] border border-accent/40 bg-well/60 px-3 py-2"
        @submit.prevent="createBookmark"
        @keydown.esc.stop="cancelCreate"
      >
        <span class="shrink-0 rounded bg-card px-1.5 py-0.5 text-2xs text-text-muted">位置：{{ targetLabel }}</span>
        <input
          ref="newBookmarkUrlInput"
          v-model="newBookmarkUrl"
          data-testid="bookmarks-new-bookmark-url"
          class="shell-field !mb-0 !h-7 min-w-[200px] flex-1 !text-xs"
          placeholder="网址，如 https://example.com"
        />
        <input
          v-model="newBookmarkTitle"
          data-testid="bookmarks-new-bookmark-title"
          class="shell-field !mb-0 !h-7 w-44 !text-xs"
          placeholder="标题（留空则用网址）"
        />
        <button type="submit" class="shell-btn-primary !h-7 shrink-0" :disabled="busy || newBookmarkUrl.trim() === ''">
          添加
        </button>
        <button type="button" class="shell-btn !h-7 shrink-0" @click="cancelCreate">取消</button>
      </form>

      <!-- 搜索结果模式：跨双作用域扁平列表，标注作用域与所在路径 -->
      <template v-if="searching">
        <div class="mb-2 flex items-center justify-between text-text-muted">
          <span>搜索「{{ query.trim() }}」· 共 {{ searchResults.length }} 项（跨全局与当前身份）</span>
        </div>
        <div
          v-if="searchResults.length > 0"
          class="divide-y divide-border-subtle rounded-[var(--radius-item)] border border-border-subtle bg-card"
        >
          <div
            v-for="node in searchResults"
            :key="node.bookmarkId"
            class="group relative flex items-center gap-2.5 px-3 py-2 transition-colors hover:bg-well/50"
            data-testid="bookmarks-row"
          >
            <template v-if="editingId === node.bookmarkId">
              <form
                class="flex min-w-0 flex-1 flex-wrap items-center gap-2"
                @submit.prevent="saveEdit(node)"
                @keydown.esc.stop="editingId = null"
              >
                <input
                  ref="editTitleInput"
                  v-model="draftTitle"
                  class="shell-field !mb-0 !h-7 min-w-[140px] flex-1 !text-xs"
                  data-testid="bookmarks-rename-input"
                  placeholder="标题"
                />
                <input
                  v-if="node.kind === 'url'"
                  v-model="draftUrl"
                  class="shell-field !mb-0 !h-7 min-w-[180px] flex-1 !text-xs"
                  data-testid="bookmarks-edit-url-input"
                  placeholder="https://..."
                />
                <button type="submit" class="shell-btn-primary !h-7 shrink-0">保存</button>
                <button type="button" class="shell-btn !h-7 shrink-0" @click="editingId = null">取消</button>
              </form>
            </template>
            <template v-else>
              <span class="flex h-4 w-4 shrink-0 items-center justify-center text-text-muted" aria-hidden="true">
                <svg
                  v-if="node.kind === 'folder'"
                  width="14"
                  height="14"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2"
                >
                  <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
                </svg>
                <SiteFavicon v-else :src="faviconForUrl(node.url)" fallback="globe" />
              </span>
              <button
                type="button"
                class="min-w-0 flex-1 truncate text-left font-medium text-text-primary hover:text-accent"
                @click="
                  node.kind === 'folder'
                    ? revealFolderFromSearch(node)
                    : openBookmark(node.url ?? '', { background: $event.metaKey || $event.ctrlKey })
                "
              >
                {{ node.title }}
              </button>
              <span class="shrink-0 rounded bg-well px-1.5 py-0.5 text-2xs text-text-muted">
                {{ node.scope === 'global' ? '全局' : (activeSession?.name ?? '当前身份') }}
              </span>
              <span
                v-if="node.kind === 'url'"
                class="w-[38%] max-w-[380px] shrink-0 truncate text-left text-text-muted"
                :title="node.url ?? ''"
              >
                {{ node.url }}
              </span>
              <span v-else class="shrink-0 text-2xs text-text-muted">{{ folderItemCount(node) }} 项</span>
              <div class="relative shrink-0" @click.stop>
                <button
                  type="button"
                  :class="
                    cn(
                      'flex h-6 w-6 items-center justify-center rounded-[var(--radius-sm)] transition-colors',
                      rowMenuId === node.bookmarkId
                        ? 'bg-well text-text-primary'
                        : 'text-text-muted/55 hover:bg-well hover:text-text-primary group-hover:text-text-secondary',
                    )
                  "
                  :aria-label="`操作 ${node.title}`"
                  :aria-expanded="rowMenuId === node.bookmarkId"
                  @click="toggleRowMenu(node.bookmarkId)"
                >
                  <svg
                    width="13"
                    height="13"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="2"
                    aria-hidden="true"
                  >
                    <circle cx="12" cy="5" r="1.5" fill="currentColor" />
                    <circle cx="12" cy="12" r="1.5" fill="currentColor" />
                    <circle cx="12" cy="19" r="1.5" fill="currentColor" />
                  </svg>
                </button>
                <div
                  v-if="rowMenuId === node.bookmarkId"
                  class="shell-dropdown-menu absolute top-full right-0 z-30 mt-1 w-40 p-1 text-xs"
                  role="menu"
                >
                  <button
                    v-if="node.kind === 'url'"
                    type="button"
                    class="flex w-full items-center gap-2 rounded-[var(--radius-sm)] px-2.5 py-1.5 text-left text-text-primary transition-colors hover:bg-well"
                    role="menuitem"
                    @click="openInBackground(node)"
                  >
                    后台新标签打开
                  </button>
                  <button
                    type="button"
                    class="flex w-full items-center gap-2 rounded-[var(--radius-sm)] px-2.5 py-1.5 text-left text-text-primary transition-colors hover:bg-well"
                    role="menuitem"
                    @click="startEdit(node)"
                  >
                    {{ node.kind === 'folder' ? '重命名' : '编辑' }}
                  </button>
                  <button
                    v-if="activeSession !== null"
                    type="button"
                    class="flex w-full items-center gap-2 rounded-[var(--radius-sm)] px-2.5 py-1.5 text-left text-text-primary transition-colors hover:bg-well"
                    role="menuitem"
                    @click="moveToOtherScope(node)"
                  >
                    {{ node.scope === 'global' ? `移到「${activeSession.name}」` : '移到「全局书签」' }}
                  </button>
                  <button
                    type="button"
                    :class="
                      cn(
                        'flex w-full items-center gap-2 rounded-[var(--radius-sm)] px-2.5 py-1.5 text-left transition-colors',
                        confirmRemoveId === node.bookmarkId
                          ? 'bg-danger/15 font-medium text-danger'
                          : 'text-danger hover:bg-danger/10',
                      )
                    "
                    role="menuitem"
                    @click="remove(node)"
                  >
                    {{ confirmRemoveId === node.bookmarkId ? '再点确认删除' : '删除' }}
                  </button>
                </div>
              </div>
            </template>
          </div>
        </div>
        <div
          v-else
          class="flex flex-col items-center justify-center rounded-[var(--radius-item)] border border-dashed border-border-subtle py-12 text-center text-text-muted"
        >
          <p>没有匹配的书签。</p>
        </div>
      </template>

      <!-- 单栏可折叠大纲模式：书签栏 + 其他书签 -->
      <template v-else>
        <div class="space-y-3">
          <section
            v-for="section in outlineRootSections"
            :key="`${activeScope}-${section.root}`"
            class="overflow-visible rounded-[var(--radius-item)] border border-border-subtle bg-card"
          >
            <!-- 根节点头部（书签栏 / 其他书签） -->
            <div
              :class="
                cn(
                  'group flex items-center gap-2 px-3 py-2 transition-colors',
                  isExpanded(rootKey(activeScope, section.root)) && section.rows.length > 0
                    ? 'border-b border-border-subtle'
                    : '',
                  dropTargetKey === rootKey(activeScope, section.root)
                    ? 'ring-1 ring-accent bg-accent/10'
                    : 'bg-well/40 hover:bg-well/70',
                )
              "
              @dragover.prevent="dropTargetKey = rootKey(activeScope, section.root)"
              @dragleave="clearDropTarget(rootKey(activeScope, section.root))"
              @drop.stop.prevent="dropToRoot(activeScope, section.root)"
            >
              <button
                type="button"
                class="flex min-w-0 flex-1 items-center gap-2 text-left"
                :data-testid="
                  activeScope === 'global' ? `bookmarks-global-root-${section.root}` : `bookmarks-root-${section.root}`
                "
                @click="toggleRoot(section.root)"
              >
                <svg
                  width="12"
                  height="12"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2.2"
                  :class="
                    cn(
                      'shrink-0 text-text-muted transition-transform duration-150',
                      isExpanded(rootKey(activeScope, section.root)) ? 'rotate-90' : '',
                    )
                  "
                  aria-hidden="true"
                >
                  <path d="m9 18 6-6-6-6" />
                </svg>
                <svg
                  width="14"
                  height="14"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2"
                  class="shrink-0 text-text-secondary"
                  aria-hidden="true"
                >
                  <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
                </svg>
                <span class="font-semibold text-text-primary">{{ section.label }}</span>
                <span class="text-2xs text-text-muted">{{ section.directCount }} 项</span>
              </button>

              <div
                class="flex shrink-0 items-center gap-1 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100"
              >
                <button
                  type="button"
                  class="rounded-[var(--radius-sm)] px-1.5 py-0.5 text-2xs text-text-secondary hover:bg-card hover:text-text-primary"
                  @click.stop="openCreateFormAt('url', { scope: activeScope, root: section.root, folderId: '' })"
                >
                  + 书签
                </button>
                <button
                  type="button"
                  class="rounded-[var(--radius-sm)] px-1.5 py-0.5 text-2xs text-text-secondary hover:bg-card hover:text-text-primary"
                  @click.stop="openCreateFormAt('folder', { scope: activeScope, root: section.root, folderId: '' })"
                >
                  + 文件夹
                </button>
              </div>
            </div>

            <!-- 展开后的大纲行（书签与子文件夹按层级缩进） -->
            <div v-if="isExpanded(rootKey(activeScope, section.root))" class="divide-y divide-border-subtle">
              <template v-if="section.rows.length > 0">
                <template v-for="row in section.rows" :key="row.key">
                  <!-- 空文件夹展开提示行 -->
                  <div
                    v-if="row.kind === 'empty'"
                    :class="cn('py-1.5 pr-3 text-2xs text-text-muted', outlineIndentClass(row.depth))"
                  >
                    <span class="pl-5">空文件夹</span>
                  </div>

                  <!-- 真实书签或文件夹行 -->
                  <div
                    v-else
                    :class="
                      cn(
                        'group relative flex items-center gap-2 py-2 pr-3 transition-colors hover:bg-well/50',
                        outlineIndentClass(row.depth),
                        dragId === row.node.bookmarkId ? 'opacity-45' : '',
                        row.node.kind === 'folder' && dropTargetKey === folderKey(row.node.bookmarkId)
                          ? 'ring-1 ring-inset ring-accent bg-accent/10'
                          : '',
                      )
                    "
                    :draggable="editingId !== row.node.bookmarkId"
                    data-testid="bookmarks-row"
                    @dragstart="dragId = row.node.bookmarkId"
                    @dragover.prevent="onRowDragOver(row.node)"
                    @dragleave="
                      row.node.kind === 'folder' ? clearDropTarget(folderKey(row.node.bookmarkId)) : undefined
                    "
                    @drop.stop.prevent="onRowDrop(row.node, row.siblingIndex)"
                    @dragend="onDragEnd"
                  >
                    <template v-if="editingId === row.node.bookmarkId">
                      <form
                        class="flex min-w-0 flex-1 flex-wrap items-center gap-2"
                        @submit.prevent="saveEdit(row.node)"
                        @keydown.esc.stop="editingId = null"
                      >
                        <input
                          ref="editTitleInput"
                          v-model="draftTitle"
                          class="shell-field !mb-0 !h-7 min-w-[140px] flex-1 !text-xs"
                          data-testid="bookmarks-rename-input"
                          placeholder="标题"
                        />
                        <input
                          v-if="row.node.kind === 'url'"
                          v-model="draftUrl"
                          class="shell-field !mb-0 !h-7 min-w-[180px] flex-1 !text-xs"
                          data-testid="bookmarks-edit-url-input"
                          placeholder="https://..."
                        />
                        <button type="submit" class="shell-btn-primary !h-7 shrink-0">保存</button>
                        <button type="button" class="shell-btn !h-7 shrink-0" @click="editingId = null">取消</button>
                      </form>
                    </template>

                    <template v-else>
                      <!-- 文件夹行：原地展开/收起 -->
                      <template v-if="row.node.kind === 'folder'">
                        <button
                          type="button"
                          class="flex min-w-0 flex-1 items-center gap-2 text-left"
                          :data-testid="`bookmarks-folder-${row.node.bookmarkId}`"
                          @click="toggleFolderRow(row.node)"
                        >
                          <svg
                            width="11"
                            height="11"
                            viewBox="0 0 24 24"
                            fill="none"
                            stroke="currentColor"
                            stroke-width="2.2"
                            :class="
                              cn(
                                'shrink-0 text-text-muted transition-transform duration-150',
                                isExpanded(folderKey(row.node.bookmarkId)) ? 'rotate-90' : '',
                              )
                            "
                            aria-hidden="true"
                          >
                            <path d="m9 18 6-6-6-6" />
                          </svg>
                          <svg
                            width="14"
                            height="14"
                            viewBox="0 0 24 24"
                            fill="none"
                            stroke="currentColor"
                            stroke-width="2"
                            :class="
                              cn(
                                'shrink-0',
                                isExpanded(folderKey(row.node.bookmarkId)) ? 'text-accent' : 'text-text-muted',
                              )
                            "
                            aria-hidden="true"
                          >
                            <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
                          </svg>
                          <span class="min-w-0 flex-1 truncate font-medium text-text-primary">
                            {{ row.node.title }}
                          </span>
                        </button>
                        <span class="shrink-0 text-2xs text-text-muted">{{ folderItemCount(row.node) }} 项</span>
                      </template>

                      <!-- 书签行：图标 + 标题 + 左对齐 URL -->
                      <template v-else>
                        <span class="w-[11px] shrink-0" aria-hidden="true" />
                        <span
                          class="flex h-4 w-4 shrink-0 items-center justify-center text-text-muted"
                          aria-hidden="true"
                        >
                          <SiteFavicon :src="faviconForUrl(row.node.url)" fallback="globe" />
                        </span>
                        <button
                          type="button"
                          class="min-w-0 flex-1 truncate text-left font-medium text-text-primary hover:text-accent"
                          @click="openBookmark(row.node.url ?? '', { background: $event.metaKey || $event.ctrlKey })"
                        >
                          {{ row.node.title }}
                        </button>
                        <span
                          class="w-[42%] max-w-[420px] shrink-0 truncate text-left text-text-muted"
                          :title="row.node.url ?? ''"
                        >
                          {{ row.node.url }}
                        </span>
                      </template>

                      <!-- 行尾操作菜单 -->
                      <div class="relative shrink-0" @click.stop>
                        <button
                          type="button"
                          :class="
                            cn(
                              'flex h-6 w-6 items-center justify-center rounded-[var(--radius-sm)] transition-colors',
                              rowMenuId === row.node.bookmarkId
                                ? 'bg-well text-text-primary'
                                : 'text-text-muted/55 hover:bg-well hover:text-text-primary group-hover:text-text-secondary',
                            )
                          "
                          :aria-label="`操作 ${row.node.title}`"
                          :aria-expanded="rowMenuId === row.node.bookmarkId"
                          @click="toggleRowMenu(row.node.bookmarkId)"
                        >
                          <svg
                            width="13"
                            height="13"
                            viewBox="0 0 24 24"
                            fill="none"
                            stroke="currentColor"
                            stroke-width="2"
                            aria-hidden="true"
                          >
                            <circle cx="12" cy="5" r="1.5" fill="currentColor" />
                            <circle cx="12" cy="12" r="1.5" fill="currentColor" />
                            <circle cx="12" cy="19" r="1.5" fill="currentColor" />
                          </svg>
                        </button>

                        <div
                          v-if="rowMenuId === row.node.bookmarkId"
                          class="shell-dropdown-menu absolute top-full right-0 z-30 mt-1 w-40 p-1 text-xs"
                          role="menu"
                        >
                          <template v-if="row.node.kind === 'folder'">
                            <button
                              type="button"
                              class="flex w-full items-center gap-2 rounded-[var(--radius-sm)] px-2.5 py-1.5 text-left text-text-primary transition-colors hover:bg-well"
                              role="menuitem"
                              @click="
                                openCreateFormAt('url', {
                                  scope: row.node.scope,
                                  root: row.node.root,
                                  folderId: row.node.bookmarkId,
                                })
                              "
                            >
                              在此添加书签
                            </button>
                            <button
                              type="button"
                              class="flex w-full items-center gap-2 rounded-[var(--radius-sm)] px-2.5 py-1.5 text-left text-text-primary transition-colors hover:bg-well"
                              role="menuitem"
                              @click="
                                openCreateFormAt('folder', {
                                  scope: row.node.scope,
                                  root: row.node.root,
                                  folderId: row.node.bookmarkId,
                                })
                              "
                            >
                              在此新建子文件夹
                            </button>
                            <div class="my-1 border-t border-border-subtle" role="separator" />
                          </template>
                          <button
                            v-else
                            type="button"
                            class="flex w-full items-center gap-2 rounded-[var(--radius-sm)] px-2.5 py-1.5 text-left text-text-primary transition-colors hover:bg-well"
                            role="menuitem"
                            @click="openInBackground(row.node)"
                          >
                            后台新标签打开
                          </button>
                          <button
                            type="button"
                            class="flex w-full items-center gap-2 rounded-[var(--radius-sm)] px-2.5 py-1.5 text-left text-text-primary transition-colors hover:bg-well"
                            role="menuitem"
                            @click="startEdit(row.node)"
                          >
                            {{ row.node.kind === 'folder' ? '重命名' : '编辑' }}
                          </button>
                          <button
                            v-if="activeSession !== null"
                            type="button"
                            class="flex w-full items-center gap-2 rounded-[var(--radius-sm)] px-2.5 py-1.5 text-left text-text-primary transition-colors hover:bg-well"
                            role="menuitem"
                            @click="moveToOtherScope(row.node)"
                          >
                            {{ row.node.scope === 'global' ? `移到「${activeSession.name}」` : '移到「全局书签」' }}
                          </button>
                          <button
                            type="button"
                            :class="
                              cn(
                                'flex w-full items-center gap-2 rounded-[var(--radius-sm)] px-2.5 py-1.5 text-left transition-colors',
                                confirmRemoveId === row.node.bookmarkId
                                  ? 'bg-danger/15 font-medium text-danger'
                                  : 'text-danger hover:bg-danger/10',
                              )
                            "
                            role="menuitem"
                            @click="remove(row.node)"
                          >
                            {{ confirmRemoveId === row.node.bookmarkId ? '再点确认删除' : '删除' }}
                          </button>
                        </div>
                      </div>
                    </template>
                  </div>
                </template>
              </template>
              <div v-else class="px-4 py-4 text-center text-2xs text-text-muted">
                此区域暂无书签，可点击上方「添加书签」或拖拽条目至此。
              </div>
            </div>
          </section>
        </div>
      </template>
    </main>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { BookmarkNodeView, BookmarkScope } from '@ginko/contracts'
import { cn } from '../../cn'
import { identityClass } from '../../identity'
import { useNavigation } from '../../composables/useNavigation'
import { useRecords } from '../../composables/useRecords'
import { useShellStore } from '../../store'
import SiteFavicon from '../browser/SiteFavicon.vue'

type CreateTarget = { scope: BookmarkScope; root: 'toolbar' | 'other'; folderId: string }
type OutlineRow =
  | { kind: 'node'; key: string; node: BookmarkNodeView; depth: number; siblingIndex: number }
  | { kind: 'empty'; key: string; depth: number }

const store = useShellStore()
const activeSession = computed(() => store.activeSession)
const { openBookmark } = useNavigation()
const { globalBookmarkNodes, sessionBookmarkNodes, bookmarkNodes, faviconForUrl, loadBookmarkTree } = useRecords()

const roots = [
  { value: 'toolbar' as const, label: '书签栏' },
  { value: 'other' as const, label: '其他书签' },
]

const activeScope = ref<BookmarkScope>('global')
const userPickedScope = ref(false)
const createTarget = ref<CreateTarget>({ scope: 'global', root: 'toolbar', folderId: '' })
const query = ref('')
const dragId = ref<string | null>(null)
const dropTargetKey = ref<string | null>(null)
const message = ref('')
const busy = ref(false)

// 默认展开两个作用域的「书签栏」根，子文件夹默认收起、点开即原地展开。
const expandedKeys = ref<Set<string>>(new Set(['root:global:toolbar', 'root:session:toolbar']))

function rootKey(scope: BookmarkScope, root: 'toolbar' | 'other'): string {
  return `root:${scope}:${root}`
}

function folderKey(bookmarkId: string): string {
  return `folder:${bookmarkId}`
}

function isExpanded(key: string): boolean {
  return expandedKeys.value.has(key)
}

function toggleExpand(key: string): void {
  const next = new Set(expandedKeys.value)
  if (next.has(key)) next.delete(key)
  else next.add(key)
  expandedKeys.value = next
}

function toggleRoot(root: 'toolbar' | 'other'): void {
  toggleExpand(rootKey(activeScope.value, root))
  createTarget.value = { scope: activeScope.value, root, folderId: '' }
}

function toggleFolderRow(folder: BookmarkNodeView): void {
  toggleExpand(folderKey(folder.bookmarkId))
  createTarget.value = { scope: folder.scope, root: folder.root, folderId: folder.bookmarkId }
}

function expandPathTo(target: CreateTarget): void {
  const next = new Set(expandedKeys.value)
  next.add(rootKey(target.scope, target.root))
  if (target.folderId !== '') {
    const source = target.scope === 'global' ? globalBookmarkNodes.value : sessionBookmarkNodes.value
    const byId = new Map(source.map((node) => [node.bookmarkId, node]))
    let cursor = target.folderId
    const seen = new Set<string>()
    while (cursor !== '' && !seen.has(cursor)) {
      seen.add(cursor)
      next.add(folderKey(cursor))
      const node = byId.get(cursor)
      if (node === undefined) break
      cursor = node.parentId
    }
  }
  expandedKeys.value = next
}

function expandAllFolders(): void {
  closeMenus()
  const next = new Set(expandedKeys.value)
  for (const root of roots) next.add(rootKey(activeScope.value, root.value))
  for (const node of currentScopeNodes.value) {
    if (node.kind === 'folder') next.add(folderKey(node.bookmarkId))
  }
  expandedKeys.value = next
}

function collapseAllFolders(): void {
  closeMenus()
  const next = new Set(expandedKeys.value)
  for (const node of currentScopeNodes.value) {
    if (node.kind === 'folder') next.delete(folderKey(node.bookmarkId))
  }
  expandedKeys.value = next
}

function switchScope(scope: BookmarkScope): void {
  userPickedScope.value = true
  activeScope.value = scope
  createTarget.value = { scope, root: 'toolbar', folderId: '' }
  editingId.value = null
  closeMenus()
}

function syncInitialScopeIfGlobalEmpty(): void {
  if (userPickedScope.value) return
  if (
    activeScope.value === 'global' &&
    globalBookmarkNodes.value.length === 0 &&
    sessionBookmarkNodes.value.length > 0 &&
    activeSession.value !== null
  ) {
    activeScope.value = 'session'
    createTarget.value = { scope: 'session', root: 'toolbar', folderId: '' }
  }
}

const nodes = computed(() => bookmarkNodes.value)
const currentScopeNodes = computed(() =>
  activeScope.value === 'global' ? globalBookmarkNodes.value : sessionBookmarkNodes.value,
)
const searching = computed(() => query.value.trim() !== '')

const searchResults = computed(() => {
  const keyword = query.value.trim().toLowerCase()
  if (keyword === '') return []
  return [...nodes.value]
    .filter((node) => node.title.toLowerCase().includes(keyword) || (node.url ?? '').toLowerCase().includes(keyword))
    .sort((left, right) => {
      if (left.scope !== right.scope) return left.scope === 'global' ? -1 : 1
      if (left.root !== right.root) return left.root < right.root ? -1 : 1
      if (left.kind !== right.kind) return left.kind === 'folder' ? -1 : 1
      return left.title < right.title ? -1 : left.title > right.title ? 1 : 0
    })
    .slice(0, 200)
})

const childCountMap = computed(() => {
  const counts = new Map<string, number>()
  for (const node of nodes.value) {
    if (node.parentId !== '') {
      counts.set(node.parentId, (counts.get(node.parentId) ?? 0) + 1)
    }
  }
  return counts
})

function folderItemCount(folder: BookmarkNodeView): number {
  return childCountMap.value.get(folder.bookmarkId) ?? 0
}

const MAX_OUTLINE_DEPTH = 64

function buildOutlineRows(source: readonly BookmarkNodeView[], root: 'toolbar' | 'other'): OutlineRow[] {
  const byParent = new Map<string, BookmarkNodeView[]>()
  for (const node of source) {
    if (node.root !== root) continue
    const list = byParent.get(node.parentId) ?? []
    list.push(node)
    byParent.set(node.parentId, list)
  }
  for (const list of byParent.values()) {
    list.sort((left, right) => left.position - right.position)
  }

  const rows: OutlineRow[] = []
  const visited = new Set<string>()
  const walk = (parentId: string, depth: number): void => {
    if (depth >= MAX_OUTLINE_DEPTH) return
    const list = byParent.get(parentId) ?? []
    for (let index = 0; index < list.length; index++) {
      const node = list[index]
      if (node === undefined) continue
      if (node.kind === 'folder' && visited.has(node.bookmarkId)) continue
      rows.push({ kind: 'node', key: node.bookmarkId, node, depth, siblingIndex: index })
      if (node.kind === 'folder' && expandedKeys.value.has(folderKey(node.bookmarkId))) {
        visited.add(node.bookmarkId)
        const subChildren = byParent.get(node.bookmarkId) ?? []
        if (subChildren.length === 0) {
          rows.push({ kind: 'empty', key: `empty-${node.bookmarkId}`, depth: depth + 1 })
        } else {
          walk(node.bookmarkId, depth + 1)
        }
        visited.delete(node.bookmarkId)
      }
    }
  }
  walk('', 0)
  return rows
}

const outlineRootSections = computed(() => {
  const source = currentScopeNodes.value
  return roots.map((root) => {
    const directCount = source.filter((node) => node.root === root.value && node.parentId === '').length
    return {
      root: root.value,
      label: root.label,
      directCount,
      rows: buildOutlineRows(source, root.value),
    }
  })
})

const OUTLINE_INDENT_CLASSES = ['pl-3', 'pl-8', 'pl-13', 'pl-18', 'pl-23', 'pl-28'] as const

function outlineIndentClass(depth: number): string {
  return OUTLINE_INDENT_CLASSES[Math.min(Math.max(0, depth), OUTLINE_INDENT_CLASSES.length - 1)] ?? 'pl-28'
}

const targetLabel = computed(() => {
  const target = createTarget.value
  const scopeLabel = target.scope === 'global' ? '全局书签' : (activeSession.value?.name ?? '当前身份')
  const rootLabel = target.root === 'toolbar' ? '书签栏' : '其他书签'
  if (target.folderId === '') return `${scopeLabel} / ${rootLabel}`
  const source = target.scope === 'global' ? globalBookmarkNodes.value : sessionBookmarkNodes.value
  const folder = source.find((node) => node.bookmarkId === target.folderId)
  return folder === undefined ? `${scopeLabel} / ${rootLabel}` : `${scopeLabel} / ${rootLabel} / ${folder.title}`
})

function revealFolderFromSearch(folder: BookmarkNodeView): void {
  query.value = ''
  activeScope.value = folder.scope
  const target: CreateTarget = { scope: folder.scope, root: folder.root, folderId: folder.bookmarkId }
  createTarget.value = target
  expandPathTo(target)
}

// 顶栏「更多」菜单与行尾「⋮」菜单
const moreMenuOpen = ref(false)
const rowMenuId = ref<string | null>(null)

function closeMenus(): void {
  moreMenuOpen.value = false
  rowMenuId.value = null
}

function toggleMoreMenu(): void {
  rowMenuId.value = null
  moreMenuOpen.value = !moreMenuOpen.value
}

function toggleRowMenu(bookmarkId: string): void {
  moreMenuOpen.value = false
  if (rowMenuId.value === bookmarkId) {
    rowMenuId.value = null
  } else {
    rowMenuId.value = bookmarkId
    confirmRemoveId.value = null
  }
}

// 行内新建（文件夹 / 书签）
const creatingKind = ref<'folder' | 'url' | null>(null)
const newFolderTitle = ref('')
const newBookmarkTitle = ref('')
const newBookmarkUrl = ref('')
const newFolderInput = ref<HTMLInputElement | null>(null)
const newBookmarkUrlInput = ref<HTMLInputElement | null>(null)

async function openCreateForm(kind: 'folder' | 'url'): Promise<void> {
  if (createTarget.value.scope !== activeScope.value) {
    createTarget.value = { scope: activeScope.value, root: 'toolbar', folderId: '' }
  }
  await openCreateFormAt(kind, createTarget.value, true)
}

async function openCreateFormAt(kind: 'folder' | 'url', target: CreateTarget, toggle = false): Promise<void> {
  closeMenus()
  editingId.value = null
  if (toggle && creatingKind.value === kind) {
    creatingKind.value = null
    return
  }
  createTarget.value = target
  creatingKind.value = kind
  await nextTick()
  if (kind === 'folder') newFolderInput.value?.focus()
  else newBookmarkUrlInput.value?.focus()
}

function cancelCreate(): void {
  creatingKind.value = null
  newFolderTitle.value = ''
  newBookmarkTitle.value = ''
  newBookmarkUrl.value = ''
}

async function createFolder(): Promise<void> {
  const title = newFolderTitle.value.trim()
  if (title === '') return
  const target = createTarget.value
  busy.value = true
  try {
    await store.invoke('bookmark_createFolder', {
      scope: target.scope,
      root: target.root,
      parentId: target.folderId,
      title,
    })
    newFolderTitle.value = ''
    creatingKind.value = null
    expandPathTo(target)
  } finally {
    busy.value = false
  }
}

async function createBookmark(): Promise<void> {
  const rawUrl = newBookmarkUrl.value.trim()
  if (rawUrl === '') return
  const normalizedUrl = /^https?:\/\//i.test(rawUrl) ? rawUrl : `https://${rawUrl}`
  const title = newBookmarkTitle.value.trim() || normalizedUrl
  const target = createTarget.value
  busy.value = true
  try {
    const result = await store.invoke('bookmark_add', {
      scope: target.scope,
      root: target.root,
      parentId: target.folderId,
      title,
      url: normalizedUrl,
    })
    if (result === null) {
      message.value = '添加失败：仅支持 http(s) 网址'
      return
    }
    newBookmarkTitle.value = ''
    newBookmarkUrl.value = ''
    creatingKind.value = null
    expandPathTo(target)
  } finally {
    busy.value = false
  }
}

// 行内编辑（标题 + 网址）
const editingId = ref<string | null>(null)
const draftTitle = ref('')
const draftUrl = ref('')
const editTitleInput = ref<HTMLInputElement | HTMLInputElement[] | null>(null)

async function startEdit(node: BookmarkNodeView): Promise<void> {
  closeMenus()
  creatingKind.value = null
  editingId.value = node.bookmarkId
  draftTitle.value = node.title
  draftUrl.value = node.url ?? ''
  await nextTick()
  const el = Array.isArray(editTitleInput.value) ? editTitleInput.value[0] : editTitleInput.value
  el?.focus()
  el?.select()
}

async function saveEdit(node: BookmarkNodeView): Promise<void> {
  const title = draftTitle.value.trim()
  if (title === '') return
  const payload: { bookmarkId: string; title: string; url?: string } = { bookmarkId: node.bookmarkId, title }
  if (node.kind === 'url') {
    const rawUrl = draftUrl.value.trim()
    if (rawUrl === '') return
    payload.url = /^https?:\/\//i.test(rawUrl) ? rawUrl : `https://${rawUrl}`
  }
  const result = await store.invoke('bookmark_update', payload)
  if (result === null) {
    message.value = '保存失败：请检查网址是否为有效的 http(s) 地址'
    return
  }
  editingId.value = null
}

function openInBackground(node: BookmarkNodeView): void {
  closeMenus()
  if (node.url) openBookmark(node.url, { background: true })
}

async function moveToOtherScope(node: BookmarkNodeView): Promise<void> {
  closeMenus()
  if (activeSession.value === null) return
  const targetScope: BookmarkScope = node.scope === 'global' ? 'session' : 'global'
  await store.invoke('bookmark_move', {
    bookmarkId: node.bookmarkId,
    parentId: '',
    root: node.root,
    targetScope,
    ...(targetScope === 'session' ? { targetSessionId: activeSession.value.id } : {}),
  })
}

// 删除二次确认
const confirmRemoveId = ref<string | null>(null)
let confirmRemoveTimer: ReturnType<typeof setTimeout> | null = null

async function remove(node: BookmarkNodeView): Promise<void> {
  if (confirmRemoveId.value !== node.bookmarkId) {
    confirmRemoveId.value = node.bookmarkId
    if (confirmRemoveTimer !== null) clearTimeout(confirmRemoveTimer)
    confirmRemoveTimer = setTimeout(() => {
      confirmRemoveId.value = null
      confirmRemoveTimer = null
    }, 3000)
    return
  }
  if (confirmRemoveTimer !== null) clearTimeout(confirmRemoveTimer)
  confirmRemoveTimer = null
  confirmRemoveId.value = null
  rowMenuId.value = null
  await store.invoke('bookmark_remove', { bookmarkId: node.bookmarkId })
}

async function runImportHtml(): Promise<void> {
  closeMenus()
  busy.value = true
  try {
    const result = await store.invoke('migrate_chromeBookmarks', { mode: 'html', scope: activeScope.value })
    message.value =
      result === null
        ? '导入失败（详见提示）'
        : `导入 ${result.imported} 条，重复 ${result.duplicates} 条，跳过 ${result.skipped} 条`
    await loadBookmarkTree()
  } finally {
    busy.value = false
  }
}

async function runExportHtml(): Promise<void> {
  closeMenus()
  busy.value = true
  try {
    const result = await store.invoke('bookmark_exportHtml', { scope: activeScope.value })
    message.value = result === null ? '导出失败（详见提示）' : result.ok ? `已导出：${result.path ?? ''}` : '已取消导出'
  } finally {
    busy.value = false
  }
}

// 拖拽排序与跨目录/跨作用域移动
function clearDropTarget(key: string): void {
  if (dropTargetKey.value === key) dropTargetKey.value = null
}

function onDragEnd(): void {
  dragId.value = null
  dropTargetKey.value = null
}

function onRowDragOver(target: BookmarkNodeView): void {
  if (target.kind === 'folder' && dragId.value !== target.bookmarkId) {
    dropTargetKey.value = folderKey(target.bookmarkId)
  }
}

async function onRowDrop(target: BookmarkNodeView, siblingIndex: number): Promise<void> {
  const id = dragId.value
  onDragEnd()
  if (id === null || id === target.bookmarkId) return
  if (target.kind === 'folder') {
    await store.invoke('bookmark_move', {
      bookmarkId: id,
      parentId: target.bookmarkId,
      root: target.root,
      targetScope: target.scope,
      ...(target.scope === 'session' && target.sessionId !== null ? { targetSessionId: target.sessionId } : {}),
    })
    return
  }
  await store.invoke('bookmark_move', {
    bookmarkId: id,
    parentId: target.parentId,
    root: target.root,
    position: siblingIndex,
    targetScope: target.scope,
    ...(target.scope === 'session' && target.sessionId !== null ? { targetSessionId: target.sessionId } : {}),
  })
}

async function dropToRoot(scope: BookmarkScope, root: 'toolbar' | 'other'): Promise<void> {
  const id = dragId.value
  onDragEnd()
  if (id === null) return
  await store.invoke('bookmark_move', {
    bookmarkId: id,
    parentId: '',
    root,
    targetScope: scope,
    ...(scope === 'session' && activeSession.value !== null ? { targetSessionId: activeSession.value.id } : {}),
  })
}

function onWorkspaceEscape(event: KeyboardEvent): void {
  if (event.isComposing) return
  if (moreMenuOpen.value || rowMenuId.value !== null) {
    closeMenus()
    event.stopPropagation()
  }
}

onMounted(() => {
  syncInitialScopeIfGlobalEmpty()
  void loadBookmarkTree().then(() => {
    syncInitialScopeIfGlobalEmpty()
  })
})

watch(
  () => store.activeSession?.id ?? null,
  () => {
    if (activeScope.value === 'session') {
      createTarget.value = { scope: 'session', root: 'toolbar', folderId: '' }
    }
    editingId.value = null
    closeMenus()
    void loadBookmarkTree().then(() => {
      syncInitialScopeIfGlobalEmpty()
    })
  },
)

watch(
  () => store.snapshot?.window.bookmarksRevision ?? 0,
  () => {
    void loadBookmarkTree().then(() => {
      syncInitialScopeIfGlobalEmpty()
    })
  },
)

onBeforeUnmount(() => {
  if (confirmRemoveTimer !== null) clearTimeout(confirmRemoveTimer)
})
</script>

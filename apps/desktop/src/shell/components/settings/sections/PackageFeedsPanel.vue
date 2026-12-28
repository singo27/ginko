<!-- 官方多源订阅管理卡片（公开源 + 官方私有分桶，仅官方信任根，Bearer Token 单向入钥匙串永不回显）。 -->
<template>
  <div class="shell-settings-group" data-testid="package-feeds-panel">
    <div class="shell-settings-section-title">
      <div class="flex items-center gap-2">
        <h2 class="shell-settings-group-title">插件订阅源</h2>
        <span class="shell-badge shell-badge-muted shell-badge-code">{{ feeds.length }}</span>
      </div>

      <button
        type="button"
        data-testid="feed-add-open"
        class="shell-btn-accent shell-btn-sm shrink-0"
        :disabled="feedPending"
        @click="openCreateForm()"
      >
        添加私有源
      </button>
    </div>

    <section class="shell-settings-card">
      <div
        v-if="feedError"
        data-testid="feed-error-banner"
        class="shell-settings-notice shell-settings-notice-danger border-t-0 border-b border-border-subtle/75"
      >
        {{ feedError }}
      </div>

      <!-- 内联新建 / 编辑订阅源表单 -->
      <div
        v-if="editorMode !== null"
        data-testid="feed-editor-form"
        class="shell-settings-subpanel shell-settings-subpanel-top"
      >
        <div class="mb-3 flex items-center justify-between gap-2">
          <div class="text-xs font-semibold text-text-primary">
            {{
              editorMode === 'create'
                ? '添加私有源'
                : editingBuiltin
                  ? '编辑公开源'
                  : `编辑订阅源「${formName || editingFeedId}」`
            }}
          </div>
          <button type="button" class="shell-btn-ghost shell-btn-xs" @click="closeForm">收起</button>
        </div>

        <div class="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
          <div>
            <label class="shell-field-label" for="pkg-feed-name">名称</label>
            <input
              id="pkg-feed-name"
              v-model="formName"
              type="text"
              data-testid="feed-form-name"
              class="shell-field shell-field-sm"
              placeholder="如：团队私有源"
              :disabled="editingBuiltin"
            />
          </div>

          <div>
            <label class="shell-field-label" for="pkg-feed-url">订阅源地址</label>
            <input
              id="pkg-feed-url"
              v-model="formUrl"
              type="url"
              data-testid="feed-form-url"
              class="shell-field shell-field-sm font-mono"
              placeholder="https://example.com/store/private/v1"
            />
          </div>
        </div>

        <template v-if="!editingBuiltin">
          <div class="mt-3">
            <div class="flex items-center justify-between gap-2">
              <label class="shell-field-label mb-0" for="pkg-feed-token">访问令牌（可选）</label>
              <span
                v-if="editorMode === 'edit' && editingHasAuthToken"
                data-testid="feed-form-token-configured"
                class="shell-badge shell-badge-accent"
              >
                已配置令牌
              </span>
            </div>
            <input
              id="pkg-feed-token"
              v-model="formAuthToken"
              type="password"
              autocomplete="off"
              data-testid="feed-form-token"
              class="shell-field shell-field-sm mt-1 font-mono"
              :disabled="formClearToken"
              :placeholder="
                editorMode === 'edit' && editingHasAuthToken
                  ? '留空保持不变，输入新令牌将覆盖'
                  : '选填，将加密存入系统钥匙串'
              "
            />
            <label
              v-if="editorMode === 'edit' && editingHasAuthToken"
              class="mt-1.5 inline-flex items-center gap-1.5 text-2xs text-text-secondary"
            >
              <input
                v-model="formClearToken"
                type="checkbox"
                data-testid="feed-form-clear-token"
                @change="onClearTokenToggle"
              />
              <span>清除已保存令牌</span>
            </label>
          </div>
        </template>

        <p
          v-if="formValidationError"
          data-testid="feed-form-validation-error"
          class="mt-2.5 text-2xs font-medium text-danger"
        >
          {{ formValidationError }}
        </p>

        <div class="mt-3 flex items-center justify-end gap-2">
          <button
            type="button"
            data-testid="feed-form-cancel"
            class="shell-btn shell-btn-sm"
            :disabled="feedPending"
            @click="closeForm"
          >
            取消
          </button>
          <button
            type="button"
            data-testid="feed-form-submit"
            class="shell-btn-primary shell-btn-sm"
            :disabled="feedPending"
            @click="submitForm"
          >
            {{ feedPending ? '保存中…' : editorMode === 'create' ? '确认添加' : '保存修改' }}
          </button>
        </div>
      </div>

      <!-- 订阅源列表 -->
      <div v-if="feeds.length === 0" class="shell-settings-empty-compact text-xs text-text-muted">
        {{ feedsLoading ? '加载中…' : '暂无订阅源' }}
      </div>

      <div v-else>
        <div
          v-for="feed in feeds"
          :key="feed.id"
          data-testid="feed-row"
          :data-feed-id="feed.id"
          class="shell-settings-row flex-wrap gap-3"
        >
          <div class="min-w-0 flex-1">
            <div class="flex flex-wrap items-center gap-2">
              <span class="shell-settings-label">{{ feed.name }}</span>
              <span
                v-if="isBuiltinOfficialFeed(feed)"
                data-testid="feed-builtin-badge"
                class="shell-badge shell-badge-neutral"
              >
                内置
              </span>
              <span data-testid="feed-trust-official" class="shell-badge shell-badge-success">官方验签</span>
              <span v-if="feed.hasAuthToken" data-testid="feed-has-token" class="shell-badge shell-badge-accent">
                已配置令牌
              </span>
              <span v-if="!feed.enabled" class="shell-badge shell-badge-muted">已停用</span>
            </div>

            <p class="shell-settings-mono mt-0.5 break-all">{{ feed.url }}</p>

            <div v-if="findFeedStatus(feed.id)" class="mt-1 flex flex-wrap items-center gap-2 text-2xs text-text-muted">
              <span v-if="findFeedStatus(feed.id)?.status === 'ready'" class="text-success">
                已同步<template v-if="findFeedStatus(feed.id)?.catalogSeq !== undefined">
                  · seq #{{ findFeedStatus(feed.id)?.catalogSeq }}
                </template>
              </span>
              <span v-else-if="findFeedStatus(feed.id)?.status === 'loading'">同步中…</span>
              <span v-else-if="findFeedStatus(feed.id)?.status === 'error'" class="text-danger">
                {{ findFeedStatus(feed.id)?.errorMessage || '拉取失败' }}
              </span>
            </div>
          </div>

          <div class="flex shrink-0 flex-wrap items-center gap-1.5">
            <button
              type="button"
              :data-testid="`feed-refresh-${feed.id}`"
              class="shell-btn shell-btn-sm"
              :disabled="!feed.enabled || storeRefreshing || feedPending"
              @click="refreshStore(true, feed.id)"
            >
              {{ storeRefreshing && refreshingFeedId === feed.id ? '同步中…' : '刷新' }}
            </button>
            <button
              type="button"
              :data-testid="`feed-edit-${feed.id}`"
              class="shell-btn shell-btn-sm"
              :disabled="feedPending"
              @click="openEditForm(feed)"
            >
              编辑
            </button>
            <button
              v-if="isBuiltinOfficialFeed(feed)"
              type="button"
              data-testid="feed-reset-official"
              class="shell-btn shell-btn-sm"
              :disabled="feedPending"
              @click="resetOfficialFeed"
            >
              重置默认
            </button>
            <template v-else>
              <button
                type="button"
                :data-testid="`feed-toggle-${feed.id}`"
                class="shell-btn shell-btn-sm"
                :disabled="feedPending"
                @click="toggleFeed(feed)"
              >
                {{ feed.enabled ? '停用' : '启用' }}
              </button>
              <button
                type="button"
                :data-testid="`feed-remove-${feed.id}`"
                class="shell-btn-danger shell-btn-sm"
                :disabled="feedPending"
                @click="removeFeed(feed.id)"
              >
                移除
              </button>
            </template>
          </div>
        </div>
      </div>
    </section>
  </div>
</template>

<script setup lang="ts">
import { onBeforeUnmount, ref } from 'vue'
import type { PackageFeedConfig } from '@ginko/desktop-contracts'
import { isBuiltinOfficialFeed } from '../../../composables/packageDisplay'
import { usePackages } from '../../../composables/usePackages'

const {
  feeds,
  feedsLoading,
  feedPending,
  feedError,
  storeRefreshing,
  refreshingFeedId,
  findFeedStatus,
  addFeed,
  updateFeed,
  removeFeed,
  resetOfficialFeed,
  refreshStore,
} = usePackages()

const editorMode = ref<'create' | 'edit' | null>(null)
const editingFeedId = ref<string | null>(null)
const editingBuiltin = ref(false)
const editingHasAuthToken = ref(false)

const formName = ref('')
const formUrl = ref('')
const formAuthToken = ref('')
const formClearToken = ref(false)
const formValidationError = ref('')

function clearSensitiveInputs(): void {
  formAuthToken.value = ''
  formClearToken.value = false
}

function openCreateForm(): void {
  clearSensitiveInputs()
  editorMode.value = 'create'
  editingFeedId.value = null
  editingBuiltin.value = false
  editingHasAuthToken.value = false
  formName.value = ''
  formUrl.value = ''
  formValidationError.value = ''
}

function openEditForm(feed: PackageFeedConfig): void {
  clearSensitiveInputs()
  editorMode.value = 'edit'
  editingFeedId.value = feed.id
  editingBuiltin.value = isBuiltinOfficialFeed(feed)
  editingHasAuthToken.value = feed.hasAuthToken === true
  formName.value = feed.name
  formUrl.value = feed.url
  formValidationError.value = ''
}

function closeForm(): void {
  clearSensitiveInputs()
  editorMode.value = null
  editingFeedId.value = null
  editingBuiltin.value = false
  editingHasAuthToken.value = false
  formValidationError.value = ''
}

function onClearTokenToggle(): void {
  if (formClearToken.value) {
    formAuthToken.value = ''
  }
}

async function toggleFeed(feed: PackageFeedConfig): Promise<void> {
  await updateFeed(feed.id, { enabled: !feed.enabled })
}

async function submitForm(): Promise<void> {
  formValidationError.value = ''
  const name = formName.value.trim()
  const url = formUrl.value.trim()
  if (!editingBuiltin.value && name === '') {
    formValidationError.value = '请填写名称'
    return
  }
  if (url === '') {
    formValidationError.value = '请填写订阅源地址'
    return
  }

  const submittedToken = formAuthToken.value.trim()

  if (editorMode.value === 'create') {
    const created = await addFeed({
      name,
      url,
      trustMode: 'official',
      ...(submittedToken !== '' ? { authToken: submittedToken } : {}),
    })
    clearSensitiveInputs()
    if (created !== null) {
      closeForm()
    }
    return
  }

  if (editorMode.value === 'edit' && editingFeedId.value !== null) {
    const patch = editingBuiltin.value
      ? { url }
      : {
          name,
          url,
          trustMode: 'official' as const,
          ...(formClearToken.value ? { authToken: null } : submittedToken !== '' ? { authToken: submittedToken } : {}),
        }
    const updated = await updateFeed(editingFeedId.value, patch)
    clearSensitiveInputs()
    if (updated !== null) {
      closeForm()
    }
  }
}

onBeforeUnmount(() => {
  clearSensitiveInputs()
})

defineExpose({ openCreateForm })
</script>

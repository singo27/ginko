<!-- 分栏：从 Chrome 迁移书签、历史与密码。 -->
<template>
  <section class="shell-settings-card">
    <div class="shell-settings-row flex-wrap">
      <div class="min-w-[160px] flex-1">
        <div class="shell-settings-label">书签</div>
        <div class="mt-2">
          <div class="shell-segmented" role="radiogroup" aria-label="书签导入范围">
            <button
              type="button"
              role="radio"
              :aria-checked="bookmarkScope === 'global'"
              :class="cn('shell-segmented-item', bookmarkScope === 'global' && 'active')"
              @click="bookmarkScope = 'global'"
            >
              全局
            </button>
            <button
              type="button"
              role="radio"
              :aria-checked="bookmarkScope === 'session'"
              :class="cn('shell-segmented-item', bookmarkScope === 'session' && 'active')"
              @click="bookmarkScope = 'session'"
            >
              仅当前身份
            </button>
          </div>
        </div>
      </div>
      <div class="flex flex-wrap items-center gap-2">
        <button
          type="button"
          class="shell-btn shell-btn-sm"
          :disabled="migrating"
          @click="runMigration('chrome-bookmarks-html', bookmarkScope)"
        >
          HTML 文件
        </button>
        <button
          type="button"
          class="shell-btn shell-btn-sm"
          :disabled="migrating"
          @click="runMigration('chrome-bookmarks-json', bookmarkScope)"
        >
          Bookmarks JSON
        </button>
      </div>
    </div>

    <div class="shell-settings-row flex-wrap">
      <div class="min-w-[160px] flex-1">
        <div class="shell-settings-label">浏览历史</div>
        <p class="shell-settings-hint">导入前请先退出 Chrome</p>
      </div>
      <button
        type="button"
        class="shell-btn shell-btn-sm shrink-0"
        :disabled="migrating"
        @click="runMigration('chrome-history')"
      >
        导入历史
      </button>
    </div>

    <div class="shell-settings-row flex-wrap">
      <div class="min-w-[160px] flex-1">
        <div class="shell-settings-label">已保存密码</div>
        <p class="shell-settings-hint">导入为全局密码，存入系统钥匙串</p>
      </div>
      <div class="flex flex-wrap items-center gap-2">
        <button
          type="button"
          data-testid="migration-chrome-passwords-direct"
          class="shell-btn shell-btn-sm"
          :disabled="migrating"
          @click="runMigration('chrome-passwords-direct', 'global')"
        >
          直接导入
        </button>
        <button
          type="button"
          data-testid="migration-chrome-passwords-csv"
          class="shell-btn shell-btn-sm"
          :disabled="migrating"
          @click="runMigration('chrome-passwords-csv', 'global')"
        >
          CSV 文件
        </button>
      </div>
    </div>

    <div v-if="migrationMessages.length > 0" class="shell-settings-subpanel">
      <div class="shell-settings-mono space-y-1 leading-5">
        <div v-for="(message, index) in migrationMessages" :key="index">{{ message }}</div>
      </div>
    </div>
  </section>
</template>

<script setup lang="ts">
import { ref } from 'vue'
import { cn } from '../../../cn'
import { useMigration } from '../../../composables/useMigration'

const { migrationMessages, migrating, runMigration } = useMigration()
const bookmarkScope = ref<'global' | 'session'>('global')
</script>

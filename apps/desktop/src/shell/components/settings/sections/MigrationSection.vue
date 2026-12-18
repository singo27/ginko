<!-- 分栏：从 Chrome 迁移书签与历史。 -->
<template>
  <section class="shell-settings-card">
    <div class="shell-settings-card-header">
      <h2 class="text-sm font-semibold text-text-primary">从 Chrome 导入</h2>
      <span
        v-if="activeSession !== null"
        :class="cn('shell-scope-badge shell-scope-badge-identity', identityClass(activeSession.color))"
      >
        <span :class="cn('shell-identity-dot h-2 w-2 rounded-full', identityClass(activeSession.color))" />
        <span>{{ activeSession.name }}</span>
      </span>
    </div>

    <div class="shell-settings-row flex-wrap">
      <div class="min-w-[160px] flex-1">
        <div class="text-sm font-medium text-text-primary">书签</div>
        <div class="mt-1 flex items-center gap-2 text-2xs text-text-muted">
          <label class="inline-flex cursor-pointer items-center gap-1">
            <input v-model="bookmarkScope" type="radio" value="global" />
            <span>导入到全局（默认）</span>
          </label>
          <label class="inline-flex cursor-pointer items-center gap-1">
            <input v-model="bookmarkScope" type="radio" value="session" />
            <span>仅导入到当前身份</span>
          </label>
        </div>
      </div>
      <div class="flex flex-wrap items-center gap-2">
        <button
          type="button"
          class="shell-btn !h-[30px]"
          :disabled="migrating"
          @click="runMigration('chrome-bookmarks-html', bookmarkScope)"
        >
          HTML 文件
        </button>
        <button
          type="button"
          class="shell-btn !h-[30px]"
          :disabled="migrating"
          @click="runMigration('chrome-bookmarks-json', bookmarkScope)"
        >
          Bookmarks JSON
        </button>
      </div>
    </div>

    <div class="shell-settings-row flex-wrap">
      <div class="min-w-[160px] flex-1">
        <div class="text-sm font-medium text-text-primary">浏览历史</div>
        <p class="mt-0.5 text-2xs text-text-muted">导入前请先退出 Chrome</p>
      </div>
      <button
        type="button"
        class="shell-btn !h-[30px] shrink-0"
        :disabled="migrating"
        @click="runMigration('chrome-history')"
      >
        导入历史
      </button>
    </div>

    <div class="shell-settings-row flex-wrap">
      <div class="min-w-[160px] flex-1">
        <div class="text-sm font-medium text-text-primary">已保存密码</div>
        <p class="mt-0.5 text-2xs text-text-muted">默认导入为全局（全身份可用），密文存入系统钥匙串</p>
      </div>
      <div class="flex flex-wrap items-center gap-2">
        <button
          type="button"
          data-testid="migration-chrome-passwords-direct"
          class="shell-btn !h-[30px]"
          :disabled="migrating"
          @click="runMigration('chrome-passwords-direct', 'global')"
        >
          直接导入
        </button>
        <button
          type="button"
          data-testid="migration-chrome-passwords-csv"
          class="shell-btn !h-[30px]"
          :disabled="migrating"
          @click="runMigration('chrome-passwords-csv', 'global')"
        >
          CSV 文件
        </button>
      </div>
    </div>

    <div v-if="migrationMessages.length > 0" class="border-t border-border-subtle bg-well px-4.5 py-3.5">
      <div class="space-y-1 font-mono text-2xs leading-5 text-text-secondary">
        <div v-for="(message, index) in migrationMessages" :key="index">{{ message }}</div>
      </div>
    </div>
  </section>
</template>

<script setup lang="ts">
import { ref } from 'vue'
import { cn } from '../../../cn'
import { identityClass } from '../../../identity'
import { useIdentities } from '../../../composables/useIdentities'
import { useMigration } from '../../../composables/useMigration'

const { activeSession } = useIdentities()
const { migrationMessages, migrating, runMigration } = useMigration()
const bookmarkScope = ref<'global' | 'session'>('global')
</script>

import vue from '@vitejs/plugin-vue'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  plugins: [vue()],
  test: {
    include: ['tests/**/*.test.ts'],
    environment: 'node',
    // 阻断 electron@45 在未下载二进制的全新 CI Runner 上首次 require('electron') 时触发并发自动下载竞态
    env: {
      ELECTRON_OVERRIDE_DIST_PATH: '/tmp/ginko-electron-vitest-stub',
    },
    // node:sqlite / 文件系统 / 子进程用例在独立进程里跑，避免共享模块状态互相污染
    pool: 'forks',
    testTimeout: 15_000,
  },
})

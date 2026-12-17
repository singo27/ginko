import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    environment: 'node',
    // node:sqlite 文件系统用例在独立进程里跑，避免共享模块状态互相污染
    pool: 'forks',
    testTimeout: 15_000,
  },
})

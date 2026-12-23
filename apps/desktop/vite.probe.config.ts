/**
 * 页面探针构建配置（独立单文件 CJS）。
 *
 * 关键：探针作为**沙箱化 preload**（`sandbox: true`）加载，Electron 在沙箱 preload 中
 * 不提供 Node 模块系统，也不支持 require 相对路径的共享 chunk ——
 * 因此探针必须构建成**自包含单文件** `dist/electron/probe.cjs`，不能与 main/preload 共用 chunk。
 */
import { builtinModules } from 'node:module'
import { defineConfig } from 'vite'

const external = ['electron', ...builtinModules, ...builtinModules.map((m) => `node:${m}`)]

export default defineConfig({
  build: {
    outDir: 'dist/electron',
    emptyOutDir: false,
    target: 'node24',
    minify: false,
    sourcemap: process.env.GINKO_SOURCEMAP === '1',
    reportCompressedSize: false,
    ssr: true,
    lib: {
      entry: { probe: 'src/probe/page-probe.ts' },
      formats: ['cjs'],
      fileName: () => 'probe.cjs',
    },
    rollupOptions: {
      external,
      output: { exports: 'named', inlineDynamicImports: true },
    },
  },
  // 顶层 ssr：确保 workspace 包被内联进产物（lib/SSR 默认把依赖 externalize）。
  ssr: { noExternal: [/^@ginko\//] },
})

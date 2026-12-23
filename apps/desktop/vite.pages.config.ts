/**
 * 浏览器内置页面多入口构建配置（零框架运行时，原生 HTML + CSS + TS）。
 *
 * 产物：dist/pages/**（由本机 127.0.0.1 HTTP 服务按无特权普通网页托管，遵守 I11 与严格 CSP）
 * 开发期可跑 `pnpm --filter @ginko/desktop dev:pages` 在 http://127.0.0.1:5174 独立预览调试。
 */
import { fileURLToPath, URL } from 'node:url'
import { defineConfig } from 'vite'

export default defineConfig({
  root: fileURLToPath(new URL('./src/pages', import.meta.url)),
  base: '/',
  build: {
    outDir: fileURLToPath(new URL('./dist/pages', import.meta.url)),
    emptyOutDir: true,
    target: 'chrome130',
    sourcemap: process.env.GINKO_SOURCEMAP === '1',
    reportCompressedSize: false,
    assetsInlineLimit: 0,
    modulePreload: { polyfill: false },
    rollupOptions: {
      input: {
        start: fileURLToPath(new URL('./src/pages/start/index.html', import.meta.url)),
        error: fileURLToPath(new URL('./src/pages/error/index.html', import.meta.url)),
        'proxy-blocked': fileURLToPath(new URL('./src/pages/proxy-blocked/index.html', import.meta.url)),
        crash: fileURLToPath(new URL('./src/pages/crash/index.html', import.meta.url)),
      },
      output: {
        entryFileNames: 'assets/[name].js',
        chunkFileNames: 'assets/[name].js',
        assetFileNames: 'assets/[name][extname]',
      },
    },
  },
  server: { port: 5174, strictPort: true },
})

/**
 * 壳层 renderer 构建配置（Vue 3 + Pinia + Tailwind CSS v4）。
 *
 * 产物：dist/shell/**（壳层以 file:// 加载，base 用相对路径）
 * 开发期可用 `GINKO_SHELL_URL=http://127.0.0.1:5173` 指向 Vite dev server。
 */
import { fileURLToPath, URL } from 'node:url'
import tailwindcss from '@tailwindcss/vite'
import vue from '@vitejs/plugin-vue'
import { defineConfig } from 'vite'

export default defineConfig({
  root: fileURLToPath(new URL('./src/shell', import.meta.url)),
  base: './',
  plugins: [vue(), tailwindcss()],
  build: {
    outDir: fileURLToPath(new URL('./dist/shell', import.meta.url)),
    emptyOutDir: true,
    target: 'chrome130',
    sourcemap: process.env.GINKO_SOURCEMAP === '1',
    reportCompressedSize: false,
  },
  server: { port: 5173, strictPort: true },
})

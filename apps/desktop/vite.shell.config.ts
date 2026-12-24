/**
 * 壳层 renderer 构建配置（Vue 3 + Pinia + Tailwind CSS v4）。
 *
 * 产物：dist/shell/**（壳层以 file:// 加载，base 用相对路径）
 * 开发期可用 `GINKO_SHELL_URL=http://127.0.0.1:5173` 指向 Vite dev server；
 * 生产产物 CSP 严格收紧为 `connect-src 'self'`，仅 `vite serve` 注入本地 HMR 通道。
 */
import { fileURLToPath, URL } from 'node:url'
import tailwindcss from '@tailwindcss/vite'
import vue from '@vitejs/plugin-vue'
import { defineConfig, type Plugin } from 'vite'

const DEV_SERVER_PORT = 5173
const DEV_CONNECT_ALLOW = `ws: http://127.0.0.1:${DEV_SERVER_PORT}`

/** 生产构建剥离开发期 HMR connect-src；开发期按需为 `connect-src 'self'` 补齐本地 HMR。 */
export function transformShellCsp(html: string, mode: 'serve' | 'build'): string {
  if (mode === 'serve') {
    return html.replace(/connect-src 'self'(?!\s+ws:)/, `connect-src 'self' ${DEV_CONNECT_ALLOW}`)
  }
  return html.replace(/connect-src 'self'\s+ws:\s+http:\/\/127\.0\.0\.1:\d+/, "connect-src 'self'")
}

function shellCspPlugin(): Plugin {
  return {
    name: 'ginko-shell-csp',
    transformIndexHtml(html, ctx) {
      return transformShellCsp(html, ctx.server !== undefined ? 'serve' : 'build')
    },
  }
}

export default defineConfig({
  root: fileURLToPath(new URL('./src/shell', import.meta.url)),
  base: './',
  plugins: [vue(), tailwindcss(), shellCspPlugin()],
  build: {
    outDir: fileURLToPath(new URL('./dist/shell', import.meta.url)),
    emptyOutDir: true,
    target: 'chrome130',
    sourcemap: process.env.GINKO_SOURCEMAP === '1',
    reportCompressedSize: false,
  },
  server: { port: DEV_SERVER_PORT, strictPort: true },
})

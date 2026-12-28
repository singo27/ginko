/**
 * main / 壳层 preload / 拦截层 preload 构建配置（CJS 产物，Electron 加载最稳）。
 *
 * 产物：dist/electron/{main,preload,shield}.cjs
 * 加载：package.json 的 "main" 指向 main.cjs；壳层窗口 preload 指向 preload.cjs；
 * 页面拦截层 preload 指向 shield.cjs。
 *
 * **为什么一次只打一个入口**（`GINKO_MAIN_ENTRY`）：Electron 沙箱 preload（`sandbox: true`）
 * 不提供 Node 模块系统，`require('./chunk.cjs')` 会静默失败。多入口共用一份代码时 Rollup 必然
 * 抽出共享 chunk，preload 就会在启动时炸掉。因此每个入口单独构建并开 `inlineDynamicImports`，
 * 产出自包含单文件；workspace 包（`@ginko/*`）由顶层 `ssr.noExternal` 强制内联。
 */
import { builtinModules } from 'node:module'
import { fileURLToPath } from 'node:url'
import { dirname } from 'node:path'
import { defineConfig, type UserConfig } from 'vite'
import { APP_VERSION_FALLBACK, readGitRefsStamp, resolveAppVersion } from './scripts/resolve-app-version.mjs'

const external = ['electron', ...builtinModules, ...builtinModules.map((m) => `node:${m}`)]
const desktopRoot = dirname(fileURLToPath(import.meta.url))

/** 入口名 → 源码路径（构建脚本按 `GINKO_MAIN_ENTRY` 逐个触发）。 */
const ENTRIES: Record<string, string> = {
  main: 'src/main/index.ts',
  preload: 'src/preload/shell.ts',
  // 透明拦截层 preload：人的物理输入 -> 收回控制权信号（tab-model §3.2）
  shield: 'src/preload/shield.ts',
  // `ginko-pkg://` 插件视图沙箱窄桥 preload
  'plugin-preload': 'src/preload/plugin.ts',
  // 编译期 `worker_threads` 独立工作线程入口（零内联 JS 字符串）
  'socks5-loopback-worker': 'src/adapters/workers/socks5-loopback.worker.ts',
  'chrome-passwords-worker': 'src/adapters/workers/chrome-passwords.worker.ts',
  'chrome-history-worker': 'src/adapters/workers/chrome-history.worker.ts',
  'image-codec-worker': 'src/adapters/workers/image-codec.worker.ts',
}

export default defineConfig((): UserConfig => {
  const entryName = process.env.GINKO_MAIN_ENTRY ?? 'main'
  const entryPath = ENTRIES[entryName]
  if (entryPath === undefined) {
    throw new Error(`未知的 GINKO_MAIN_ENTRY：${entryName}（可选：${Object.keys(ENTRIES).join(' / ')}）`)
  }
  const stripSelfTest = process.env.GINKO_PACKAGED_BUILD === '1' || process.env.GINKO_STRIP_SELF_TEST === '1'
  const define =
    entryName === 'main'
      ? {
          __GINKO_SELF_TEST_BUILD__: JSON.stringify(!stripSelfTest),
          'process.env.GINKO_BUNDLED_APP_VERSION': JSON.stringify(
            resolveAppVersion({ cwd: desktopRoot, fallback: APP_VERSION_FALLBACK }),
          ),
          'process.env.GINKO_BUNDLED_GIT_STAMP': JSON.stringify(readGitRefsStamp(desktopRoot) ?? ''),
        }
      : undefined
  return {
    ...(define !== undefined ? { define } : {}),
    build: {
      outDir: 'dist/electron',
      // 多个入口逐个构建到同一目录，清理交给构建脚本统一做
      emptyOutDir: false,
      target: 'node24',
      minify: false,
      sourcemap: process.env.GINKO_SOURCEMAP === '1',
      reportCompressedSize: false,
      ssr: true,
      lib: {
        entry: { [entryName]: entryPath },
        formats: ['cjs'],
        fileName: () => `${entryName}.cjs`,
      },
      rollupOptions: {
        external,
        output: { exports: 'named', inlineDynamicImports: true },
      },
    },
    // 顶层 ssr：确保 workspace 包被内联进产物（lib/SSR 默认把依赖 externalize）。
    // js-yaml 与 jpeg-js 也必须内联：打包 staging 不带 node_modules，留在外部会在发布版启动时 MODULE_NOT_FOUND。
    ssr: { noExternal: [/^@ginko\//, 'js-yaml', 'jpeg-js'] },
  }
})

/**
 * `ginko-mcp` 薄桥与 `ginko-cli` 轻量 CLI 构建配置（独立 Node CJS 单文件，零 Electron 依赖）。
 * 产物：
 * - `GINKO_MCP_ENTRY=mcp`（默认）：`dist/mcp/ginko-mcp.cjs`
 * - `GINKO_MCP_ENTRY=cli`：`dist/mcp/ginko-cli.cjs`
 */
import { builtinModules } from 'node:module'
import { defineConfig } from 'vite'

const external = [...builtinModules, ...builtinModules.map((m) => `node:${m}`)]

const ENTRIES = {
  mcp: { name: 'ginko-mcp', src: 'src/mcp/ginko-mcp.ts', out: 'ginko-mcp.cjs' },
  cli: { name: 'ginko-cli', src: 'src/mcp/ginko-cli.ts', out: 'ginko-cli.cjs' },
} as const

// 延迟读取 GINKO_MCP_ENTRY：build.mjs 复用子进程加载同一配置文件时必须按次求值。
export default defineConfig(() => {
  const rawEntry = process.env.GINKO_MCP_ENTRY
  const entryKey: keyof typeof ENTRIES = rawEntry === 'cli' ? 'cli' : 'mcp'
  const target = ENTRIES[entryKey]
  return {
    build: {
      outDir: 'dist/mcp',
      emptyOutDir: false,
      target: 'node24',
      minify: false,
      sourcemap: process.env.GINKO_SOURCEMAP === '1',
      reportCompressedSize: false,
      ssr: true,
      lib: {
        entry: { [target.name]: target.src },
        formats: ['cjs' as const],
        fileName: () => target.out,
      },
      rollupOptions: {
        external,
        output: { exports: 'named' as const, inlineDynamicImports: true },
      },
    },
    // 顶层 ssr：确保 workspace 包被内联进产物（lib/SSR 默认把依赖 externalize）。
    ssr: { noExternal: [/^@ginko\//] },
  }
})

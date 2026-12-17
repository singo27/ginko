#!/usr/bin/env node
// 构建 `@ginko/contracts` 标准 ESM + `.d.ts` 产物（供 `pnpm pack` / 外部仓库直接消费）：
// 1. 先输出到独立临时目录 `.dist-tmp-<pid>-<rand>`，避免多进程并发触发 `pkg-tool.mjs` 时读到未补 `.js` 的半成品；
// 2. 为无后缀相对导入（含 `.d.ts` 内联 `import('./foo').Bar`）自动补齐 `.js` 扩展名；
// 3. 原子切换至 `dist/`（若并发兄弟进程已率先落盘则安全复用并清理临时目录）。
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'packages', 'contracts')
const distDir = join(pkgRoot, 'dist')
const tscBin = existsSync(join(pkgRoot, 'node_modules', '.bin', 'tsc'))
  ? join(pkgRoot, 'node_modules', '.bin', 'tsc')
  : join(pkgRoot, '..', '..', 'node_modules', '.bin', 'tsc')

const stageDir = mkdtempSync(join(pkgRoot, `.dist-tmp-${String(process.pid)}-`))
const trashDir = join(pkgRoot, `.dist-old-${String(process.pid)}-${String(Date.now())}`)

const RELATIVE_SPEC_RE = /((?:from|import)\s+['"]|import\(\s*['"])(\.\.?\/[^'"]+)(['"])/g

function rewriteDir(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      rewriteDir(full)
      continue
    }
    if (!entry.name.endsWith('.js') && !entry.name.endsWith('.d.ts')) continue
    const raw = readFileSync(full, 'utf8')
    const next = raw.replace(RELATIVE_SPEC_RE, (whole, pre, spec, post) => {
      if (/\.(?:js|mjs|cjs|json)$/.test(spec)) return whole
      if (existsSync(join(dirname(full), `${spec}.js`))) return `${pre}${spec}.js${post}`
      if (existsSync(join(dirname(full), spec, 'index.js'))) return `${pre}${spec}/index.js${post}`
      return whole
    })
    if (next !== raw) writeFileSync(full, next, 'utf8')
  }
}

try {
  execFileSync(tscBin, ['-p', 'tsconfig.build.json', '--outDir', stageDir], { cwd: pkgRoot, stdio: 'inherit' })
  rewriteDir(stageDir)

  if (existsSync(distDir)) {
    try {
      renameSync(distDir, trashDir)
    } catch {
      // 并发进程正在切换，忽略并尝试落盘或复用已落盘产物
    }
  }
  try {
    renameSync(stageDir, distDir)
  } catch (error) {
    if (!existsSync(join(distDir, 'index.js'))) throw error
  }
} finally {
  rmSync(stageDir, { recursive: true, force: true })
  rmSync(trashDir, { recursive: true, force: true })
}

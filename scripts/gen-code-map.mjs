#!/usr/bin/env node
/**
 * 自动生成并校验全仓代码地图 `docs/code-map.md`（零依赖 ESM）。
 *
 * 定位：把高变化率的代码位置映射（包拓扑、16+1 宿主插件、静态 MCP 工具、
 * `ginko:*` 事件收发矩阵、壳层/适配层入口与公共包文件摘要）直接从源码真源派生，
 * 避免人工手抄漂移。
 *
 * 用法：
 *   node scripts/gen-code-map.mjs          # 生成/刷新 docs/code-map.md
 *   node scripts/gen-code-map.mjs --check  # 门禁校验：若与源码派生结果不一致则退出 1
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const OUTPUT_REL = 'docs/code-map.md'
const OUTPUT_ABS = join(ROOT, OUTPUT_REL)
const IS_CHECK = process.argv.includes('--check')

const CAPABILITIES_FILE = 'packages/control-plane/src/capability-catalog.ts'
const SCHEMAS_FILE = 'packages/control-plane/src/tool-schemas.ts'
const MOUNT_FILE = 'apps/desktop/src/main/plugins/mount.ts'
const EVENTS_FILE = 'apps/desktop/src/main/bedrock/types.ts'
const PLUGINS_DIR = 'apps/desktop/src/main/plugins'
const MAIN_SRC_DIR = 'apps/desktop/src/main'

function readUtf8(relPath) {
  return readFileSync(join(ROOT, relPath), 'utf8')
}

function walkFiles(relDir, filterFn, out = []) {
  const absDir = join(ROOT, relDir)
  if (!existsSync(absDir)) return out
  const entries = readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
  for (const entry of entries) {
    if (
      entry.name === 'node_modules' ||
      entry.name === 'dist' ||
      entry.name === 'out' ||
      entry.name === 'test-results'
    ) {
      continue
    }
    const childRel = `${relDir}/${entry.name}`
    if (entry.isDirectory()) {
      walkFiles(childRel, filterFn, out)
    } else if (entry.isFile() && filterFn(childRel)) {
      out.push(childRel)
    }
  }
  return out
}

function isSourceFile(relPath) {
  return /\.(ts|tsx|vue|mjs|js|css|html)$/.test(relPath)
}

function isTsOrVue(relPath) {
  return /\.(ts|tsx|vue)$/.test(relPath)
}

function skipQuoted(source, start) {
  const quote = source[start]
  for (let index = start + 1; index < source.length; index += 1) {
    const char = source[index]
    if (char === '\\') index += 1
    else if (char === quote) return index
  }
  return source.length - 1
}

function extractDelimitedBody(source, anchorRe, openChar, closeChar) {
  const declaration = anchorRe.exec(source)
  if (declaration === null) return null
  const start = source.indexOf(openChar, declaration.index + declaration[0].length - 1)
  if (start === -1) return null
  let depth = 0
  for (let index = start; index < source.length; index += 1) {
    const char = source[index]
    if (char === "'" || char === '"' || char === '`') {
      index = skipQuoted(source, index)
      continue
    }
    if (char === '/' && source[index + 1] === '/') {
      const nl = source.indexOf('\n', index + 2)
      index = nl === -1 ? source.length : nl
      continue
    }
    if (char === '/' && source[index + 1] === '*') {
      const end = source.indexOf('*/', index + 2)
      index = end === -1 ? source.length : end + 1
      continue
    }
    if (char === openChar) depth += 1
    else if (char === closeChar) {
      depth -= 1
      if (depth === 0) return source.slice(start + 1, index)
    }
  }
  return null
}

function extractArrayBody(source, constName) {
  const decl = new RegExp(`export const ${constName}\\b`).exec(source)
  if (decl === null) return null
  const eq = source.indexOf('=', decl.index + decl[0].length)
  if (eq === -1) return null
  return extractDelimitedBody(source.slice(eq), /=/, '[', ']')
}

function extractObjectBody(source, constName) {
  const decl = new RegExp(`export const ${constName}\\b`).exec(source)
  if (decl === null) return null
  const eq = source.indexOf('=', decl.index + decl[0].length)
  if (eq === -1) return null
  return extractDelimitedBody(source.slice(eq), /=/, '{', '}')
}

/** 提取源码文件顶部块注释/行注释的首行语义摘要（清洗 Markdown 表格与文档引用敏感字符）。 */
function extractFileSummary(relPath) {
  const raw = readUtf8(relPath)
  const head = raw.slice(0, 1400)
  let summary = ''
  const blockMatch = /^\s*(?:#![^\n]*\n)?\s*\/\*\*?([\s\S]*?)\*\//.exec(head)
  if (blockMatch !== null) {
    const lines = blockMatch[1]
      .split('\n')
      .map((line) => line.replace(/^\s*\*+\s?/, '').trim())
      .filter((line) => line !== '' && !line.startsWith('@') && !line.startsWith('---'))
    if (lines.length > 0) summary = lines[0]
  } else {
    const lineMatch = /^\s*(?:#![^\n]*\n)?\s*\/\/\s*(.+)/.exec(head)
    if (lineMatch !== null) summary = lineMatch[1].trim()
  }
  if (summary === '') return '—'
  // 清洗摘要中的反引号与括号内旧引用片段，避免触发文档校验误报或破坏表格列
  const cleaned = summary
    .replace(/`/g, '')
    .replace(/\|/g, ' / ')
    .replace(/\s+/g, ' ')
    .replace(/（[^）]*docs\/[^）]*）/g, '')
    .replace(/\([^)]*docs\/[^)]*\)/g, '')
    .replace(/（[^）]*docs\/.*$/, '')
    .replace(/\([^)]*docs\/.*$/, '')
    .replace(/（[^）]*specs\/\d{4}[^）]*）/g, '')
    .replace(/（[^）]*decisions\/[^）]*）/g, '')
    .replace(/[：:；;，,。.]+$/, '')
    .trim()
  if (cleaned === '') return '—'
  return cleaned.length > 72 ? `${cleaned.slice(0, 71)}…` : cleaned
}

function escapeCell(text) {
  return String(text).replace(/\|/g, '\\|').replace(/\n/g, ' ').trim()
}

function parseCapabilities() {
  const source = readUtf8(CAPABILITIES_FILE)
  const body = extractArrayBody(source, 'M1_CAPABILITY_SPECS')
  if (body === null) throw new Error(`无法解析 ${CAPABILITIES_FILE} 中的 M1_CAPABILITY_SPECS`)
  const lines = body.split('\n')
  const items = []
  let current = null
  for (const line of lines) {
    if (/^ {2}\{\s*$/.test(line)) {
      current = []
      continue
    }
    if (current === null) continue
    current.push(line)
    if (/^ {2}\},\s*$/.test(line)) {
      const text = current.join('\n')
      const id = /^ {4}id: '([^']+)',\s*$/m.exec(text)?.[1] ?? null
      const tier = /^ {4}tier: '([^']+)',\s*$/m.exec(text)?.[1] ?? 'read'
      const desc = /^ {4}description:\s*'([^']+)'/m.exec(text)?.[1] ?? ''
      if (id !== null) {
        items.push({
          id,
          tier,
          humanOnly: /\bhumanOnly:\s*true\b/.test(text),
          viewAction: /\bviewAction:\s*true\b/.test(text),
          companionOnly: /\bcompanionOnly:\s*true\b/.test(text),
          mcpHidden: /\bmcpHidden:\s*true\b/.test(text),
          description: desc,
        })
      }
      current = null
    }
  }
  return items
}

function parseSchemaKeys() {
  const source = readUtf8(SCHEMAS_FILE)
  const body = extractObjectBody(source, 'TOOL_INPUT_SCHEMAS')
  if (body === null) throw new Error(`无法解析 ${SCHEMAS_FILE} 中的 TOOL_INPUT_SCHEMAS`)
  const keys = new Set()
  for (const match of body.matchAll(/^ {2}(?:'([^']+)'|"([^"]+)"|([A-Za-z0-9_]+)):/gm)) {
    keys.add(match[1] ?? match[2] ?? match[3])
  }
  return keys
}

function parseMountPlugins() {
  const source = readUtf8(MOUNT_FILE)
  const entries = []
  const re =
    /\{[^{}]*?id:\s*'([^']+)'[^{}]*?required:\s*(true|false)[^{}]*?ownedCapabilities:\s*([A-Za-z0-9_]+)[^{}]*?\}/g
  for (const match of source.matchAll(re)) {
    const id = match[1]
    const required = match[2] === 'true'
    const capabilitiesConst = match[3]
    const dirRel = `${PLUGINS_DIR}/${id}`
    const files = walkFiles(dirRel, (p) => p.endsWith('.ts'))
    const capabilities = []
    for (const fileRel of files) {
      const fileText = readUtf8(fileRel)
      if (!new RegExp(`export const ${capabilitiesConst}\\b`).test(fileText)) continue
      const body = extractArrayBody(fileText, capabilitiesConst)
      if (body === null) continue
      for (const capMatch of body.matchAll(/'([^']+)'/g)) capabilities.push(capMatch[1])
    }
    entries.push({
      id,
      tierLabel: id === 'self-test' ? 'self-test' : required ? 'required' : 'optional',
      dirRel,
      indexRel: `${dirRel}/index.ts`,
      files,
      capabilitiesConst,
      capabilities,
      summary: existsSync(join(ROOT, dirRel, 'index.ts')) ? extractFileSummary(`${dirRel}/index.ts`) : '—',
    })
  }
  return entries
}

function parseEventsMatrix() {
  const source = readUtf8(EVENTS_FILE)
  const body = extractDelimitedBody(source, /interface\s+HostEvents\s*\{/, '{', '}')
  if (body === null) throw new Error(`无法解析 ${EVENTS_FILE} 中的 interface HostEvents`)
  const declared = [...body.matchAll(/'(ginko:[^']+)'/g)].map((m) => m[1])
  const emitters = new Map(declared.map((ev) => [ev, new Set()]))
  const listeners = new Map(declared.map((ev) => [ev, new Set()]))
  const mainFiles = walkFiles(MAIN_SRC_DIR, (p) => p.endsWith('.ts'))
  for (const fileRel of mainFiles) {
    const text = readUtf8(fileRel)
    if (!text.includes("'ginko:")) continue
    for (const match of text.matchAll(/\b(emit|serial|parallel|bail|waterfall|on|once)\(\s*'(ginko:[^']+)'/g)) {
      const method = match[1]
      const ev = match[2]
      if (!emitters.has(ev)) continue
      if (method === 'on' || method === 'once') listeners.get(ev).add(fileRel)
      else emitters.get(ev).add(fileRel)
    }
  }
  return declared.map((event) => ({
    event,
    emitters: [...emitters.get(event)].sort(),
    listeners: [...listeners.get(event)].sort(),
  }))
}

function renderSubsystemOverview() {
  const modules = [
    {
      dir: 'packages/plugin-sdk',
      readme: 'packages/plugin-sdk/README.md',
      entry: 'packages/plugin-sdk/src/index.ts',
      role: '跨仓公共插件契约（独立 semver，零运行时依赖）',
    },
    {
      dir: 'packages/desktop-contracts',
      readme: 'packages/desktop-contracts/README.md',
      entry: 'packages/desktop-contracts/src/index.ts',
      role: '桌面端内部私有共享协议（壳层/探针/IPC，零运行时依赖）',
    },
    {
      dir: 'packages/browser-core',
      readme: 'packages/browser-core/README.md',
      entry: 'packages/browser-core/src/index.ts',
      role: '浏览器纯领域层（会话/标签/租约/双锁/Schema/迁移）',
    },
    {
      dir: 'packages/control-plane',
      readme: 'packages/control-plane/README.md',
      entry: 'packages/control-plane/src/index.ts',
      role: '控制面内核（ControlGate/目录/Grant/确认卡/审计/写闸）',
    },
    {
      dir: 'apps/desktop',
      readme: 'apps/desktop/README.md',
      entry: 'apps/desktop/src/main/index.ts',
      role: 'Electron 桌面宿主、壳层双渲染器、适配层、探针与 CLI',
    },
    {
      dir: 'apps/store-web',
      readme: 'apps/store-web/README.md',
      entry: 'apps/store-web/store.js',
      role: '网页版签名插件商店前端静态页',
    },
    {
      dir: 'examples/hello-plugin',
      readme: 'examples/README.md',
      entry: 'examples/hello-plugin/hello@1.0.0/package.yaml',
      role: '零依赖全栈参考插件样板',
    },
    {
      dir: 'scripts',
      readme: null,
      entry: 'scripts/check.mjs',
      role: '质量门禁编排、文档/能力/宿主/UI 静态校验与打包工具',
    },
  ]
  const lines = [
    '## 1. 工作区包与子系统总览',
    '',
    '| 模块目录 | 源码数 | 模块卡片 | 主入口 | 职责 |',
    '| --- | ---: | --- | --- | --- |',
  ]
  for (const mod of modules) {
    const count = walkFiles(mod.dir, isSourceFile).length
    const card = mod.readme !== null && existsSync(join(ROOT, mod.readme)) ? `[${mod.readme}](../${mod.readme})` : '—'
    lines.push(`| \`${mod.dir}/\` | ${count} | ${card} | \`${mod.entry}\` | ${mod.role} |`)
  }
  lines.push('')
  lines.push('### 1.1 `apps/desktop/src/` 七层子目录分布')
  lines.push('')
  lines.push('| 子目录 | 文件数 | 职责 |')
  lines.push('| --- | ---: | --- |')
  const desktopSubdirs = [
    ['apps/desktop/src/main', 'Electron 主进程：Bedrock 不可逆核、16+1 插件、会话/窗口运行态、事件与诊断'],
    ['apps/desktop/src/adapters', '基础设施适配：Electron 窗口/CDP/协议/自测、SQLite Store、MCP Server/HTTP/Tasks'],
    ['apps/desktop/src/shell', 'Vue 3 壳层双渲染器（chrome / overlay，独立入口），纯快照驱动，禁引 electron/node'],
    ['apps/desktop/src/mcp', '零外部依赖 `ginko` CLI 与 stdio→UDS/Pipe 薄桥、Router Skill 同步'],
    ['apps/desktop/src/probe', '页面隔离沙箱探针（DOM 快照、正文提取、元素 ref 分配、密码辅助）'],
    ['apps/desktop/src/preload', '沙箱 Preload 窄桥（shell / plugin / shield）'],
    ['apps/desktop/src/pages', '内置零特权网页（start / error / crash / proxy-blocked）'],
  ]
  for (const [sub, desc] of desktopSubdirs) {
    const count = walkFiles(sub, isSourceFile).length
    lines.push(`| \`${sub}/\` | ${count} | ${desc} |`)
  }
  return lines.join('\n')
}

function renderHostPlugins(plugins) {
  const reqCount = plugins.filter((p) => p.tierLabel === 'required').length
  const optCount = plugins.filter((p) => p.tierLabel === 'optional').length
  const totalCaps = plugins.reduce((sum, p) => sum + p.capabilities.length, 0)
  const lines = [
    `## 2. 宿主插件与能力归属（${reqCount} required + ${optCount} optional + 1 self-test，共 ${totalCaps} 能力）`,
    '',
    '真源：`apps/desktop/src/main/plugins/mount.ts` 与各插件目录 `index.ts`。',
    '',
    '| 插件 ID | 档位 | 入口目录 | 文件数 | 能力数 | 职责摘要 |',
    '| --- | --- | --- | ---: | ---: | --- |',
  ]
  for (const plugin of plugins) {
    lines.push(
      `| \`${plugin.id}\` | \`${plugin.tierLabel}\` | \`${plugin.dirRel}/\` | ${plugin.files.length} | ${plugin.capabilities.length} | ${escapeCell(plugin.summary)} |`,
    )
  }
  return lines.join('\n')
}

function renderMcpTools(capabilities, schemaKeys, plugins) {
  const capToPlugin = new Map()
  for (const plugin of plugins) {
    for (const capId of plugin.capabilities) capToPlugin.set(capId, plugin)
  }
  const exposed = capabilities.filter((c) => !c.humanOnly && !c.viewAction && schemaKeys.has(c.id))
  const externalVisibleCount = exposed.filter((c) => !c.companionOnly && !c.mcpHidden).length
  const hiddenCount = exposed.filter((c) => !c.companionOnly && c.mcpHidden).length
  const companionCount = exposed.filter((c) => c.companionOnly).length
  const lines = [
    `## 3. 静态 MCP 工具代码落点（外部可见 ${externalVisibleCount} + 伴生专用 ${companionCount}；兼容隐藏 ${hiddenCount}，合计 ${exposed.length} 项）`,
    '',
    '目录真源：`packages/control-plane/src/capability-catalog.ts`；输入 Schema：`packages/control-plane/src/tool-schemas.ts`；传输入口：`apps/desktop/src/adapters/mcp/mcp-server.ts`。',
    '',
    '| 工具名 | 档位 | 可见角色 | 归属插件入口 | 说明 |',
    '| --- | --- | --- | --- | --- |',
  ]
  for (const cap of exposed) {
    const owner = capToPlugin.get(cap.id)
    const ownerCell = owner === undefined ? '—' : `\`${owner.dirRel}/\``
    const role = cap.companionOnly ? '伴生专用' : cap.mcpHidden ? '兼容隐藏（mcpHidden）' : '外部可见'
    lines.push(`| \`${cap.id}\` | \`${cap.tier}\` | ${role} | ${ownerCell} | ${escapeCell(cap.description || '—')} |`)
  }
  return lines.join('\n')
}

function renderEventsMatrix(events) {
  const shorten = (rel) => (rel.startsWith('apps/desktop/src/main/') ? rel.slice('apps/desktop/src/main/'.length) : rel)
  const lines = [
    `## 4. 内部事件总线收发矩阵（共 ${events.length} 个 \`ginko:*\` 事件）`,
    '',
    '类型真源：`apps/desktop/src/main/bedrock/types.ts`（`interface HostEvents`）；下表路径相对 `apps/desktop/src/main/`。',
    '',
    '| 事件名 | 发布方（emit/serial） | 订阅方（on/once） |',
    '| --- | --- | --- |',
  ]
  for (const row of events) {
    const em = row.emitters.length > 0 ? row.emitters.map((f) => `\`${shorten(f)}\``).join('、') : '—'
    const li = row.listeners.length > 0 ? row.listeners.map((f) => `\`${shorten(f)}\``).join('、') : '—'
    lines.push(`| \`${row.event}\` | ${em} | ${li} |`)
  }
  return lines.join('\n')
}

function renderDesktopDetails() {
  const lines = ['## 5. 桌面端核心子域与测试目录索引', '']

  const groups = [
    {
      title: '### 5.1 主进程核与运行态（`apps/desktop/src/main/`）',
      dirs: [
        'apps/desktop/src/main/bedrock',
        'apps/desktop/src/main/session-runtime',
        'apps/desktop/src/main/window-runtime',
        'apps/desktop/src/main/event',
        'apps/desktop/src/main/diagnostics',
        'apps/desktop/src/main/system-integration',
      ],
    },
    {
      title: '### 5.2 基础设施适配层（`apps/desktop/src/adapters/`）',
      dirs: [
        'apps/desktop/src/adapters/electron',
        'apps/desktop/src/adapters/mcp',
        'apps/desktop/src/adapters/sqlite-store',
      ],
    },
    {
      title: '### 5.3 壳层组件与入口（`apps/desktop/src/shell/`）',
      dirs: ['apps/desktop/src/shell/components', 'apps/desktop/src/shell/composables'],
    },
  ]

  for (const group of groups) {
    lines.push(group.title)
    lines.push('')
    lines.push('| 目录 | 文件数 | 关键文件（非全量，按字典序） |')
    lines.push('| --- | ---: | --- |')
    for (const dir of group.dirs) {
      if (dir === 'apps/desktop/src/shell/components') {
        const subdirs = readdirSync(join(ROOT, dir), { withFileTypes: true })
          .filter((e) => e.isDirectory())
          .map((e) => e.name)
          .sort()
        for (const sub of subdirs) {
          const subRel = `${dir}/${sub}`
          const files = walkFiles(subRel, isTsOrVue)
          const names = files.map((f) => f.slice(subRel.length + 1)).join(', ')
          lines.push(`| \`${subRel}/\` | ${files.length} | ${escapeCell(names)} |`)
        }
        continue
      }
      const files = walkFiles(dir, (p) => isTsOrVue(p) && !p.includes('/self-test/'))
      const sample = files
        .slice(0, 12)
        .map((f) => f.slice(dir.length + 1))
        .join(', ')
      const more = files.length > 12 ? ` …(+${files.length - 12})` : ''
      lines.push(`| \`${dir}/\` | ${files.length} | ${escapeCell(sample + more)} |`)
    }
    lines.push('')
  }

  lines.push('### 5.4 测试套件目录（`apps/desktop/tests/`）')
  lines.push('')
  lines.push('| 测试目录 | 用例文件数 | 定向执行命令 |')
  lines.push('| --- | ---: | --- |')
  const testBase = 'apps/desktop/tests'
  const testSubs = readdirSync(join(ROOT, testBase), { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort()
  for (const sub of testSubs) {
    const subRel = `${testBase}/${sub}`
    const count = walkFiles(subRel, (p) => p.endsWith('.test.ts')).length
    lines.push(`| \`${subRel}/\` | ${count} | \`pnpm --filter @ginko/desktop exec vitest run tests/${sub}\` |`)
  }
  return lines.join('\n')
}

function renderPackagesIndex() {
  const pkgDirs = [
    'packages/plugin-sdk/src',
    'packages/desktop-contracts/src',
    'packages/browser-core/src',
    'packages/control-plane/src',
  ]
  const lines = ['## 6. 公共包源文件索引（自动提取顶部摘要）', '']
  for (const dir of pkgDirs) {
    const files = walkFiles(dir, (p) => p.endsWith('.ts'))
    lines.push(`### 6.${pkgDirs.indexOf(dir) + 1} \`${dir}/\`（${files.length} 文件）`)
    lines.push('')
    lines.push('| 文件 | 摘要 |')
    lines.push('| --- | --- |')
    for (const fileRel of files) {
      lines.push(`| \`${fileRel}\` | ${escapeCell(extractFileSummary(fileRel))} |`)
    }
    lines.push('')
  }
  return lines.join('\n').trimEnd()
}

function generate() {
  const capabilities = parseCapabilities()
  const schemaKeys = parseSchemaKeys()
  const plugins = parseMountPlugins()
  const events = parseEventsMatrix()

  const sections = [
    '<!-- GENERATED BY scripts/gen-code-map.mjs — 请勿手改，修改源码后运行 pnpm run docs:code-map 刷新 -->',
    '# 代码地图与符号索引（自动生成）',
    '',
    '> **定位**：开源底座 `ginko` 的机器派生代码导航地图——将包/目录、16+1 宿主插件、静态 MCP 工具、`ginko:*` 事件收发与公共包源码一跳映射到真实文件。**不管**：架构契约与不变量（见 [`design/`](README.md)）、决策理由（[`decisions/README.md`](decisions/README.md)）。**生成与校验**：`pnpm run docs:code-map` / `pnpm run check:code-map`。',
    '',
    renderSubsystemOverview(),
    '',
    renderHostPlugins(plugins),
    '',
    renderMcpTools(capabilities, schemaKeys, plugins),
    '',
    renderEventsMatrix(events),
    '',
    renderDesktopDetails(),
    '',
    renderPackagesIndex(),
    '',
  ]
  return `${sections.join('\n')}`
}

const content = generate()

if (IS_CHECK) {
  if (!existsSync(OUTPUT_ABS)) {
    console.error(`check:code-map: 缺少 ${OUTPUT_REL}，请运行 pnpm run docs:code-map 生成`)
    process.exit(1)
  }
  const actual = readFileSync(OUTPUT_ABS, 'utf8')
  if (actual !== content) {
    console.error(`check:code-map: ${OUTPUT_REL} 与当前源码不一致，请运行 pnpm run docs:code-map 刷新`)
    process.exit(1)
  }
  console.log(`check:code-map: ok（${OUTPUT_REL}，${Buffer.byteLength(content, 'utf8')}B 与源码一致）`)
  process.exit(0)
}

writeFileSync(OUTPUT_ABS, content, 'utf8')
console.log(`docs:code-map: 已生成 ${OUTPUT_REL}（${Buffer.byteLength(content, 'utf8')}B）`)

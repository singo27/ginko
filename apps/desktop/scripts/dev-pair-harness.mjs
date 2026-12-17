#!/usr/bin/env node
/**
 * 开发 / 联调辅助：给一个**已启动**的 Ginko 实例注入一条 harness 配对令牌与只读 Grant，
 * 并（可选）生成一份可直接供外部 MCP 客户端加载的标准 `mcp.json` 配置目录。
 *
 * 为什么需要它：产品路径的配对是「设置 → harness 配对向导」的人机操作（明文令牌只显示一次），
 * 自动化联调（CI / 真实 Agent harness 接入）无法点 UI。本脚本直接按 `pairings` / `grants`
 * 表契约写入等价记录（`token_sha256` 只落哈希、明文只写 0600 令牌文件），**仅用于本机开发联调**，
 * 不是产品路径，也不随安装包分发。
 *
 * 用法：
 *   node scripts/start.mjs                        # 另一个终端先起 Ginko（可设 GINKO_USER_DATA_DIR）
 *   node scripts/dev-pair-harness.mjs --user-data test-results/harness-user-data \
 *     --name 'Local MCP Harness' --token-out test-results/harness-user-data/harness-token \
 *     --bundle-out test-results/ginko-mcp-bundle
 *
 * 之后将 `--bundle-out/mcp.json` 载入目标 MCP 客户端即可（stdio → `dist/mcp/ginko-mcp.cjs`）。
 */
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/** 与 `packages/control-plane/src/grants.ts` 的 `GRANT_TEMPLATES.readonly.capabilities` 保持一致（联调只需只读面）。 */
const READONLY_CAPABILITIES = [
  'session.list',
  'session.status',
  'tab.list',
  'tab.requestLend',
  'page.snapshot',
  'page.read',
  'page.screenshot',
  'page.findInPage',
  'page.wait',
  'bookmark.list',
  'bookmark.tree',
  'history.search',
  'download.list',
]

/** 与 `src/core/limits.ts` 的 `GRANT_TEMPLATE_TTL_DAYS` 保持一致。 */
const GRANT_TEMPLATE_TTL_DAYS = 30
const DAY_MS = 24 * 60 * 60 * 1000

function parseArgs(argv) {
  const options = {
    userData: '',
    name: '开发联调 harness',
    harnessKind: 'generic',
    tokenOut: '',
    bundleOut: '',
    grant: 'readonly',
    packageId: '',
    extraCapabilities: [],
    entityRef: '',
    allowStopped: false,
  }
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index]
    const value = argv[index + 1]
    switch (flag) {
      case '--user-data':
        options.userData = value ?? ''
        index += 1
        break
      case '--name':
        options.name = value ?? options.name
        index += 1
        break
      case '--harness-kind':
        options.harnessKind = value ?? options.harnessKind
        index += 1
        break
      case '--token-out':
        options.tokenOut = value ?? ''
        index += 1
        break
      case '--bundle-out':
        options.bundleOut = value ?? ''
        index += 1
        break
      case '--grant':
        options.grant = value ?? options.grant
        index += 1
        break
      case '--package-id':
        options.packageId = value ?? ''
        index += 1
        break
      case '--extra-capabilities':
        options.extraCapabilities = (value ?? '')
          .split(',')
          .map((item) => item.trim())
          .filter((item) => item !== '')
        index += 1
        break
      case '--entity-ref':
        options.entityRef = value ?? ''
        index += 1
        break
      case '--allow-stopped':
        options.allowStopped = true
        break
      default:
        throw new Error(`未知参数：${flag}`)
    }
  }
  return options
}

function fail(message) {
  console.error(`[dev-pair] ${message}`)
  process.exit(1)
}

function ensureTables(db) {
  const names = new Set(
    db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()
      .map((row) => String(row['name'])),
  )
  for (const table of ['pairings', 'grants', 'sessions']) {
    if (!names.has(table)) fail(`browser.db 缺少表 ${table}（请先启动一次 Ginko）`)
  }
}

function pickSessionId(db) {
  const rows = db.prepare('SELECT id FROM sessions ORDER BY last_used_at DESC').all()
  const first = rows[0]
  if (first === undefined) fail('browser.db 里还没有任何身份（请先启动一次 Ginko）')
  return String(first['id'])
}

function writeFileWithMode(path, content, mode = 0o644) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content, { encoding: 'utf8', mode })
}

function bundleMcpJson({ bridgePath, socketPath, tokenFile }) {
  return `${JSON.stringify(
    {
      mcpServers: {
        ginko: {
          command: 'node',
          args: [bridgePath],
          env: {
            GINKO_MCP_SOCKET: socketPath,
            GINKO_PAIRING_TOKEN_FILE: tokenFile,
          },
        },
      },
    },
    null,
    2,
  )}\n`
}

function bundleLocaleJson(locale) {
  const meta =
    locale === 'zh'
      ? {
          title: 'Ginko 本机 MCP 连接（开发联调）',
          description: '通过本机 Unix socket 连接正在运行的 Ginko，让 Agent 使用其浏览器工具。',
          detail: 'docs/DETAIL.md',
        }
      : {
          title: 'Ginko local MCP connection (dev)',
          description: 'Connects to a running Ginko over its local Unix socket to expose browser tools.',
          detail: 'docs/DETAIL.md',
        }
  return `${JSON.stringify({ meta }, null, 2)}\n`
}

const BUNDLE_ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="36" height="36" viewBox="0 0 36 36">
  <rect x="5" y="9" width="18" height="14" rx="3" fill="#2f7d5b"/>
  <rect x="8" y="12" width="12" height="8" rx="1.5" fill="#dff3e8"/>
  <circle cx="26" cy="24" r="4.5" fill="#2f7d5b"/>
  <path d="M14 28h7.5M21.5 28l-2-2m2 2-2 2" fill="none" stroke="#2f7d5b" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>
</svg>
`

function bundleDetailMd() {
  return `# Ginko 本机 MCP 连接（开发联调）

本目录是**开发联调辅助**，用于让外部 MCP 客户端通过 stdio 薄桥（\`ginko-mcp\`）接入本机正在运行的 Ginko。

## 使用

1. 启动 Ginko：\`GINKO_USER_DATA_DIR=test-results/harness-user-data node scripts/start.mjs\`
2. 生成配对与配置：见 \`scripts/dev-pair-harness.mjs\` 头部注释
3. 在客户端中加载本目录下的 \`mcp.json\` 并启用

## 限制

- 需要 Ginko 常驻运行；应用未启动时本连接会启动失败。
- 默认只含只读 Grant；写类 / 借出等越界调用会生成六要素确认卡，需在 Ginko 收件箱由人批准。
- 令牌为开发脚本注入，非产品配对向导产物；正式使用请走「设置 → harness 配对向导」。
`
}

function bundlePreviewSvg() {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="300" viewBox="0 0 640 300">
  <rect width="640" height="300" rx="20" fill="#f2f7f4"/>
  <rect x="56" y="86" width="176" height="128" rx="18" fill="#ffffff" stroke="#9fc4b0" stroke-width="2"/>
  <rect x="76" y="106" width="136" height="18" rx="5" fill="#dff3e8"/>
  <rect x="76" y="136" width="136" height="18" rx="5" fill="#dff3e8"/>
  <rect x="76" y="166" width="88" height="18" rx="5" fill="#dff3e8"/>
  <path d="M252 150h120m-12-12 12 12-12 12" fill="none" stroke="#2f7d5b" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/>
  <rect x="400" y="86" width="184" height="128" rx="18" fill="#ffffff" stroke="#9fc4b0" stroke-width="2"/>
  <circle cx="432" cy="120" r="12" fill="#2f7d5b"/>
  <rect x="456" y="112" width="96" height="14" rx="4" fill="#cfe6da"/>
  <rect x="456" y="140" width="96" height="14" rx="4" fill="#cfe6da"/>
  <rect x="432" y="166" width="120" height="14" rx="4" fill="#cfe6da"/>
</svg>
`
}

function writeBundle({ bundleOut, bridgePath, socketPath, tokenFile }) {
  const dir = resolve(bundleOut)
  writeFileWithMode(join(dir, 'mcp.json'), bundleMcpJson({ bridgePath, socketPath, tokenFile }))
  writeFileWithMode(join(dir, 'locale', 'en.json'), bundleLocaleJson('en'))
  writeFileWithMode(join(dir, 'locale', 'zh.json'), bundleLocaleJson('zh'))
  writeFileWithMode(join(dir, 'icon.svg'), BUNDLE_ICON_SVG)
  mkdirSync(join(dir, 'docs'), { recursive: true })
  writeFileWithMode(join(dir, 'docs', 'DETAIL.md'), bundleDetailMd())
  writeFileWithMode(join(dir, 'docs', 'preview.svg'), bundlePreviewSvg())
  return dir
}

function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.userData === '') fail('缺少 --user-data <Ginko userData 目录>')
  if (!['generic', 'claude-code', 'codex', 'cursor'].includes(options.harnessKind)) {
    fail(`未知 --harness-kind：${options.harnessKind}`)
  }
  if (!['readonly', 'none', 'plugin-entity'].includes(options.grant)) fail(`未知 --grant：${options.grant}`)
  if (options.grant === 'plugin-entity') {
    if (options.packageId === '' || !options.entityRef.includes(':')) {
      fail('--grant plugin-entity 需要 --package-id <id> 与 --entity-ref <domain.kind:id>')
    }
  }

  const userDataDir = resolve(options.userData)
  const dbPath = join(userDataDir, 'browser.db')
  if (!existsSync(dbPath)) fail(`找不到 ${dbPath}（请先启动一次 Ginko）`)
  const socketPath = join(userDataDir, 'mcp.sock')
  if (!options.allowStopped && !existsSync(socketPath)) fail(`找不到 ${socketPath}（Ginko 未处于运行态？）`)
  const tokenFile = resolve(options.tokenOut === '' ? join(userDataDir, 'harness-token') : options.tokenOut)
  const bridgePath = join(repoRoot, 'dist', 'mcp', 'ginko-mcp.cjs')
  if (!existsSync(bridgePath)) fail(`缺少 ${bridgePath}（请先运行 pnpm run build）`)

  const token = `ginko_pat_${randomBytes(32).toString('base64url')}`
  const tokenSha256 = createHash('sha256').update(token, 'utf8').digest('hex')
  const clientId = `harness:${randomBytes(9).toString('hex')}`
  const now = Date.now()

  const db = new DatabaseSync(dbPath)
  try {
    db.exec('PRAGMA busy_timeout = 5000')
    ensureTables(db)
    const sessionId = pickSessionId(db)
    db.exec('BEGIN IMMEDIATE')
    try {
      db.prepare(
        `INSERT INTO pairings (client_id, display_name, harness_kind, token_sha256, created_at, last_seen_at, revoked_at)
         VALUES (?, ?, ?, ?, ?, NULL, NULL)`,
      ).run(clientId, options.name, options.harnessKind, tokenSha256, now)

      let grantId = null
      if (options.grant !== 'none') {
        const capabilities = [...new Set([...READONLY_CAPABILITIES, ...options.extraCapabilities])]
        grantId = `grant_dev_${randomBytes(8).toString('hex')}`
        db.prepare(
          `INSERT INTO grants
             (id, client_id, scope_json, capabilities_json, constraints_json, presence, expires_at, source, created_at, revoked_at)
           VALUES (?, ?, ?, ?, ?, 'none', ?, 'template', ?, NULL)`,
        ).run(
          grantId,
          clientId,
          JSON.stringify({
            sessions: [sessionId],
            origins: 'all',
            entities: options.entityRef !== '' ? [options.entityRef] : [],
          }),
          JSON.stringify(capabilities),
          '{}',
          now + GRANT_TEMPLATE_TTL_DAYS * DAY_MS,
          now,
        )
      }
      let bindingId = null
      if (options.grant === 'plugin-entity') {
        const pkgId = options.packageId
        const colonIdx = options.entityRef.indexOf(':')
        const platformEntityId = options.entityRef.slice(colonIdx + 1)
        const sessionRow = db.prepare('SELECT policy_json FROM sessions WHERE id = ?').get(sessionId)
        if (sessionRow !== undefined) {
          let policy = {}
          try {
            policy = JSON.parse(String(sessionRow['policy_json']))
          } catch {
            policy = {}
          }
          if (policy && typeof policy === 'object' && policy.evaluate === true) {
            policy.evaluate = false
            db.prepare('UPDATE sessions SET policy_json = ? WHERE id = ?').run(JSON.stringify(policy), sessionId)
          }
        }
        const existingRaw = db.prepare('SELECT value_json FROM app_settings WHERE key = ?').get('pkg.entityBindings')
        let pkgBindings = []
        if (existingRaw !== undefined) {
          try {
            const parsed = JSON.parse(String(existingRaw['value_json']))
            if (Array.isArray(parsed)) pkgBindings = parsed
          } catch {
            pkgBindings = []
          }
        }
        const hasPkgBinding = pkgBindings.some(
          (item) => item?.packageId === pkgId && item?.entityRef === options.entityRef,
        )
        if (!hasPkgBinding) {
          pkgBindings.push({
            packageId: pkgId,
            entityRef: options.entityRef,
            primarySessionId: sessionId,
            sessionIds: [sessionId],
            updatedAt: now,
          })
          db.prepare(
            `INSERT INTO app_settings (key, value_json, updated_at) VALUES (?, ?, ?)
             ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
          ).run('pkg.entityBindings', JSON.stringify(pkgBindings), now)
        }

        const pluginBindingsPath = join(userDataDir, 'plugin-data', pkgId, 'bindings.json')
        let pluginBindings = []
        if (existsSync(pluginBindingsPath)) {
          try {
            const parsed = JSON.parse(readFileSync(pluginBindingsPath, 'utf8'))
            if (Array.isArray(parsed)) pluginBindings = parsed
            else if (parsed && Array.isArray(parsed.bindings)) pluginBindings = parsed.bindings
          } catch {
            pluginBindings = []
          }
        }
        const existingPlugin = pluginBindings.find((item) => item?.entityRef === options.entityRef)
        if (existingPlugin !== undefined) {
          bindingId = String(existingPlugin.bindingId)
        } else {
          bindingId = `bind_dev_${randomBytes(8).toString('hex')}`
          pluginBindings.push({
            bindingId,
            entityRef: options.entityRef,
            platform: pkgId,
            platformEntityId,
            displayName: `联调实体 ${platformEntityId}`,
            sessionId,
            createdAt: now,
          })
          writeFileWithMode(pluginBindingsPath, `${JSON.stringify({ bindings: pluginBindings }, null, 2)}\n`, 0o600)
        }
      }
      db.exec('COMMIT')
      writeFileWithMode(tokenFile, `${token}\n`, 0o600)
      const bundleDir =
        options.bundleOut === ''
          ? null
          : writeBundle({ bundleOut: options.bundleOut, bridgePath, socketPath, tokenFile })
      console.log(
        JSON.stringify(
          {
            ok: true,
            clientId,
            tokenSha256,
            tokenFile,
            userDataDir,
            socketPath,
            bridgePath,
            sessionId,
            grantId,
            entityRef: options.grant === 'plugin-entity' ? options.entityRef : null,
            bindingId,
            bundleDir,
          },
          null,
          2,
        ),
      )
    } catch (error) {
      try {
        db.exec('ROLLBACK')
      } catch {
        // 事务可能已因错误自动回滚
      }
      throw error
    }
  } finally {
    db.close()
  }
}

try {
  main()
} catch (error) {
  fail(error instanceof Error ? error.message : String(error))
}

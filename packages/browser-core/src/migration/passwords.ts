/**
 * Chrome / 通用密码迁移解析器（纯函数，零 Electron / Node I/O 依赖）。
 *
 * 职责：
 * - 归一化站点 origin（仅允许 http / https，丢弃路径、查询与片段，拒绝 android:// / chrome:// 等非网页协议）；
 * - 解析 Chrome / Edge / Safari / Bitwarden / 1Password 导出的标准 CSV（RFC 4180，支持引号、转义与跨行字段）。
 */

export type ImportedPasswordEntry = {
  origin: string
  username: string
  password: string
}

export type ParsedPasswordsCsvResult = {
  entries: ImportedPasswordEntry[]
  skipped: number
  duplicates: number
  errors: string[]
}

const MAX_CSV_ERRORS = 10

/** 将任意网址归一化为标准 `http(s)://host[:port]` origin；非 http(s) 或非法 URL 返回 null。 */
export function normalizeCredentialOrigin(rawUrl: string): string | null {
  const trimmed = rawUrl.trim()
  if (trimmed === '') return null
  const withScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed) ? trimmed : `https://${trimmed}`
  try {
    const parsed = new URL(withScheme)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    if (parsed.hostname === '') return null
    return parsed.origin.toLowerCase()
  } catch {
    return null
  }
}

/** 仅允许已含显式 http(s):// 协议的原始导入 URL（防止 Chrome 的 `android://...` 被误补成 https）。 */
export function normalizeImportedCredentialOrigin(rawUrl: string): string | null {
  const trimmed = rawUrl.trim()
  if (trimmed === '') return null
  if (!/^https?:\/\//i.test(trimmed)) return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    if (parsed.hostname === '') return null
    return parsed.origin.toLowerCase()
  } catch {
    return null
  }
}

/** RFC 4180 CSV 解析：返回二维字符串表（保留空单元格，自动剥离 UTF-8 BOM）。 */
export function parseCsvRows(input: string): string[][] {
  const text = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input
  const rows: string[][] = []
  let row: string[] = []
  let field = ''
  let inQuotes = false

  for (let i = 0; i < text.length; i += 1) {
    const char = text[i]!
    if (inQuotes) {
      if (char === '"') {
        if (text[i + 1] === '"') {
          field += '"'
          i += 1
        } else {
          inQuotes = false
        }
      } else {
        field += char
      }
      continue
    }

    if (char === '"' && field === '') {
      inQuotes = true
    } else if (char === ',') {
      row.push(field)
      field = ''
    } else if (char === '\r') {
      row.push(field)
      field = ''
      rows.push(row)
      row = []
      if (text[i + 1] === '\n') i += 1
    } else if (char === '\n') {
      row.push(field)
      field = ''
      rows.push(row)
      row = []
    } else {
      field += char
    }
  }

  if (field !== '' || row.length > 0) {
    row.push(field)
    rows.push(row)
  }

  return rows.filter((cells) => cells.some((cell) => cell.trim() !== ''))
}

function findHeaderIndex(headers: readonly string[], candidates: readonly string[]): number {
  for (const name of candidates) {
    const idx = headers.indexOf(name)
    if (idx !== -1) return idx
  }
  return -1
}

/**
 * 解析 Chrome / Edge / Safari / Bitwarden / 1Password 导出的密码 CSV。
 * 文件内重复的 `(origin, username)` 保留最后一条并计入 `duplicates`。
 */
export function parseChromePasswordsCsv(csvText: string): ParsedPasswordsCsvResult {
  const rows = parseCsvRows(csvText)
  if (rows.length === 0) {
    return { entries: [], skipped: 0, duplicates: 0, errors: ['CSV 文件为空'] }
  }
  const headerRow = rows[0]!.map((cell) => cell.trim().toLowerCase())
  const urlCol = findHeaderIndex(headerRow, ['url', 'origin_url', 'login_uri', 'website', 'uri', 'origin'])
  const userCol = findHeaderIndex(headerRow, [
    'username',
    'login_username',
    'username_value',
    'user',
    'email',
    'login',
    'account',
  ])
  const passCol = findHeaderIndex(headerRow, ['password', 'login_password', 'password_value'])
  if (urlCol === -1 || userCol === -1 || passCol === -1) {
    return {
      entries: [],
      skipped: Math.max(0, rows.length - 1),
      duplicates: 0,
      errors: ['CSV 缺少必需的 url / username / password 表头列'],
    }
  }

  const dedup = new Map<string, ImportedPasswordEntry>()
  const errors: string[] = []
  let skipped = 0
  let duplicates = 0

  for (let rowIndex = 1; rowIndex < rows.length; rowIndex += 1) {
    const cells = rows[rowIndex]!
    const rawUrl = cells[urlCol] ?? ''
    const username = (userCol >= 0 ? (cells[userCol] ?? '') : '').trim()
    const password = cells[passCol] ?? ''
    const origin = normalizeImportedCredentialOrigin(rawUrl)
    if (origin === null) {
      skipped += 1
      if (errors.length < MAX_CSV_ERRORS && rawUrl.trim() !== '') {
        errors.push(`第 ${rowIndex + 1} 行跳过非网页地址：${rawUrl.slice(0, 60)}`)
      }
      continue
    }
    if (password === '') {
      skipped += 1
      continue
    }
    const key = `${origin}\0${username}`
    if (dedup.has(key)) duplicates += 1
    dedup.set(key, { origin, username, password })
  }

  return {
    entries: [...dedup.values()],
    skipped,
    duplicates,
    errors,
  }
}

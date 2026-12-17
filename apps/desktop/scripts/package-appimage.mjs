#!/usr/bin/env node
/**
 * 兼容入口：Linux 打包逻辑已合并到 `package-linux.mjs`（AppImage / deb 共用一套 staging）。
 * 保留本文件，避免旧文档、脚本与肌肉记忆里的 `package-appimage.mjs` 失效；参数原样透传。
 */
import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const result = spawnSync(
  process.execPath,
  [join(here, 'package-linux.mjs'), '--target', 'appimage', ...process.argv.slice(2)],
  { stdio: 'inherit' },
)
process.exit(result.status ?? 1)

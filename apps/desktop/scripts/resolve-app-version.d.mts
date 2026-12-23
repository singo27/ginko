export declare const APP_VERSION_FALLBACK: string
export function readGitRefsStamp(cwd: string): string | null
export function resolveAppVersion(options: { cwd: string; explicit?: string; fallback?: string }): string

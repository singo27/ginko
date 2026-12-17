/**
 * 包声明集合的中立类型：`content.ts` 产出、`content-validation.ts` 消费。
 * 单独成文件是为了避免 `content → content-validation → content` 的类型级循环（depcruise 也拦截）。
 */
import type { EndpointDecl, ScriptManifest, SourceDecl, ToolDecl } from '@ginko/contracts'

export type PackageDeclarations = {
  endpoints: ReadonlyMap<string, EndpointDecl>
  sources: ReadonlyMap<string, SourceDecl>
  scripts: ReadonlyMap<string, ScriptManifest>
  tools: readonly ToolDecl[]
  /** `schemas/*.json` 解析结果；键为声明里的包内相对路径（`./schemas/<file>.json`）。 */
  schemas: ReadonlyMap<string, unknown>
}

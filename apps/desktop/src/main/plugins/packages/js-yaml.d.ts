/**
 * `js-yaml@4.3.2` 未随包发布类型声明，仓库也未安装 `@types/js-yaml`。
 *
 * 包 loader 只使用同步 `load()` 把 `package.yaml` 解析为 `unknown`，随后交给
 * `validatePlatformPackageManifest` 做形状校验；因此这里只声明这一个入口，
 * 不把 `js-yaml` 的宽泛 any 扩散到运行时。
 */
declare module 'js-yaml' {
  export function load(input: string): unknown
  export function dump(value: unknown, options?: { lineWidth?: number; noRefs?: boolean; sortKeys?: boolean }): string
}

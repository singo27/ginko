# `@ginko/cordis` 上游溯源

> **定位**：记录本包 vendoring 的上游版本、裁剪范围与严格 TS 适配（S8 供应链可追溯）；宿主装配契约见 `docs/design/host-composition.md`。

- **上游坐标**：`cordis@4.x`（`https://github.com/cordisjs/cordis`，MIT `Copyright (c) 2021-present Shigma`，见 `LICENSE`）。
- **零运行依赖（`dependencies: {}`）**：上游依赖的 `cosmokit`（`https://github.com/cosmokit/cosmokit`，MIT `Copyright (c) 2020-present Shigma`：`defineProperty`/`isNullable`/`Dict`/`Awaitable`/`Promisify`/`Volatile`/`VolatileSnapshot`/`hyphenate`）与 `@standard-schema/spec`（`https://github.com/standard-schema/standard-schema`，MIT：`StandardSchemaV1`）纯符号已内联至 `src/shim.ts`。
- **源码保留与裁剪**：
  - 原样保留上游 `context.ts` / `reflect.ts` / `fiber.ts` / `registry.ts` / `service.ts` / `events.ts` / `utils.ts` 语义与头注释——**`fiber.ts` 的 epoch 拼接、`_reload`/`_unload` 跨微任务转态、`inertia` 串行与 `dependents` 排空控制流 100% 未改**。
  - 不引入 `bin.js`、`lib/` 与 peer 插件；精简 `logger.ts`，移除 ANSI 16/256 调色板与默认格式化器，仅保留 `LoggerService`/`Logger`/`Exporter` 与 `try/catch` 不抛错语义。
- **严格 TS / oxlint 适配（零运行时变更）**：相对导入去掉 `.ts` 后缀并指向 `./shim`；`ValidationError.name` 补 `override`；`events.ts` 补显式 `this`；按 `noUncheckedIndexedAccess` 窄化索引与 Symbol 读取；未用形参加 `_` 前缀；`src/index.ts` 全量 `export *` 由 `tests/barrel-purity.test.ts` 守门，完整继承 `tsconfig.base.json` 严格开关。

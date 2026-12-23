# AGENTS.md — 协作约定与文档入口（L0）

**Ginko**（四杏）：开源多身份日常浏览器 × Agent 控制面地基（MPL-2.0）——外部 harness 经 MCP 操作一切，独立签名平台插件（`ginko-pkg://` 隔离视图 + 伴生子进程动态 `<pkg>_*` 网关）按需扩展工作台与自动化采集。进度与数字只以 [`docs/state/status.md`](docs/state/status.md) 为准。

## 0. 新会话读序

1. 本文件 → [`docs/overview.md`](docs/overview.md) → [`docs/README.md`](docs/README.md) §3 任务路由 → 目标文档 §0 → 所指 `§` 小节；查代码/插件/工具/事件位置直达 [`docs/code-map.md`](docs/code-map.md) 与包级 `README.md`。
2. 命令与门禁见 [`README.md`](README.md)；拍板理由见 [`docs/decisions/README.md`](docs/decisions/README.md)；治理细则见 [`docs/governance.md`](docs/governance.md)。

## 1. 单一真源

| 类别 | 唯一归属 | 禁令 |
| --- | --- | --- |
| 产品定位 / 验收 / 非目标 / 术语 | `docs/product/`（2 篇） | 不抄底层协议与表结构 |
| 系统契约 / 常量 / 不变量 | `docs/design/`（13 篇） | 代码权威，不跨层复述 |
| 宿主组装 / Seam / 能力归属 | [`docs/design/host-composition.md`](docs/design/host-composition.md) | 不写外部插件内部业务 |
| 决策合集 / 活进度 / 在建规格 | `docs/decisions/`、`docs/state/status.md`、`docs/specs/` | 进度与数字只写 `status.md` |
| 归档台账 / 研究索引 / 治理 | `docs/archive/README.md`、`docs/research/README.md`、`docs/governance.md` | 历史过程稿不作现行约束 |

## 2. 写作与门禁纪律

1. **受管格式**：`product/`、`design/`、`specs/`（除 `README.md`）文首含 `定位/不管` 与 `状态：<枚举>`；`product/` 与 `design/` 另含 `## 0. 速览`（400–1600B，含 `§` 路由）与数字标题。
2. **可解析与零副本**：链接、`§N` 与源码注释引用必指向真实目标，禁引 `temp/` 与 `/Users/`、`/home/`；代码已自证的完整 DDL/TS/CSS 不手抄，策略默认值唯归 `control-plane.md` §9，运行时并发常量唯归 `session-model.md` §5.2。
3. **文档即代码**：契约变更同提交回写 `docs/design/`；预算在 `scripts/doc-budgets.json`，超限须压缩或拆分，**禁调大预算过关**。
4. **质量入口**：`pnpm run check`（全量门禁 + typecheck + 单测）与 `pnpm run check:all`（+ build + 静默 `m1:check`）；改文档跑 `check:docs`，改源码结构跑 `docs:code-map`，动能力/宿主加 `check:caps`/`check:host`。

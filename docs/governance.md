# 文档治理宪章

> **定位**：`docs/` 分层、元信息、生命周期与门禁矩阵唯一正文。**不管**：契约（`design/`）、决策（`decisions/`）、进度（`state/status.md`）。**上游**：`../AGENTS.md`。**下游**：`scripts/check-{docs,capabilities,host-composition}.mjs`、`doc-budgets.json`。

状态：现行（v0.6.0 已松绑正文硬字节预算与机械行数切分，仅对常驻入口层与 `§0` 执行硬字节预算）。

## 1. L0–L3 分层与体积纪律

| 层 | 范围 | 加载与体积纪律 |
| --- | --- | --- |
| **L0** | `AGENTS.md` | 常驻；≤ 3.2KB（`doc-budgets.json`） |
| **L1** | `overview.md`、地图、`product/`、`design/` | overview → 地图 §3 → 目标 §0 → 节；仅入口文档与 `§0` 设硬字节上限，深度设计正文不设机械硬上限 |
| **L2** | `code-map.md`、`decisions/`、`research/README.md`、`archive/README.md` | 按需检索；`code-map.md` 由 `scripts/gen-code-map.mjs` 从 TS 注册表自动派生；历史稿存 git |
| **L3** | `specs/`、`state/status.md`、`temp/` | 规格验收即移出并登 `archive/README.md`；`temp/` 不入库且正式文档禁引用 |

`product/` 与 `design/`（除 `README.md`）须带 `## 0. 速览`（400–1600B，含 `§` 路由）；代码已承载的 DDL/TS/CSS 不手抄。

## 2. 元数据、生命周期与门禁矩阵

受管目录（`product/`、`design/`、`specs/` 除 `README.md`）前 10 行必含 `定位`/`不管` 与 `状态：<草案|现行|待开工|进行中|已完成|已归档|冻结>`（`specs/` 出现 `已完成` 即由门禁阻断，须退役清理）。

| 执行者 | 校验项与失败条件 |
| --- | --- |
| `check:docs` | 索引唯一覆盖与篇数一致；文档链接/`§N`/代码路径与源码注释双向可解析；元信息/状态/`§0`/入口预算合规；`specs/` 禁 `已完成`；禁 `temp/` 与主机路径 |
| `check:code-map` | 校验 `docs/code-map.md` 与当前 TS 注册表及源码派生结果逐字节一致（`pnpm run docs:code-map` 刷新） |
| `check:caps` | `capability-catalog.ts` ↔ `tool-schemas.ts` ↔ `mount.ts` 能力归属代码对代码 1:1 闭合（取消脆弱中文 Markdown 正则反爬与硬编码计数） |
| `check:host` | `bedrock/types.ts` `HostEvents` ↔ 主进程 `ginko:*` 事件声明强校验；I1/I14 与开源边界红线词零违规（取消 350/400 行机械切分，模块边界交 depcruise） |

可观测性：`pnpm run docs:report`。外部材料：`../v1` 基线不写主机路径，`temp/` 与 `apps/desktop/test-results/` 不入库。

## 3. 瘦身记录

1. **2026-11-20**：建 §0 速览、`overview.md`、任务路由与集合预算。
2. **2026-12-10**：活跃文档首轮压缩（477KB → 226KB）并清理过程快照。
3. **2026-12-16**：全仓与活跃文档双减半结构整合（退役规格 `0024`–`0030` 与 git 已留痕的 `archive/specs/`/`research/` 长稿，62 篇 `decisions/` 提炼为 5 篇主题合集，合并碎片设计文档，同步收紧预算）。

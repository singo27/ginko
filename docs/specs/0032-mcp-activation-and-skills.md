# 0032 — MCP 冷启动激活、工具面净化与协议化 Skill 体系

> **定位**：开源底座 MCP 可用性与 Agent 体验（UX/AX）施工规格——解决「新用户不知道怎么用、外部 AI 不知道何时用与怎么组合工具」的双侧冷启动问题。
> **不管**：外部插件领域技能正文（归属插件包）；既有传输与闸门契约（`docs/design/02-control/mcp-protocol.md`、`docs/design/02-control/control-plane.md`）。

状态：进行中（决策 `0067` 已拍板；P0/P1 及 M3 P2 `pkg_draft`/`pkg_trial` 技能模板与试跑已落地，待 `pkg.test/submit` 闭环）。

## 1. 现状诊断与三层能力模型

底座已具备回环 Streamable HTTP、一站式接入提示词、ControlGate 与动态 `<pkg>_*` 网关，但冷启动仍有四处断层：

1. **人侧入口深且配对后冷场**：起始页（`apps/desktop/src/pages/start/index.html`）仅提示 Chrome 迁移；自检止步于 `session_list`，起步授权默认折叠为 0 预授，连上后既无示例又立刻撞 `GRANT_DENIED`。
2. **AI 侧缺路由边界**：现行 `GINKO_MCP_INSTRUCTIONS` 仅 5 行静态纪律，未说明何时优先走 Ginko，也未注入已启用插件画像。
3. **伴生凭据混同与工具面噪声**：伴生进程沿用 `harnessKind: 'generic'`，既污染用户配对列表与未配对判定，又把 5 个内部伴生工具暴露给外部 Agent；`tools/list` 每条描述重复拼接授权后缀，缺协议化技能（SOP）层。
4. **插件能力未透传至人机双侧**：动态 `<pkg>_*` 扁平暴露，用户不知插件赋予 AI 何种用法，AI 不知正确调用链与红线。

### 1.1 三层能力协议（严守 N1 与宿主插件解耦）

| 层级 | 解决问题 | 载体与通道 | 归属 |
| --- | --- | --- | --- |
| **L1 意图路由** | 何时唤醒 Ginko？走浏览还是走插件？ | 动态 `instructions` + 极薄本机 Router Skill | 底座动态聚合（读已启用插件摘要） |
| **L2 技能剧本** | 选对场景后按何 SOP 组合调工具？ | 底座通用技能 + 插件 `skills/*.md`，一源四出 | 底座定契约与通用技能；插件带领域技能 |
| **L3 原子控制面** | 隔离、渐进授权、确认卡、写闸门与审计 | 净化后的 MCP `tools` + `ControlGate` | 现有底座（已落地） |

## 2. 用户侧冷启动与激活（UX）

目标：3 分钟走通「接入 AI → 理解能力 → 第一场胜利」，守住日常克制与显式授权底线。

1. **未配对首屏入口**：起始页在外部配对为 0（过滤 `companion` 凭据）时，于「从 Chrome 迁移」旁展示「连接你的 AI（Claude / Codex / Cursor…）→」直达向导，首个外部配对后自动收起；壳层提供轻量状态锚点（未接入直达向导，已接入示连接与技能数，受控/待确认沿用呼吸环与收件箱角标）。
2. **配对自检升级**：升级 `buildAiSetupPrompt`，引导 AI 接通后一次做完：① 配通本机 MCP；② 若支持本机技能目录则写入极薄 Router Skill；③ 调 `ginko_overview` 读身份与技能目录，主动汇报 **3 条贴合当前环境的现成指令**。
3. **绿灯后自动展开三选一起步授权**：`PairingOnboardingCard.vue` 监测到实时绿灯后自动展开（仍为显式点击，未点前守 0 预授）：
   - **只看不动（单次点击推荐项）**：授予所选 1 身份只读 + `plugin:*:read`，零阻塞完成首轮阅读与插件查询；
   - **允许操作网页**：所选 1 身份只读 + 自有标签操作 + `plugin:*:read`（借出与写仍走收件箱确认）；
   - **严格模式（0 预授）**：不预授，按需逐次确认。
4. **双轨技能安装与零模型交棒**：
   - **双轨模式**：主路径为零侵入复制提示词由 AI 自行配置；辅以 `ginko skill sync` CLI 与设置页探测常见本机 Agent 目录（Claude Code `~/.claude/skills`、Codex `~/.codex/skills`、Cursor `~/.cursor/skills`、Antigravity `~/.gemini/antigravity/skills`、`~/.agents/skills`），展示路径并经显式确认后一键同步极薄 Router Skill。
   - **技能可见化与交棒**：设置页展示「AI 已掌握的技能」（底座 + 已启插件分组，附示例一键复制）；`ginko-pkg://` 视图约定纯剪贴板提示词交棒（零模型调用）。

## 3. Agent 侧路由、伴生隔离与协议化 Skill（AX）

### 3.1 伴生凭据角色隔离、工具面净化与动态 `instructions`

1. **凭据角色分离**：`pairing` 显式区分 `companion` 与外部 Agent，伴生签发写入 `companion`；UI 配对列表与起始页未配对判定默认过滤伴生凭据。
2. **伴生内部工具双层隔离**：`capability-catalog.ts` 为 5 项内部能力（`rpa.companion.{reportState,syncBindings}`、`platform.{identityProbe,signedFetch,downloadFile}`）标 `companionOnly: true`；`McpServer.toolsFor` 对外部隐藏、`ControlGate` 拦截非伴生直调；`docs/design/02-control/mcp-protocol.md` §3.1 增可见性标注，`check:caps` 继续全量校验注册表守 I13。
3. **去描述冗余后缀**：移除 `toolsFor` 末尾重复拼接的 `[no sessions authorized; ...]`，授权概览收敛至 `instructions` 与 `ginko_overview` / `grant_list`。
4. **动态 `instructions`（300–500 tokens）**：动态拼接① 路由边界（需登录态、多身份隔离、人机协作或命中已启插件任务时优先 Ginko，公开静态查询勿用）；② 已启插件一句话路由摘要（零硬编码）；③ 精简操作铁律（`session_list` / `tab_open` vs `tab_requestLend` / `CONFIRMATION_REQUIRED` / `untrusted:true`）。

### 3.2 协议化 Skill 契约与一源四出

- **底座 3 项通用技能**：`ginko/multi-account-browse`、`ginko/collaborate-current-tab`、`ginko/human-handoff`。
- **插件随包技能（`@ginko/desktop-contracts` 扩展）**：自动扫描包根目录 `skills/*.md`（纳入 I24 整目录 `dirSha256` 验签，启包热加载、停包卸载；`examples/hello-plugin` 补最小范本）。采用 **L1 Frontmatter（`id`/`name`/`whenToUse`/`avoidWhen`/`tools`/`samplePrompts`）+ L2 正文（按需加载 SOP 与样例）**。

| 通道 | 面向客户端 | 暴露形态 |
| --- | --- | --- |
| **A. 本机 Router Skill** | CLI / IDE Agent | 复制指令或 `ginko skill sync` 写极薄 `<agent>/skills/ginko/SKILL.md` |
| **B. MCP `prompts/*`** | 支持斜杠提示词客户端 | 映射为 `prompts/list` 与 `prompts/get` |
| **C. MCP `resources/*`** | 支持资源协议客户端 | `ginko://context`、`ginko://skills`（L1）、`ginko://skills/<pkg>/<id>`（L2） |
| **D. 恒放行只读元工具** | 仅支持 `tools` 客户端（兜底） | 新增 `ginko_overview`（身份/授权/全量 L1）与 `pkg_skill`（按 ID 取 L2 正文） |

运行期复用 `{ code, message, retryable, nextAction, details? }` 纠偏：绑实体会话走通用页读控时在元信息提示关联插件与推荐技能 ID；遇 `GRANT_DENIED` 时 `nextAction` 给最小申权指引。

## 4. 分阶段落点、易错点与验收

- **P0（最小闭环）**：① `packages/{contracts,browser-core,control-plane}` 落 `companion` 凭据角色、`companionOnly: true`、技能 Frontmatter 校验、恒放行 `ginko_overview` / `pkg_skill`，同步更新 `check:caps` 与 `mcp-protocol.md` §3.1；② `apps/desktop/src/adapters/mcp/` 落按角色过滤 `toolsFor`、去描述后缀、动态 `instructions`；③ 插件宿主自动扫描已启包 `skills/*.md`；④ 起始页与 `PairingOnboardingCard.vue` 落未配对入口、绿灯三选一（推荐只读 + `plugin:*:read`）与新版 `buildAiSetupPrompt`；⑤ `examples/hello-plugin` 补技能范本入 `m1:check`。
- **P1（双轨与全通道）**：`McpServer` 补 `prompts/*` 与 `resources/*`；`ginko-cli.ts` 与设置页落 `ginko skill sync` 探测与显式写入；设置页补「AI 已掌握的技能」与示例复制。
- **P2（对接 M3）**：`pkg_draft` / `pkg_trial` 在 `<userData>/drafts/<id>/` 同步生成并强校验 `skills/<slug>.md` Frontmatter+SOP 模板（已落地）；`pkg.test/submit` 待续。
- **易错点与红线**：严守 N1、I13、I16、I24 与零商业耦合；新增工具须同步 `scripts/check-capabilities.mjs`（`EXPECTED_CAPABILITIES`）与 `docs/state/status.md`；`sqlite-store.ts` 须兼容历史库行；`ginko skill sync` 禁静默覆写非托管文件。
- **验收**：① 外部 `tools/list` 不含 5 个 `companionOnly` 工具且无冗余后缀，伴生仍可见且正常上报，外部直调被 `ControlGate` 拒绝；② `ginko_overview` / `pkg_skill` 在 0 预授下恒放行且随插件启停热更新；③ 已启伴生但无外部配对时起始页仍显入口、配对后收起，绿灯单点「只看不动」即可完成首轮阅读与插件查询；④ `ginko skill sync` 幂等可重复。

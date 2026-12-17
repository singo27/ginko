# 术语表

> **定位**：全仓唯一术语权威（一概念一词）——UI 名、内部符号与禁用混称以此为准。
> **不管**：产品定位（`product-design.md`）；契约细则（`../design/`）。

状态：现行（新增术语须先登记本表）。

## 0. 速览

- **硬纪律**：命名 API、数据库表、错误码或界面文案前必查本表；「禁用混称」出现即视为文档或 UI 文案缺陷（§1–§3）。
- **界面零黑话**：UI 一律使用首列中文名，严禁暴露 `session`、`partition`、`OSR`、`CDP`、`NULL` 等实现词（§4）。
- **分区**：§1 浏览器、标签与窗口 · §2 控制面与授权 · §3 插件、伴生与宿主组合 · §4 文案与接口硬约束。

## 1. 浏览器、标签与窗口

| UI 名 | 内部符号 | 禁用混称 |
| --- | --- | --- |
| 会话（身份） / 分区 | `sessionId` / `partitionKey` | 分身/环境/Profile；会话与分区禁混 |
| 会话切换器 / 标签租约 | session switcher / tab lease | 账号栏/环境栏 / 页面锁 |
| 人的 / Agent / 后台标签 | human / client / background tab | 普通/自动化/隐藏标签/隐藏窗口 |
| 镜像 / 承载保活 | mirror / off-tree keepalive | 遮罩/实时预览 / 挂起 |
| 借出（交给 Agent）/ 收回·接管 | lend / reclaim·takeover | 共享/托管 / 抢占 |
| 身份锁 / 写锁 | identity lock / write lock | 全局会话锁 |
| 探针 / 脚本驱动器 / 签名请求 | page probe / script driver / signed request | content script / worker / 注入脚本 |
| 身份摘要 / 环境画像 | `identityFingerprint` / `envProfile` | 浏览器指纹 / 指纹伪装·反检测 |
| 系统托盘 / 关闭行为 | tray / `closeBehavior` | 通知中心 / 退出确认（A 托盘 / B 退出） |
| 视图模式 / 槽位 / 视图计划 | `viewMode` / `slot` / `ViewPlan` | 页面模式 / 图层 / 布局计算 |
| 浮层·带 / 决定 / 一次性提示 | `surface`·`band` / `DecisionRecord` / flash notice | z-index / 弹窗回调 / 通知与收件箱混称 |
| 事件平面 / 界面缩放·字号基线 | event plane / `uiScale`·type tokens | 消息队列 / 页面缩放·字体设置 |

## 2. 控制面与授权

| UI 名 | 内部符号 | 禁用混称 |
| --- | --- | --- |
| harness / 客户端 / 配对向导 | MCP client / `clientId` / pairing wizard | 内置助手/扩展 / 用户 |
| 能力 / 档位 / 能力对等 | capability / tier（七档）/ parity | 接口 / 权限等级 |
| 授权（Grant）/ 观看模式 | grant / `presence: 'watch'` | 白名单 / 前台模式 |
| 确认卡（待确认）/ 收件箱 | confirmation card / global inbox | 弹窗授权 / 通知中心 |
| 写端点闸门 / 动作记录 / 诊断日志 | write gate / audit timeline / diagnostic log | 网络防火墙 / 运行日志 / 审计日志混称 |
| 补偿 / 书签管理器 | compensate / bookmarks manager | 平台写「撤销」 / 书签页 |

## 3. 插件、伴生与宿主组合

| UI 名 | 内部符号 | 禁用混称 |
| --- | --- | --- |
| 平台包（插件）/ 启动·停止 / 领域声明 | platform pkg / start·stop / domain decl | 扩展·CRX / 安装即启动 / 报表模板 |
| 结构化动作 / 风险摘要 | structured action / risk summary | 宏指令 |
| 伴生进程 / 插件数据目录 / 证据包 | `CompanionHost` / `plugin-data/<id>` / evidence pkg | 内置后端 / `userData` 根 / 裸抓取结果 |
| 实体·绑定 / 覆盖·未覆盖 / 计划 | `entityRef`·binding / coverage·`not_covered` / plan | 汇总表 / 分区规则 / 缺省零 / cron |
| `system` 领域 / 最小特权核 / 内置插件 | `system` domain / `bedrock` / `BUILTIN_PLUGINS` | 系统表 / 底层框架 / 第三方扩展 |
| 宿主组合层 / Seam / 可逆注册 | `host-composition.md` / 6+1 Seam / `ctx.effect` | 插件框架 / 钩子 / 动态热插拔 |

## 4. 文案与接口硬约束

1. **UI 零黑话**：界面统一用「身份 / 标签 / 交给 Agent / 收回 / 授权 / 待确认 / 动作记录 / 未覆盖」，禁暴露 `session`/`partition`/`OSR`/`CDP`/`NULL`。
2. **平台标识**：由已启用平台包在 `package.yaml` `platforms[]` 中声明（如 `console` / `analytics`）；未识别统一为 `generic`。
3. **显式目标（I2）**：浏览器工具必传 `sessionId`/`tabId`（全局书签 `scope: 'global'`，自描述白名单除外）；绑定实体的插件动态工具必传 `entityRef` 或 `sessionId`。

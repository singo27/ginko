# 安全策略（Security Policy）

Ginko 将多身份物理隔离、本地凭据保护与 Agent 渐进授权视作不可妥协的底线。完整威胁模型与明确不承诺边界请查阅 [`docs/design/02-control/security.md`](docs/design/02-control/security.md) 与 [`docs/design/invariants.md`](docs/design/invariants.md)。

## 1. 核心安全范围

以下问题属于高优先级安全漏洞范畴：
- **跨身份隔离击穿（I1 / I6）**：不同 `sessionId` 之间的 Cookie、Storage、Cache、代理、WebRTC 或站点权限串味。
- **控制面与授权绕过（I13 / I15 / I16 / I17 / I18）**：未配对或越界 MCP 客户端绕过 `ControlGate`、确认卡单次 CAS、`human-only` 封锁、CDP 写端点闸门或 `page.evaluate` 实体绑定锁（I21）。
- **回环传输与插件验签绕过（I11 / I24）**：针对 `127.0.0.1` Streamable HTTP 的 DNS Rebinding / CSRF 绕过、`.gpkg` Ed25519 签名或整目录 `sha256` 校验绕过、归档解压路径穿越或 `ginko-pkg://` 沙箱逃逸。
- **凭据明文落盘（I20）**：代理账密、配对明文 Token 或受遮罩敏感字段泄漏至 `browser.db`、审计 JSONL 或诊断日志。

## 2. 明确不在威胁边界内的场景

如 `security.md` §1 所声明，以下情形属于设计边界之外：
- **同操作系统用户下的本地恶意进程**（已具备直接读取用户目录或调试本地进程权限的木马）。
- **人工显式批准确认卡后**，目标站点自身业务逻辑在已授权范围内产生的正常副作用。

## 3. 报告方式

请**不要**在公开 Issue 中披露未修复的利用细节。请通过仓库维护者的私密安全通告渠道（[GitHub Security Advisories](https://github.com/singo27/ginko/security/advisories/new)）提交复现步骤、受影响版本与最小验证脚本，我们会在核实后优先发布修复补丁。

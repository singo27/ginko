---
id: hello/echo-check
name: 示例插件连通性巡检
whenToUse: 当用户希望验证 Ginko 示例插件（hello）的伴生进程与动态 MCP 工具是否正常工作时使用。
avoidWhen: 常规网页浏览或无关业务查询。
tools:
  - ginko_overview
  - hello_ping
samplePrompts:
  - 帮我检查一下 Ginko 的示例插件 hello 是否运行正常
  - 调用 hello_ping 验证示例插件的伴生动态工具回显
---

# 示例插件连通性巡检

## 标准步骤
1. 调用 `ginko_overview` 确认 `hello` 插件已出现在 `enabledPackages` 中且本客户端具备插件只读权限（`hasPluginReadGrant: true`）。
2. 调用 `hello_ping` 并传入测试消息，检查伴生进程返回的版本、时间戳与回显文本。
3. 若返回 `GRANT_DENIED`，提示用户在 Ginko「设置 → Agent 配对与授权」中为本凭据开启「只看不动（推荐）」或包含 `plugin:*:read` 的权限。

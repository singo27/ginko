# 外部研究输入索引（`docs/research/`）

> **定位**：早期外部研究素材与架构对照的提炼索引；已生效结论全部归位 `docs/design/` 与 `docs/decisions/`。
> **不管**：现行系统契约（`docs/design/`）、拍板结论（`docs/decisions/`）。

| 来源 | 核心提炼内容 | 现行落点 |
| --- | --- | --- |
| **Cordis 插件化微内核研究**（`cordis-microkernel-notes`） | 能力总线与写路径唯一；可逆副作用 `effect` + 反应式 `inject` 时空可组合性；Seam 三角色分离；模型只在建造期、执行期确定性 | `design/host-composition.md`、`design/02-control/control-plane.md`、`decisions/01-foundation-and-architecture.md` |
| **早期自动化运行时经验复盘**（`automation-lessons`） | 真实身份预检、受控下载跨域不带会话 Cookie 外发、租约续期失败不吞错、单一租约与会话锁联动、一次失败即暂停待人工恢复 | `design/03-packages/companion-rpa.md`、`design/02-control/security.md`、`decisions/05-packages-rpa-and-data.md` |
| **agent-browser 读控对照**（`agent-browser-read-act`） | 隔离探针可访问性快照、稳定 `ref` + 文档代次 `docGen`、命中测试与遮挡判定（`ELEMENT_NOT_ACTIONABLE`）、多帧聚合与失败不静默自愈 | `design/02-control/mcp-protocol.md`、`decisions/02-browser-session-and-tabs.md` |

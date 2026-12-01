# P09 Harness 验收契约

本 Task 拟新增 `acceptance/p09.checklist.json`、`scripts/acceptance/p09-config.ts`、`test/modules/p09/f13/t001.test.ts` 和本文。P08 契约及其既有测试仅为模式参考；本测试是本 Task 新增目标。

PRD §3 的 FR-1～FR-6 依次对应 Harness 生命周期、故障恢复、配置冻结、Feature/DAG/交付、飞书通知、兼容性报告。机器清单的稳定检查 ID 区分代码交付、Task 局部、Feature 门禁、Phase 集成、live 和人工确认。前置交付只能作为输入，不等于本阶段通过。适用的 Runtime、Host、配置、记录、恢复、租约、并发、Git 和通知回归及类型、边界、构建均属后续 Phase 范围；全仓历史回归须显式选择。

矩阵覆盖 macOS、Node 22/24/26 上 Pi、Codex、Claude 的离线测试，以及 Codex、Claude 在三个 Node 的在线最小冒烟。线上必须另登记至少一次完整 Feature 闭环的实际 Node、Runtime、Provider/model、CLI 版本与受测 SHA；其余组合保持 not_run，不能推断全覆盖。Provider/model 尚未选择，实际运行时逐项记录，不默认穷举。在线调用须独立授权及预算；离线替身不是 live 证据。

现有注册 ID 为 `pi`、`codex`、`claude-cli`，配置值分别为 `pi_agent`、`codex_cli`、`claude_code`。`pi_agent` 在 Core 注册表中有兼容映射；其余别名依可信注册描述符 `inputAliases` 显式配置，缺失即前置缺口，不得假设注册。描述符 schema 版本为 1，旧 Adapter 契约为 1、Harness 契约为 2；未知版本及映射拒绝。此处不创建业务协议，也不代表实际 CLI、模型或别名已通过验收。

结果仅使用 `pass`、`fail`、`not_run`。缺失、未授权或未执行为 `not_run`；实际失败保留 `fail`。空测试、仅退出码为零及人工观察日志不构成通过；必须有匹配身份及范围的结构化断言和事实证据。必需项全部通过且既有人工门禁满足才能得出阶段通过；机器不能代签或覆盖人工阻塞。局部聚合只是规则，后续证据封套与报告负责真实证据核验，布尔标志不能作为正式验收证据。

正式 Host 不得重装或重启；需要 Host 的验证必须使用临时 dataRoot。此任务不执行 Phase 集成、真实模型调用或负责人确认，这些项目保持 `not_run`。

## Rework handoff (incremental fix; same worktree; verified scene)
- attemptId: {{attemptId}}
- previousAttemptId: {{previousAttemptId}} (direct previous attempt, same task {{previousTaskId}})
- worktreeId: {{worktreeId}}
- headCommit: {{headCommit}}
- codeDigest: sha256:{{codeDigest}}

## Failure evidence (required; read each via reference and verify hash; bodies not inlined)
{{failures}}

## Recovery record (source & mode record only; no native continuation implemented)
- selection: {{selection}}
- decision: {{decision}}

## 返工顺序
1. 先读上次失败证据，确认失败阶段、检查键、冻结命令和受测代码身份，优先复现最小失败检查，不重复做全量需求分析。
2. 区分受测产品与已安装的 ShipLoop 引擎。验证 CLI 修改时使用当前 worktree 的源码或其自身构建产物，不用旧的全局命令验收新功能。缺少参数不自动意味着应修改生产引擎。
3. 编码前尚未创建未来测试是正常 TDD 起点；交付时冻结测试仍缺失是实现未完成。工具缺失、配置错误、停止不确定和证据损坏需明确诊断为环境或引擎问题，不能伪造通过。
4. 最小失败检查通过后，再执行本 Task 其余冻结检查，明确未验证范围；不得修改检查配置、写空测试或跳过测试来规避验收。
5. Session started 仅表示执行开始，Attempt completed 仅表示一次尝试结束，只有 Core 的 Task passed 才表示验收通过；不能根据启动、模型回复或单个退出码宣称任务成功。

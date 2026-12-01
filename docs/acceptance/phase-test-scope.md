# 阶段验收与全仓回归

阶段默认验收当前阶段测试、受影响基础模块和必要跨层冒烟、类型/构建；可信索引必须完整校验，但历史引用不等于每次都全量执行。
全仓历史矩阵按显式请求运行，不是每个Phase默认前置条件。

```bash
# P04阶段范围：类型/构建 + P04索引合集
npm run accept:p04 -- --run-id <new-id>
# 显式全仓模式
npm run accept:p04 -- --run-id <new-id> --full-gate
# 独立全仓工程门禁（原有语义）
npm run verify
```

默认阶段模式会明确记录全仓测试not_run。observe须沿用原模式，full-gate与默认模式的输入摘要不同。
阶段模式不代替live或人工批准；Phase完成也不因一条脚本退出0自动成立。

Git/worktree重量测试按影响运行：修改对应实现、并发、锁或恢复时运行其故障矩阵；
普通查询或规划变更不自动重跑所有历史Git场景。数据库迁移变更必须跑升级/回滚/约束回归。

P04一次历史门禁约40.7分钟，light约4秒、standard约30秒，heavy 270文件是主要成本；
workspace-discard约459秒，controlled-git-commit约391秒，workspace-cleaner约380秒。
全仓后又执行P04合集存在重叠。全仓10～20分钟为优化目标，尚未实测达成。

后续优化先对慢文件拆分资源准备、迁移、Git、构建、等待和清理计时；再安全复用同运行只读构建产物、
评估预迁移模板复制与矩阵去重。保持每例可写资源隔离，专测迁移与崩溃窗口的路径不可省略。
不通过增加超时或删除故障断言制造提速。此次仅验证入口定向回归，不重新执行全仓。

P05 默认范围由 `scripts/acceptance/p05-test-scope.ts` 显式列出：保留全部 P05 测试及必要底层回归，其他可信索引历史文件逐项写入 `test-scope.json` 的 deferred 列表，状态为 not_run。清单同时进入报告证据；不删除测试，不将后置项记为通过。默认预算为单步 15 分钟、总计 20 分钟，实际耗时另以执行记录为准。

P09-1 日志范围与去重规则见 `docs/phases/p09/p09-1-f008-logging-delivery.md`：Feature 使用 Task 索引并集；Phase 另含 F-007 四个真实跨层场景及受影响回归、各 macOS Node 版本的日志和类型/构建证据。工作流配置不是执行证据，全仓历史回归未执行时记为 not_run。

P09-2 的 Task、Feature 并集及独立 Phase 场景与受影响基础回归候选见 `docs/phases/p09/p09-2-f012-verification-delivery.md`。F-010/F-011 真实集成资产未运行时为 not_run；负责人须审阅最终 diff 和范围并独立签署。

P09-7 Harness 契约迁移、Node/macOS 矩阵与 Phase 场景去重清单见 `docs/phases/p09/p09-7-f012-migration-acceptance.md`。Task 门禁为 F-001～F-012 的配置并集；F-010 的四个 Phase 资产尚未交付，F-011 的真实故障入口存在但未运行；所有 Phase 场景、Node 22/24/26 真实矩阵与全仓历史回归未执行时记 not_run，不以 Task 局部通过替代。

P09-8 F-001 局部入口为 `test/modules/p09/f08/t001.test.ts`，以注入检查器验证固定 cwd、仓库/目录/分支漂移、准备身份冻结及 `createWorkspaceBoundHarness` 的 start/send/tool 复核接线。它复用 P09-7 版本化准备与 Core workspace/resource 身份，不建立持久事实源。

F-009 必需 Phase 集成登记：在临时 Git/worktree 和临时 dataRoot Host 上，以准备/启动屏障验证目录替换、符号链接漂移、分支切换、同根相邻目录、跨项目、权限撤销拒绝；核对拒绝目标无副作用，原 tracked/untracked 成果保留，正常源码编辑和 HEAD 前进可继续。F-010 必需 Phase 集成登记：恢复后重新核对目录身份、仓库绑定、当前授权和 executionVersion，保留停止未知与恢复现场。对应真实场景文件由 F-009/F-010 交付时登记；当前均为 `not_run`。受影响基础回归保留 `test/modules/scheduling/p03-4-work-resources.test.ts`、`test/modules/runtime/p03-6-execution-input-binding.test.ts` 及其 `test/helpers/p03-6/input-binding-fixture.ts`；Task 不执行这些真实资源矩阵。macOS Node `^22.19.0 || ^24.14.1 || ^26.7.0` 的真实 Git/worktree/恢复矩阵均为 `not_run`，不以局部注入检查替代。

P07 默认范围由 `scripts/acceptance/p07-test-scope.ts` 显式列出：完整校验 P07-1～P07-5 的 Feature/Task 索引后，P07 文件全部纳入默认范围并逐项登记 recovery、Git 公共元数据锁、Recorder、迁移与结果查询所需底层回归；历史文件逐项 deferred/not_run，`--full-regression` 才执行完整可信并集。恢复场景文件由 `scripts/acceptance/p07-plan.ts` 绑定冻结检查 ID（含 F-012 公开闭环恢复演示对 `P07-FR1-RECOVERY-CLOSURE` 的绑定）；无参数 `npm run verify` 未执行时如实记录 not_run。负责人操作与证据核对见 `docs/acceptance/p07-owner-walkthrough.md`。

P09-8 F-008 可信安全装配、实际局部分组索引、P09-9/P09-10 接入边界及 Node/macOS not_run 矩阵见 `docs/phases/p09/p09-8-f008-security-assembly.md` 与 `scripts/acceptance/p09-8-security-scope.ts`。Phase F009/F010 场景文件仅在实际交付后登记；局部检查不替代真实资源与原生 CLI 验收。

P09-8 F-010 已交付四个独立 Phase 入口：`test/phase/p09/harness-recovery-timeout.test.ts`、`test/phase/p09/harness-recovery-orphan.test.ts`、`test/phase/p09/harness-recovery-lease.test.ts`、`test/phase/p09/harness-recovery-git.test.ts`，由 `P09_8_RECOVERY_PHASE_ENTRIES` 登记。触发屏障、真实组件、证据引用、P09-7 去重与原适用基础回归见 `docs/phases/p09/p09-8-f010-recovery-matrix.md`。Task 局部入口仅为 `test/modules/p09/f08/t010.test.ts`；四组真实矩阵及 macOS Node `^22.19.0 || ^24.14.1 || ^26.7.0` 维度仍全部为 `not_run`，不得以辅助器单测或类型检查代替 Phase 签署。

P09-9 F-011 Codex Adapter 能力边界、诊断与四层交接见 `docs/phases/p09/p09-9-f011-codex-adapter-handoff.md` 与 `test/index/phases/P09/features/P09-9/f011-handoff.json`。Task 局部入口为 `test/modules/p09/f09/t011.test.ts`；Feature 并集由 `test/index/phases/P09/features/P09-9/feature.json` 登记 F-001～F-011。F-008/F-009/F-010 的 Phase 真实进程/Git/SQLite/Host 场景、P09-13 真实 CLI/模型 smoke 与 Node 22/24/26 macOS 矩阵均保持 `not_run`；fake CLI、内存替身和文档检查不构成真实认证、sandbox、续接或阶段签署证据。

P09-12 三 Runtime 执行链路、分层索引与 P09-13 候选交接见 `docs/phases/p09/p09-12-t016-acceptance-handoff.md` 与 `test/index/phases/P09/features/P09-12/f016-handoff.json`。Task 局部入口为 `test/modules/p09/f12/t016.test.ts`；Feature 并集由 `test/index/phases/P09/features/P09-12/feature.json` 登记 F-001～F-016；Phase 真实资源由 `f012`～`f015-phase-integration.json` 分别登记 `test/phase/p09/harness-*` 场景。当前 Phase 场景、Node 22/24/26 矩阵、真实 CLI/模型/飞书与负责人批准均为 `not_run`/`pending`，不以文档索引或 Fake 结果替代。


P09-13 F-003 使用 `scripts/acceptance/p09-test-scope.ts` 收集真实 Feature/Task 索引，并分别记录局部检查、Phase 场景、来源与内容摘要。P09-8/P09-10 清单仅登记已经存在的局部文件；P09-13 清单目前是已交付子集，后续交付时才能追加。默认范围包含 P09 当前阶段、必要跨层与 Runtime/Host/CLI/配置/记录/恢复/租约/并发/Git/通知回归，最终 diff 涉及 Git、派发/锁/停止、迁移时加入对应矩阵；类型、边界和构建为独立工程检查。

`selectP09TestScope` 输出完整 candidates/selected/deferred 分区、来源、摘要及 blocked。缺失 Phase 文件、空 Phase 声明、把 helper 当测试的旧索引均保留 `not_run` 阻塞，使 runnable=false，不能通过局部检查替代 Phase 完成；缺失局部文件、必需 Feature、坏 JSON、符号链接/路径越界与遗漏必需索引直接拒绝。旧 case 选择仅对实际测试文件保守执行整文件并去重，不把 helper 作为 Vitest 入口。全仓历史回归仅在显式 fullRegression=true 时选择，摘要绑定所选模式、最终 diff 和索引/文件内容。选择不是已运行，后续执行器仍须核对干净受测提交、实际收集测试数及执行证据。

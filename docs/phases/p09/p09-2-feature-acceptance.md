# P09-2 Feature 验收及迁移起点

日期：2026-11-28。范围：P09-2 Feature task_union、必要类型/构建/架构检查；不声明整个 P09 Phase 已验收。

## 受测版本

- Nezha 交付 HEAD：`86d43df3fcccd3fe9a8b9833d81135676a6e2c66`，包含 P09-1 `23384960`。
- 验收发现并修复：ports/execution-debug.ts 不再反向引用 application 函数返回类型。诊断结果接口归 ports，application 显式实现该返回契约，未改变运行逻辑。
- Feature 并集检查期间包含上述仅类型修复；修复后另外执行相关11项测试、typecheck、build及架构检查。下列最终结果适用于该源码加类型修复，最终 Git SHA 由本记录所在提交及迁移基线记录确定。

## 实测结果

- 12/12 Task 在正式 Nezha 任务记录中 passed，无 manual_block。
- 使用原 `nezha.testing.selection_gate.run_feature_selection`，原 executor.p09-run.yaml 的 task_verification、level=all、4200秒预算：64 文件、620测试通过，exit=0，约350秒。不是历史全仓测试。
- 正式验收证据：Harness `workspace/features/2026-11-27-22-22-50_p09-2-run/verifications/feature-union/ed66860006d341c59af1aac9dd6a9d9a/verification.json`；其中保存12个Task选择来源与哈希、命令、结果和输出。
- 修复后 `npm run typecheck`：exit=0。
- 修复后 `npm run check:boundaries`：718生产文件，0诊断，exit=0。修复前同检查明确报告ports→application反向依赖。
- 修复后 Run summary 与 HostClient 两文件定向回归：11测试通过，exit=0。
- 修复后 `npm run build`：exit=0；Core/Host/CLI产物加载、隔离Host启停/重启及CLI竖向冒烟通过。正式Host未重启。
- `git diff --check`：exit=0。

## 状态及限制

原 Nezha Feature 台账仍为 partial，原因是 `.stop` 在首次Feature验收前被当成 repair_stopped_by_user，执行0轮。本次直接调用原验收器补验，保留原失败事实与新通过证据；没有直接修改Feature台账制造成功，没有重跑编码或调用模型。

F-011规格按负责人本会话确认：仅Feature并发，同Run Task串行并核对DAG等待；原冲突与决定已记录在Harness恢复输入和历史Session。

P09-1/P09-2真实Phase矩阵、Node22/24/26完整兼容及全仓回归本轮均not_run，不能用Feature并集通过代替。阶段资产和未执行项仍按原索引保留。

## 合并边界

用户授权：验收无问题后合入 `fix/first-project-feedback`，固定迁移起点SHA。本地目标分支原HEAD为`1c5d717818143ad5ff70c47fefd6450256c1cbce`，是P09-2祖先，可快进合并，保留全部P09-1/P09-2提交。

远端查询当时：不存在P09-1/P09-2对应远端分支，目标远端仍在原HEAD。本次不以本地提交冒称已push。

主目录已有未跟踪 `.agents/`、`.claude/`、`shiploop.yaml`，合并时保留，不纳入本次Feature提交。不部署、不重启、不启动P09-3。

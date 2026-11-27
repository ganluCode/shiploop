# Planner 与执行恢复缺陷修复

本轮对应交接清单中的 3 项 P0、4 项 P1。修改源码与离线验证，不修改生产 SQLite，不启动真实模型，不重装或重启生产 Host。

## 恢复链路

| 缺陷 | 实现与边界 |
| --- | --- |
| 工作区准备失败后原 Run 无法恢复 | 正式 resume 读取未创建证据摘要，检查目标目录不存在、Git 未注册该路径、无 Runtime 预占和未停止写入，并在提交事务重新核对 revision 和证据。恢复后重新准备工作区，保留失败 Attempt 和预算历史。 |
| Batch 组合验收失败后重复合并 | finalize 支持绑定原候选及 revision 的复验，运行原检查，不重复 merge，不重跑 Feature。支持原提交或单一直接后继修复提交；保留旧候选和操作，产生独立复验记录。 |
| 未启动 Planner 取消无法收尾 | 准备过程持久记录 Git 启动和停止，完成证据绑定 Attempt、Run 和 executionVersion。恢复只在正面停止证据齐全时结算；未知写入继续隔离。 |
| Batch 收尾污染 Feature 依赖证据 | 保留既有两条读取路径的 Batch 过滤和回归，不把收尾锚点当作 Feature 依赖集成。 |
| 依赖缺失和 workspace_not_held | 核对安装锁、包版本和包文件，检查 npm 锁内安装包与 pnpm 传递依赖。可从同 manifest/锁且通过检查的目录复制依赖，替换前检查复制结果，保留旧生成目录。Run 复验在重新验证授权和停止证据后重新取得已释放的资源；其他持有者、隔离和未知停止仍拒绝。 |
| 分离 HEAD 与诊断 | 源工作区允许分离 HEAD，以冻结提交创建工作区。准备失败保留 Git 步骤、退出码、脱敏 stderr。Batch 组合验收通知以 Batch 和阶段为主体，Feature 作为关联项。 |
| Planner 测试范围绑定 | 保留前轮已接通的验证目录冻结、模型输出校验、正式 Task ID 映射、taskChecksByFeature CAS 更新和计划批准检查，不接受模型编造检查 ID。 |

## Batch 复验命令

先查询 Batch delivery 获取 `candidateId`、`candidateRevision`、`integrationCommitSha`、`verificationScope` 和 `reverifyAvailable`。后者是候选适用性提示，正式执行仍需核对资源与停止证据。

```bash
shiploop execution finalize "$BATCH_ID" \
  --project "$PROJECT_ID" --phase "$PHASE_ID" \
  --revision "$BATCH_REVISION" \
  --reverify-candidate "$CANDIDATE_ID" \
  --candidate-revision "$CANDIDATE_REVISION" \
  --candidate-commit "$TESTED_COMMIT_SHA" \
  --confirm --command-id "$COMMAND_ID" \
  --data-root "$DATA_ROOT" --json
```

相同 commandId 幂等重放。通过后仍走正式 Phase 放行，不自动伪造人工批准。

## 依赖准备边界

不因 node_modules 存在就跳过验证，不自动联网安装。npm/pnpm 支持安装证据核对；无法验证的锁格式或安装布局保守拒绝，返回包名与检查键。保留目录位于数据根的 dependency-staging，历史数据清理不属于本次修复。

## 离线验收

覆盖未创建工作区恢复及拒绝条件、Planner 停止恢复、Feature 与 Batch 集成证据分离、Batch 原提交/修复提交复验与幂等/CAS、依赖缺失和安装记录损坏、分离 HEAD、Host wire/CLI 与飞书投影。正式运行验证与部署另行执行。

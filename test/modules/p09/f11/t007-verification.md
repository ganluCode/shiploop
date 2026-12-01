# F-007 验证范围与 Phase 交接

Task 局部入口：

```sh
/Users/ganlu/.nvm/versions/node/v22.19.0/bin/node packages/core/src/adapters/process/scoped-check.ts p09-f11-t007 test/modules/p09/f11/t007.test.ts
```

`t007.test.ts` 使用真实配置解析器、ContextBuilder、输入准备编排、最终事务重核和 Attempt 快照校验器；读视图、制品端口和写事务使用有界内存替身。局部绿灯不能证明 SQLite 竞争、Host 接线或进程启动已通过。

冻结内容包含完整 Task 策略（含引用、授权上限、Harness 参数、retry/fallback）及不可变制品正文；Attempt 的 `configuration` 另存适用执行政策和来源摘要。来源 revision 保留作诊断，摘要比较使用适用值、作用域 ID 和来源键，避免同一项目配置行上的其他对象更新造成误拒绝。单次 `selectedStrategy` 仍使用原 RuntimeStrategy 契约；完整 Harness 参数在正文及 `configuration.payload.harness` 中。

生产读取点：`WorkRuntimeContext.executionConfiguration(request)` 按 Attempt/invocation 身份返回冻结配置。生产 Pi 的 `piAgent/piExecution` 从该入口读取；凭据授权仍通过既有启动边界核验，不把旧快照视为永久授权。三 Runtime 的完整参数映射和生产门禁组合仍须在 F-011 与 Phase 复核。

保留原适用回归，由 Core/Verifier 按授权选择执行；本 Task 不运行其中的 Git/SQLite/Host 纵向场景：

- `test/modules/runtime/task-model-hot-update.test.ts`
- `test/modules/planning/p06-6-f001-task-strategy-preview.test.ts`
- `test/modules/planning/p06-6-f002-task-strategy-reapply.test.ts`
- `test/helpers/p03-6/input-binding-fixture.ts`
- 凭据撤销边界：`test/modules/p09/f11/t006.test.ts`

Phase 必需场景（本 Task 均为 `not_run`，不能以单元替身结果替代）：

1. 使用临时 dataRoot、真实临时 Git/SQLite、真实 Host/HostClient 与脚本化 Runtime 屏障阻塞 Task A。经 Host 更新项目及目标覆盖，放行 A 后执行 B。逐项比对 A 的实际请求、Attempt/Session、输入正文、策略/政策与来源摘要始终为旧值，B 为新值；显式 Task 覆盖保留，已完成项、Batch/Run 快照和剩余预算不重置。
2. 精确屏障分别停在输入准备、最终提交和认领之前。修改相关覆盖、移除相关覆盖、改变权限、撤销凭据、修改无关标签和其他对象覆盖。相关漂移应拒绝或重新准备完整快照；无关修改不误触发执行。记录前后持久值、摘要、回执、Attempt/进程数量，证明无双重认领/启动。
3. 配置更新后恢复/重试旧 Session，核对仍读取原冻结配置；新的受控 Task 边界读取新默认。核验更小上限生效、较大默认不提高原授权，显式重应用仍走预览、CAS、活动执行保护。

不重装、不停止或重启正式 Host，不连接正式数据根，不执行真实付费模型。Node 22/24/26 与真实 CLI 矩阵保留给 P09-13 独立授权验证；本 Task 不将未执行项标为通过。F-012 应将上述场景纳入真实 Phase 场景组和证据索引。

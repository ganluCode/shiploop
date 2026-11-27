# F07 resume 与返工输入恢复

日期：2026-11-13。项目 desktop-platform，Feature `4adbf70b-d5df-452a-b682-c54ec8f1235e`，Run `649c3b9e-736a-49e8-95c5-61e4b4375559`。

## 故障链

1. 原 Attempt 在验证/提交阶段中断。Session 已停止，但恢复扫描上限低于生产录制规模（494 条消息、512 个制品），产生录制缺失误判。补充代码提交后旧验证摘要也已失效；旧检查不能当作新代码通过的证据。
2. 原 resume 被 `occupancy_unresolved` 拒绝。显式恢复未覆盖已停止、没有 pending Git operation、需要重新验证的 verification Attempt。
3. 修复并正式恢复后，Attempt `09876595-88e1-433a-b4a6-030ef993591c` 已启动，但 Prompt 要求的两份 `failure-evidence` 没有进入冻结 requiredInputs，Runtime 报 `required_input_blocked`。
4. 该错误被记录为 process failure，外层 reason 为 `category_not_switchable`。工作区租约已释放，但调度 claim/slot 仍隔离；恢复白名单未覆盖这个已停止且完整结算的输入阻塞场景。

## 修复边界

- 录制恢复扫描与生产录制事件上限对齐；批量读取制品时分批传入 SQLite 参数。仍校验录制完整性与摘要。
- 显式恢复 verification 时，只有已停止、归属一致、没有 pending Git/workspace operation 才允许退役旧验证并返回待执行状态。记录 `verificationRequiresRecheck`，不把旧验证伪装为通过。
- 返工失败制品以 `failure-evidence:<artifactId>` 独立用途进入 requiredInputs，经既有采集、冻结、绑定和 Runtime 校验链传递；原引用与权威索引不一致时拒绝。
- process failure 的恢复仅接受精确结算证据中的 `required_input_blocked`，并要求停止确认、清理确认、完整录制且无 gaps。其他 process 错误和停止未知继续拒绝。
- 保留旧 Attempt、Session、候选证据、Git 历史和累计预算；没有直接修改生产 SQLite，没有删除锁或 worktree。

## 验证与部署

- 输入准备、Core 输入绑定及生产读取工具：65 项定向测试通过，新增双失败制品的冻结/读取与篡改拒绝断言。
- Runtime 失败恢复：8 项场景通过，含输入阻塞恢复、停止未知拒绝、其他进程错误拒绝和幂等恢复。
- 同轮前序录制及恢复回归：29 项通过。
- typecheck、模块边界检查、构建及构建入口冒烟通过；未运行项目全量测试。
- Host 已优雅停止并以新构建启动。
- 正式 resume commandId `19a791d7-a4ca-4ee8-a561-03832277b906` 返回 `resumed`，revision 31。
- 第三次 Attempt `523f3ba0-f2ef-4854-8bba-2e26b44653a6`、Session `01af6d6d-0d3a-4ea0-9d0f-e0947c3954fc` 于 23:07（北京时间）进入 Runtime；启动不代表 Feature 已验收。

## 观察

Batch 日志：`~/Library/Application Support/shiploop/logs/batches/224ddf19-ff82-4600-8567-bbe58ddc44d8.log`。

恢复诊断是持久事实视图，不能仅凭一个 next action 就认定执行完成。用 Session 状态、录制水位、流程日志及正式验收结果分别确认启动、进度与交付。

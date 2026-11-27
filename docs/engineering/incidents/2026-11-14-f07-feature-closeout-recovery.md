# F07 Feature 自动验收暂停与仅收尾重验

## 事实与根因

- 2026-11-13 23:23，北京时间，F07 两个 Task 均已通过检查，第二个 Task 已正式提交。通知中的 T003/T004 是历史展示编号残留，不是新增任务。
- Feature 检查 `p01-composition` 报 `Main composition missing: shiploop-client`。检查只匹配 `src/shiploop-client`，真实 Main 已连接 `src/main/services/shiploop-client`，属于检查路径过时。
- 自动修复序号 1 已预占但尚未进入 Runtime：父 Run 剩余约三天被直接作为 Runtime timeout，超过其 24 小时参数上限。异常发生在预检，旧代码未持久化预检结果，导致 `reserved` 残留和外层 `repair_outcome_unknown`。
- 正式仅收尾恢复又暴露两个兼容缺口：资格判断把多 Feature Batch 的旧 anchor 当成唯一成员；执行上下文仍用原 Batch 的批准政策比较本次重新批准的检查政策，造成 `handoff_delivery_failed`。

## 修改

- 自动修复单次 Runtime timeout 适配现有 Runtime 上限，同时继续遵守父 deadline 和用户修复策略。没有增加模型输入、输出或 Token 限制。
- 启动前执行纯预检；预检失败持久化脱敏原因与明确的 `adapterStarted=false`，将无进程预占结算为停止已确认的失败，不再留作未知运行。
- `retry-final` 以不可变 Batch 授权成员集校验 Feature，保留所有项目、Run、预算与工作区身份检查。
- 仅收尾上下文使用新 Run 正式冻结的 finalization scope 校验当前批准；历史 Task 检查仍绑定各自原批准，当前检查由仅收尾管道独立重验。普通编码 Run 的批准核验保持严格。
- 项目 YAML 与正式配置中的组合检查支持实际 Main service 路径；没有降低为“只要文件存在就通过”，仍检查 Main 可达导入图并执行类型和合同测试。

## 授权与操作

用户明确批准修正检查政策，并仅将 `maxRuns` 从 3 增至 4，其他额度、截止时间、累计用量不变；不重跑编码、不启动模型。

- 配置正式 revision 13 → 14；只修改 `p01-composition` 检查脚本，其余模型与策略保留。
- 同一计划重新批准：decision `04d5d2d7-e6ce-4f12-8c5f-f7dbaf4b6537`。
- Batch 预算 revision 1 → 2，原修复预占计数保留。
- F08/F09 通过正式 pause 保持暂停，防止完成 F07 后启动模型。
- 旧 Run `649c3b9e-736a-49e8-95c5-61e4b4375559` 经正式 cancel 结束，停止已确认；Task、Attempt、Session、Git 与失败证据均保留。
- 新仅收尾 Run `a4e05069-80ea-4399-a85a-62945382d909`，command `d034afed-97c5-4d43-9a7d-2646b987a9e2`，只包含 Task 检查重验、Feature 检查与提交。
- 无生产 SQLite 直接改写、无删除锁、无删除 Session/worktree、无预算计数重置。

## 验证

- 在 F07 worktree 执行修正后的真实组合检查：类型检查与 44 项合同测试通过。
- 收尾、自动修复和 retry-final 定向回归：22 项通过，包含多日父预算、Phase Batch 成员与未授权成员拒绝。
- 修正检查政策后正式仅收尾生产装配回归通过，Task/Attempt 保留、模型调用计数不变。
- 补齐收尾执行与提交阶段的 Phase Batch 成员校验；修正局部检查不在项目全局 fullFallback 时无法重验的问题。
- 控制/恢复查询接受合法的 `approval.required=false`，不会强制伪造人工门禁。
- 重复收尾扫描只统计活动租约，资源组续租不会重新激活已经释放的历史行。
- 启动恢复仅在同一 worktree 无 pending Git、资源归属/CAS/停止证据全部匹配时释放旧收尾租约；历史进程停止证明改用无信号的只读 ps 核验。
- 真实旧 Verifier 的四组身份已只读确认停止。自动权限审查拒绝了可能发信号的副本诊断，后续改用没有信号能力的观察入口。
- 租约恢复回归覆盖未知停止拒绝、精确 owner 释放、幂等恢复；无信号观察 5 项回归通过。
- 后续仅收尾执行/提交/查询定向 5 项、局部检查选择 3 项回归通过；本次真实局部检查分别通过 6、44、44 项测试（存在测试范围重叠，不按相加认定独立覆盖量）。
- 类型检查、构建入口冒烟和模块边界检查通过；未跑全量测试。

新 Run 的最终结果以正式 execution control/recovery 与交付记录为准，不能用 accepted/queued 代替通过。

## 后续恢复与最终结果

Run `a4e05069-80ea-4399-a85a-62945382d909` 在局部检查路由修正前已失败，reason 为 `task_verification_inconclusive`，未创建新编码 Attempt，也未调用模型。两个 Task 仍为 passed。该失败保留，不直接修改终态。

用户随后明确要求“不要再问了，每次直接修复到可以 run”，授权继续必要的仅收尾恢复。通过正式 `execution.revise` 将 maxRuns 4 → 5、预算 revision 2 → 3，其余额度、截止时间与累计计数不变。

- 正式 `retry-final` 创建 Run `fe3cdc1e-510d-4fe9-835e-1adb9318ba90`，历史 Run 指向上一次失败的仅收尾 Run，保留完整恢复链。
- 新 Run 首先被旧收尾隔离资源阻塞。进一步定位到停止校验只支持一层历史 Run，遗漏“第二次收尾 → 第一次收尾 → 原编码 Run”的根编码证据。
- 停止校验改为有界追溯完整历史链：逐层核对项目、Feature、Batch、终态及循环引用，并检查所有祖先 Run 的自动修复停止记录；缺失或未知停止仍拒绝。没有通过修改生产 SQLite 或删除租约绕过校验。
- 新增连续两次仅收尾的真实装配回归：先复现 `finalization_recovery_stop_unconfirmed`，修复后通过；覆盖未知停止拒绝、租约精确释放、历史 Task/Attempt 保留及零模型调用。类型检查、构建入口冒烟与 diff 检查通过。
- 重启最新构建后，启动恢复释放已确认停止的旧资源，同一新 Run 自动继续，无需再创建 Run。
- 2026-11-14 09:36:18（北京时间），Run 正式 `succeeded / feature_finalized`，Feature 为 `completed`、delivery 为 `succeeded`。
- `p01-f07-t001`、`p01-f07-t002` 的重验及 `p01-composition` 均为 passed。检查批次沿用历史 Attempt 身份，当前收尾 Run 拥有最终交付记录。
- Git 收尾返回 `no_change`，已有提交 `f8a48c1a9a48947c3ebb88690a4c89ca02a9c4cb` 保留；当前 Run 的 Feature 级 `git_pushes` 记录为 succeeded，分支 `feat/p01/f07-f07`。
- 本次收尾没有 Attempt、没有 Session/Runtime 启动；Batch attemptsCreated=4、runtimeStarts=5 均未增加。旧收尾活动隔离资源已清空，F07 worktree 干净。
- F08/F09 继续保持 paused；本轮未启动它们，未合并 main。ShipLoop 源码修复尚未提交或 push。

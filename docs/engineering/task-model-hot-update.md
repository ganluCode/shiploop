# Task 边界模型热更新

项目配置同步后，正在执行的 Task 保持认领时的模型。下一 Task 按最新 modelMap 和复杂度解析主模型、凭据引用、备用模型及降级政策，不需要结束 Batch 或重新规划。

- project_default/global_default 的 Task 跟随最新有效配置；task_edit/user_override 的显式覆盖仍优先。可通过正式 strategy reapply 将未执行任务恢复为默认配置来源。
- Batch 保留范围、计划、检查、预算等授权身份和创建时记录；不把历史快照当作下一 Task 必须使用的模型。
- 准备输入时选择完整模型条目，避免把旧 provider 的凭据或备用模型拼进新配置。Task 的执行次数、时间上限不会因模型切换被提高。
- 认领事务复核当前策略摘要。准备期间配置变化会拒绝旧输入，由下一次调度重新准备；认领成功后 Attempt 输入固定，Runtime 启动、备用切换、通知和复盘以该输入为准。
- 已通过任务的有效性取决于该次真实执行证据，后续修改默认模型不使已通过任务失效。
- YAML 文件必须先经 config apply 或 config watch 同步。编辑磁盘文件本身不代表 Host 的有效配置已更新。

2026-11-15 修复以双 Task、同 Batch 的真实临时 Git/SQLite 和 Fake Runtime 回归验证：第一项启动期间更新默认模型，第一项仍使用旧模型，第二项使用新模型，Batch 不变，通知分别显示实际模型。未调用真实模型验证该规则。

本次恢复现场曾错误地取消旧 Batch，因此实际继续执行需重新授权剩余任务。替代授权保留同计划、同仓库绑定和同 DAG 的旧集成目标 SHA，不把主目录的新 HEAD 混入已在开发的 Feature；旧取消事实及已完成任务均保留。

## Run 恢复与历史证据

- 暂停后恢复原 Run；同一 commandId 与请求重放原回执，恢复不新增 Run、不重置预算。
- 新授权继续同一 Feature 时，当前版本、同项目/Feature/批准计划的有效 Task 证据可以来自已经终止的旧 Run 或 Batch。原 Attempt、Session、验证批次和停止制品始终保留原始归属。
- Feature 收尾、停止确认、仅收尾重验和下游交付读取使用相同的 Task 证据来源规则。仅收尾重验按每个 Task 的原 Attempt 选择来源，不把所有 Task 强行绑定到一个 Run。
- 收尾对已经结算的历史命令只做被动停止观察；不重放终止动作，也不沿用旧终止尝试的结果。当前受控进程仍在、进程组有残留或探测失败均拒绝。
- 跨项目、计划变化、执行版本不符、活动的历史 Run、未确认停止的 Session、缺验证证据仍阻塞。历史证据可复用不等于移除安全检查。
- 正式 resume 可重新准备尚无验收证据的、因前置条件失败而 blocked 的 Feature 收尾。保留原收尾 owner、修复次数和历史；实际写入由当前租约控制。failed、reconcile_required 以及已有证据的 blocked 不自动重置，需按具体证据恢复。
- retry-final 会检查终态历史收尾遗留的独立 dispatch claim。核对同一重试链、精确 claim/slot/资源所有权、所有 Task 停止制品、验证子进程缺席、工作区 HEAD/内容一致性且无活动 writer/待定 Git 后，记录恢复制品并原子释放旧 claim/slot/资源；不会因过期就释放。
- 并发 Batch 的恢复入口目前仍要求逐个恢复 paused Run；终态 Run 不被复活，缺失收尾使用 retry-final。上述限制已保留为明确边界。

# 失败验收修复后的代码变化阻塞恢复

- 日期：2026-11-16。
- 项目：desktop-platform；F09 Run `69d52689-bc76-4ce0-85eb-6241c3908205`，Attempt `2315b891-3ca3-4912-96e6-c65760e69e62`。
- 表现：原模型与检查进程均已停止。修复隔离测试 helper 后，正式启动恢复因 `verification_code_changed` 持续隔离，无法恢复同一 pending Task。
- 原因：已有修复后重验机制只覆盖 interrupted/verifying，未覆盖 failed/non_code_failure 的 pending Task。代码摘要变化被错误地当作永久不可恢复。
- 修复：SQLite 恢复快照通过现有资格校验确认同项目、同 Feature、同执行版本、pending Task、暂停原 Run、没有更晚 Attempt，并排除未完成 Git/工作区操作；独立停止、Session、归属、工作区稳定性与制品核验继续执行。合格现场允许保留并记录 `verificationRequiresRecheck=true`。
- 边界：不复用旧通过结论，不覆盖原失败 Attempt/诊断，不创建 Runtime，不重置计数；后续由正式 resume 创建下一次尝试并重新验收。停止未知、版本过期及副作用不确定仍隔离。
- 同轮 F03：T004 本地提交成功，远端前置查询退出128。正式恢复已确认提交 `f29367681bffaa1da9ec7738fb273d6a384a0a0c` 推送成功；恢复命令 `8bed8a1f-3534-425b-b54c-b56a42ce0fa1` 的继续状态须经回执核对，不能只凭 push 成功宣称 Run 恢复。

## 验证范围

- 增加修复后摘要变化的回归，修改前实际失败；覆盖停止确认、未知停止、Task 版本过期及历史/累计计数保留。
- 类型检查、构建及构建入口冒烟通过。
- 扩展启动恢复测试有3项既有失败：`holds the claim and scan gate from Core assembly until recovery completes`、`retains the startup gate and an authoritative diagnostic when scanning rolls back`、`fails closed with a persisted diagnostic when the bounded Run census overflows`。均为 pages/bounded 扫描结果断言不符，runs 仍为空；通过临时 Vite 配置去掉本轮行为后仍同样失败。本轮不改这些扫描语义或放宽其断言。
- 生产恢复结果在正式停止协调、resume 后另行核验；禁止直接 SQL 清理、删锁或强制释放隔离。

## 正式恢复结果

- 修复后4种定向场景通过；原扩展回归的其余25项协调场景及3项 resumption 场景通过。上述3项扫描断言失败继续单独保留，不宣称扩展测试全绿。
- 已构建并在无活动 Attempt 时正式重启；Host `1730c4a6-12ea-4469-9dab-12e27e698dc0` 为 ready。
- F09 恢复诊断：隔离与 held 租约均为0，workspace=retained，resume 可执行；原失败 Attempt 与历史检查保留。
- F03 沿用原 commandId 正式 resume 后启动 T006，Session `b4128e6c-e4f4-462d-b41e-5e8227860459`，2026-11-16 05:08:23 +08:00 实际 started/running，进度3/6。
- F09 通过 commandId `46b73815-ae3f-43bb-8f3b-c382ddab8146` 正式 resume，T003 第2次 Attempt 的 Session `3f28194d-d948-488c-a239-8d00125314e5`，2026-11-16 05:08:53 +08:00 实际 started/running，进度2/8。
- 未创建额外 Run，未扩大预算、切换模型或重跑已完成 Task；后续验收与交付仍由原流程完成。

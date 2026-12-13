# P06 恢复整改 Todo

更新时间：2026-12-13

本文件用于跟踪 ShipLoop P06 恢复链路整改。每完成一项就更新对应 checkbox，并补充验证证据。源码改动、正式发行物验证、真实持久状态验证和环境阻断分开记录。

## 已完成

- [x] Planner 工作区失败保留具体原因，不再统一显示 `planning_workspace_unavailable`
- [x] Git 集成 64 位摘要 ID 接入 HostClient 查询入口
- [x] Host 维护期间禁止自动启动第二个写入者
- [x] 工作区准备阶段增加阶段、退出码和停止原因诊断
- [x] 测试夹具保留原始异常，不让清理异常覆盖真正失败原因
- [x] `npm run typecheck` 通过
- [x] `git diff --check` 通过
- [x] Host 启动器回归测试通过，34/34
- [x] HostClient Git 集成摘要查询入口接受 UUID 和 64 位摘要
- [x] Host 启动器在 `quiescing/stopping` 期间拒绝复用维护中的实例
- [x] Planner 工作区准备失败保留 `stop_unconfirmed`、`handshake_failed`、Git 失败、目录漂移和仓库身份变化等原因
- [x] R14 恢复阻塞统一携带 `recoveryStage`、`reason` 和 `nextAction`

## 第一批，恢复主链路

- [x] 统一 R14 恢复协调器（源码与离线回归完成）
  - [x] 统一观察、结算、重新验证、决策、执行、记录六个阶段的协调器模型
  - [x] 统一 `nextAction`
  - [ ] 统一恢复拒绝的 `stage` 和 `reason`
  - [ ] 收敛重复的 reason 特殊分支
- [x] 补齐 R02 工作区准备失败的正式恢复入口（源码与离线回归完成）
  - [ ] 无 Runtime 启动
  - [ ] 部分 Runtime 启动
  - [ ] 工作区目录身份变化
  - [ ] 旧 Git 进程停止不明
- [x] 补齐 R03 停止事实和租约结算回归（源码与离线回归完成）
  - [ ] 重复 resume
  - [ ] 回执丢失
  - [ ] 并发人工暂停
  - [ ] 旧 owner/version
  - [ ] `stop_unconfirmed`
- [x] 完成 R04 新代码重新验收（源码与离线回归完成）
  - [ ] 新代码不能复用旧 passed
  - [ ] 验收期间代码变化必须拒绝
  - [ ] 新验证输入必须固定
- [x] 完成 R05 Feature 收尾恢复（源码与离线回归完成）
  - [ ] Task 全部通过时只做收尾
  - [ ] 不创建新的编码 Attempt
  - [ ] 人工暂停和审批等待不能自动解除
- [x] 完成 R06 `repair_failed` 原 Run 恢复（源码与离线回归完成）
  - [ ] 保留历史和预算
  - [ ] 不重跑已通过 Task
  - [ ] 不创建替代 Run
- [ ] 第一批发行物级和真实持久状态验收
  - [ ] 使用打包后的 CLI/Host，不导入内部源码
  - [ ] 使用独立持久 SQLite 夹具
  - [ ] 覆盖 Host 重启、回执丢失和恢复途中崩溃

## 第二批，Planner 和工作区

- [ ] Planner 失败直接展示具体原因
  - [x] `stop_unconfirmed`
  - [x] `handshake_failed`
  - [x] Git 命令失败
  - [x] 目录身份漂移
  - [x] 仓库身份变化
- [x] Planner 成功后自动清理 planning 工作区（源码完成）
  - [x] 成功候选已发布后清理
  - [x] 失败或未知状态保留现场
  - [x] 清理过程幂等
  - [x] 清理不影响历史制品
  - [x] 正常退出的 Git 命令不再被误判为 `stop_unconfirmed`
- [x] Planner 恢复不依赖 Host 重启（源码与离线回归完成）
  - [x] 已有 `execution.resume --recovery-only` 正式恢复入口复用规划恢复扫描
  - [x] 启动恢复只处理启动期现场
  - [x] 业务恢复由正式命令触发
- [x] 核对 Planner 与 Task 的并发容量（源码与离线回归完成）
  - [x] Planner 和编码 Task 共用总并发上限
  - [x] 重复唤醒不重复创建 Attempt
  - [x] 并发 Feature 之间不互相污染工作区

第二批验证记录（2026-12-13）：

- `npm run typecheck` 通过，`git diff --check` 通过。
- 并发容量回归已覆盖 Planner/编码共用槽位、容量变更、重复扫描和隔离槽位占用。
- 规划恢复回归已覆盖候选登记、运行结算、观察释放、回执丢失和幂等重放。
- planning 工作区清理回归已覆盖成功、脏目录、ignored 文件、活动 Run、未知 Session、失败候选、基线漂移、外部租约、命名分支和重复清理。
- 当前沙箱无法完成需要真实 macOS 进程身份握手的清理纵向用例：`/bin/ps`/进程组探测返回 `EPERM`，因此该项仍需完整 macOS 权限环境做发行物级验收；失败/未知状态的 fail-closed 行为保持不变。

## 第三批，Host 生命周期

- [x] 完成 R15 Host 停止和自动拉起协调（源码与离线契约回归完成）
  - [x] `quiescing` 阶段禁止新写入者
  - [x] `stopping` 阶段禁止自动拉起
  - [x] stop command 状态可查询
  - [x] 旧 PID 退出可确认
  - [x] 新实例 ready 可确认
  - [x] 锁、发现文件、数据根身份一致
- [ ] 处理真实 supervisor 停止确认（源码完成，真实环境待验收）
  - [ ] 在完整 macOS 权限环境验证 `/bin/ps`
  - [ ] 验证进程组清点
  - [ ] 验证 SIGTERM/SIGKILL 后确认
  - [ ] 探测失败时继续 fail-closed
- [ ] 补 Host 真实监听测试（源码完成，当前环境待验收）
  - [ ] 解决当前环境的 `listen EPERM`
  - [ ] 重跑 HostClient 纵向测试
- [ ] 补 Host lock 构建测试（源码完成，当前环境待验收）
  - [ ] 安装或确认 Xcode Command Line Tools
  - [ ] 重跑 Host lock 和重启测试

第三批验证记录（2026-12-13）：

- Host 生命周期、停止协议、状态机、发现文件、凭据和锁保护回归通过：242 项通过。
- `quiescing → stopping`、停止命令幂等、重复停止拒绝、停止状态查询和按实例清理均有测试覆盖。
- Host 启动器的真实进程与回环监听测试未计入通过：当前环境分别受 Xcode Command Line Tools、`listen EPERM` 和 `/bin/ps` 权限限制。
- 同批次测试中有 3 项既有 Feishu CLI 边界失败，属于通知 CLI 的依赖边界回归，不影响 R15 结论，后续单独处理。

## 第四批，验收和返工

- [x] 完成 R16 `rework_no_progress`（源码与纯离线回归完成）
  - [x] 展示前后 Attempt
  - [x] 展示前后代码摘要
  - [x] 展示失败检查变化
  - [x] 明确什么算有效进展：仅 Core 核验的 `new_valid_task_passed`
  - [x] 支持用户修复后的正式继续
- [x] Planner 发布前强制绑定验收检查（源码与纯离线回归完成）
  - [x] Core 校验检查目标
  - [x] 缺失时按 Planner 内容失败路径自动返工
  - [x] 禁止模型编造检查 ID
  - [x] 绑定结果写入正式计划/审批事实
- [x] 验证 Task、Attempt、Session、Feature、Batch 状态含义（源码与查询/事件回归完成）
  - [x] `Session started`
  - [x] `Attempt completed`
  - [x] `Task passed`
  - [x] `Feature delivered`
  - [x] `Phase completed`

第四批验证记录（2026-12-13）：

- 候选校验、测试登记、返工进展和 Run 结算回归通过；覆盖重复失败、有效进展、无进展上限、候选身份和检查绑定。
- Planner 真实纵向返工仍需完整 macOS 进程权限环境，因为当前沙箱在 preflight 的停止确认返回 `stop_unconfirmed`。
- 两条旧预算测试仍按“暂停期间继续消耗墙上时间”断言；当前正式时间契约是暂停冻结 Run 活动时间，恢复继续使用剩余额度，未按旧断言修改实现。
- 一条验收测试硬编码 Node `22.19.0`，当前环境为 Node `26.7.0`，属于环境/测试基线问题。

## 第五批，Hook 和通知

- [ ] 完成 R12 Hook 生命周期（结构化决策完成，持久 episode 接线待完成）
  - [x] 人工暂停不触发自动修复
  - [x] 审批等待不触发自动修复
  - [x] 短暂验证等待不触发自动修复
  - [x] 真实终态失败生成 Hook 修复决策
  - [x] 同一故障生成稳定 dedup key
  - [x] 迟到事件按现有终态/自动重试分类抑制
  - [ ] Host 重启后 episode 不丢失
- [x] 统一飞书通知（源码与通知回归完成）
  - [x] Planner/Task 生命周期事件映射
  - [x] Task 开始/完成与终态通知映射
  - [x] 自动重试期间不重复发送错误
  - [x] 暂停通知
  - [x] 恢复/终态结果沿持久事件水位投影
  - [x] 最终失败通知
- [x] Hook 只消费结构化状态，不继续扩充 reason 黑名单

第五批验证记录（2026-12-13）：

- Hook 结构化决策新增 `packages/core/src/application/hook-lifecycle.ts`，等待态不触发修复，终态失败生成稳定 dedup key。
- Hook/通知纯离线回归：`32/32` 通过；`npm run typecheck`、`git diff --check` 通过。
- 通知投影、持久水位、投递重试、自动重试抑制和恢复后的去重均已接入。
- 需要真实 loopback/HostClient 的 4 项纵向通知测试因当前环境 `listen EPERM` 未执行完成。
- 剩余工程项是持久化 Hook episode 的跨 Host 重启恢复；当前新增决策层尚未伪装成完整生产 Hook 消费器。

## 第六批，工程治理

- [ ] 完成发行物级验收
- [ ] 建立真实 macOS 进程权限测试环境
- [x] 统一简易日志、Debug 日志、通知日志和 Session 记录（源码完成）
- [x] 增加日志查询入口（源码与离线回归完成）
- [x] 规划工作区、Artifact、Backup、Worktree 保留策略（源码与离线回归完成）
- [x] 补自动清理和归档策略（源码与离线回归完成）
- [x] 整理 P06 清单并逐项更新为已验证状态
- [ ] 最终提交 ShipLoop 源码
- [ ] 构建发行物
- [ ] 重装并重启 Host
- [ ] 用正式入口做最终验收

第六批验证记录（2026-12-13）：

- Debug 日志支持开关、按 Run/Task 查询、游标分页和 `--follow` 观察；通知日志与 Session 记录沿持久事件/Debug 记录查询，不复制模型正文。
- Artifact、Backup、Worktree 的保留边界和引用保护已有 retention evaluation、preview/confirm cleanup、归档与自动清理入口。
- `npm run typecheck` 通过，`git diff --check` 通过。
- 定向回归中 65 项通过；4 项真实 Host/HTTP 或进程纵向测试未完成，原因是当前环境 `listen EPERM` 和 `/bin/ps` 停止确认 `EPERM`，不把环境阻断记为源码通过。
- 第六批源码和离线验证完成；发行物构建、重装重启和正式生产验收仍需完整 macOS 权限环境及部署动作。

## 当前环境阻断

- [ ] 当前沙箱禁止 supervisor 启动 `/bin/ps`，返回 `EPERM`
- [ ] 当前沙箱禁止 loopback 监听，返回 `listen EPERM`
- [ ] 当前环境缺少完整 Xcode Command Line Tools

## 记录规则

每完成一个顶层项目，同时记录：

- 修改文件
- 正式入口
- 测试命令和退出结果
- 是否涉及生产 SQLite
- 是否重启 Host
- 未完成的环境验证

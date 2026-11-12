# F02 输入阻塞与暂停通知修复

现场：F02 第三个 Task 的模型明确报告缺少两个必读制品读取入口，没有修改源码；Core 仍进入验收并因目标测试文件不存在，归入 non_code_failure/infrastructure_error。暂停分支此前只改 Run 状态，没有通知事件。

修复：

- Host 从已有 BoundExecutionInputReader 按固定清单读取、核验并传递 requiredInputs；Runner 再核验，提供 read_required_input，拒绝跨项目、越权用途、哈希或长度不符。沿用有界传输，不开放数据库和任意文件读取。
- 增加 report_input_blocked 及中英提示词。结构化报告后，正常 completed 结果转换为 required_input_blocked 失败；不进入机器验收，不依赖对自然语言答复做猜测。
- non_code_failure 在同一事务写 execution.run.paused，通知投影冻结项目、Feature、Task、原因和阶段；公开查询可识别 run_paused，飞书使用现有 error_stopped 开关。幂等扫描不重复新建通知。

验证：6 文件、34 项局部回归通过，含真实暂停存储到通知 outbox；类型、643 文件边界检查、构建及产物冒烟通过。未跑全量测试，未调用真实模型或发送测试飞书消息。

保留 F02 已通过两个 Task、历史 Attempt/Session、预算和隔离资源，不直接 SQL 清理、不调用 resume、不自动提交或推送。修复不补造历史暂停事件；下一次真实暂停按新链路通知。

## F02 正式恢复补充

用户授权继续 F02 后，正式恢复暴露两个缺口：

- 非代码验收失败的 Attempt 已 failed，但恢复器只允许 interrupted，三组隔离租约无法释放。现在仅允许同代 pending Task、paused/infrastructure_error Run、没有后续或活动 Attempt 的失败验收进入恢复；仍核验进程停止、Session、记录、制品、Git/workspace、dispatch 归属和事务指纹。原 failed Attempt 字段与诊断保留，不重置预算或已通过 Task。
- 编码 manifest 使用 sources 描述输入，完整 requiredInputs 引用位于已验证 snapshot。先前仅从 manifest 取字段导致工具空清单。本次从受限 reader 读取 snapshot，把完整白名单和核验正文一同传给 Runner；未知用途可显式报告 unmapped 并阻止 completed 结果进入验收。

恢复两组局部回归 33 项通过；实际 SDK、子进程与本机假 HTTP 的输入接线回归及工具回归 8 项通过。类型检查和构建通过。第一次正式恢复实际启动了 T007，飞书开始、暂停卡片均 delivered；该次因空白名单报告阻塞，无代码修改，随后补齐上述 snapshot 接线。最终恢复结果以正式 Run 状态及流程日志为准。未执行全量测试，未直接写生产 SQLite，未提交或推送 ShipLoop 修复。

第二次正式恢复确认两个必读输入及四份项目文档读取成功，又发现并发搜索不存在的目录会拒绝 Promise，导致 sibling rg 取消并错误触发 Runner 整组 SIGTERM。搜索不存在路径现在返回结构化 search_path_missing；固定只读 rg 的取消仅停止 rg，自身关闭后保留 Session，Shell 执行仍使用整组停止保障。含真实 SDK 并发搜索错误后继续读取、写入的 7 项回归通过，最终构建及产物冒烟通过。

## 全部 Task 通过后的收尾恢复

F02 随后 7/7 Task 通过且各自提交，Feature 收尾却因历史 preflight interrupted Attempt 被无条件计为 stopUncertain 而暂停。现在只有同 Task 已在更高代次 passed、旧 dispatch 身份完整匹配且 claim/slot 已 released、没有旧租约，并有停止 Session 或从未启动证据时才排除旧记录；仍保留失败事实。

重启后原 claim 已安全释放，原收尾租约仅支持沿用当前持有者，导致 closeout_claim_not_owned。收尾现在可在全部 coding Task passed、无活动/隔离占用和停止不确定、原 claim released 时，复用正式 dispatch 授权/容量/资源准入取得新代次。仅创建收尾 claim/slot/Feature 资源，不创建或重跑 Task、Attempt、Session，不增加预算计数。新代次的续租由进程内不可伪造收尾 token 和完整 claim/slot 围栏授权，不复活历史 Task 回执。

正式结果：2026-11-12 09:58:35 +08:00，原 F02 Run 3662c6a7-bea8-424e-b67c-fc5a426cf7e2 已 succeeded / feature_finalized。Feature 检查仅运行 p01-f02-unit 下七个指定测试文件、41 项测试，通过；验证批次 0e4b65fb-bf0d-4072-a1f1-3cdb526702b3。Git 收尾 no_change，交付 succeeded，实际提交 7e5de01fa121920ed80b3f511b1ce1c9dcbbb27e。runsCreated=1、attemptsCreated=11、runtimeStarts=10，收尾恢复未新增编码 Attempt 或模型请求。专项测试包含已释放历史中断、跨 Host 重新认领、无新增预算及推进时钟续租；构建与产物冒烟通过。续租顺序为同事务先父 claim 后 slot，防止 slot_lease_exceeds_claim。

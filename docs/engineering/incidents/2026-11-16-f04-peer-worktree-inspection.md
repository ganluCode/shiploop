# F04 并发工作区扫描误报

## 证据

Run `62fa1b17-f0d2-4f5f-87bf-ef22b1a94229` revision36 暂停原因为 `workspace_inspection_content_changed`。Attempt `fa2118d0-17c1-40e2-807b-c3ca82ef89b2` 模型结束退出0、Session stopped、录制完整，codeRef 和检查批次尚未创建。新文件 `src/workbench/tasks/graph/viewmodel.ts` 与对应测试保留，未直接修改生产 SQLite。

F04 于 2026-11-16T03:10:50.213Z 记录扫描异常。F11 的 Task commit `0e193b15-61d3-4039-b14b-c4560a678382` 于同一秒附近完成。历史扫描没有定位到具体比较分支，不能单靠时间认定唯一原因；离线真实 Git 回归已稳定重现缺陷。

## 根因与修复

扫描器每次观测都读取整个仓库的 refs 与全部 worktree 登记，并将它们纳入两次观测的相等判断。独立 worktree 的提交更新共享 refs 和其登记 HEAD，使稳定的当前工作区被拒绝。

继续验证完整登记列表的合法性，但稳定性比较只绑定当前 worktree 的匹配登记、HEAD、分支、索引及实际文件。refsDigest 仍保留作观察证据。当前 worktree 的真实提交、源文件变化、路径/登记损坏与停止不确定仍拒绝。

新增真实临时仓库对照：双次观测间 peer commit 成功放行；本 worktree commit 仍拒绝。相关10项定向回归及类型检查通过。正式部署与恢复结果随后记录，accepted 不作为执行成功证明。

## 部署发现的关闭恢复缺口

F11 由本轮正式暂停并 graceful 关闭。其 Task/Attempt cancelled、Session stopped、租约/dispatch 已释放，但 workspace quarantined。恢复扫描没有为这种无租约现场生成来源，导致 `occupancy_unresolved`，全局恢复门禁也阻挡已完成现场核对的 F04。

同一 Session 的 `runtime-settlement` 明确记录 `service_close`、cancel accepted、停止和清理 confirmed。Attempt diagnosticRef 则已指向另一份工作区保留证据；二者不是相同制品。此前 cancelled Runtime 资格强制要求两引用相同，遗漏正常关闭收尾。

修复仅在显式目标 resume 中收集同项目、同 Task/版本、stopped Session、无租约、隔离工作区的 cancelled Runtime；核对当前 writer/dispatch/文件/制品后，从 Session resultRef 校验完整结算身份及 service_close。原 Attempt/Session/诊断/用量不改，不把人工取消或未知停止当作关闭。定向8项回归含无租约人工取消负向对照通过，类型检查通过。

扩大扫描回归有2项既有失败：测试仍期待扫描未跟踪 node_modules，但 HEAD 已包含依赖路径排除。本次未修改该逻辑，不宣称全仓通过。

## 本轮停止时的实际状态

第二次正式部署 Host `0ddf8b3e-9ba8-4b9b-ba1e-5cb9156ef42d` 已 ready，加载扫描、Git transient retry 与关闭恢复修复。两次停止均取得 processExit confirmed / lock acquirable / discovery removed。

F04 的现场已通过正式恢复结算，workspace retained、租约0；继续命令被全局 startup_recovery 拒绝，未创建新 Session。F11 保持本轮部署产生的 user_pause，恢复仍返回 occupancy_unresolved。未修改生产 SQLite、删锁、强制释放或发起额外模型请求。

最后只读核对发现 `loadRunReceiptBacklogSources` 返回两条 F11 历史：旧 Attempt `5bb1400c-0aee-45d9-b3ee-3f8d50796bf9` 对应 T001 已 passed、execution_version=2，却仍被当成待恢复来源；当前 Attempt `d3ea76cf-1232-4a30-9e17-344fdb4c104d` 对应 T003 cancelled、execution_version=1。旧来源先触发 stale_recovery_identity，挡住当前来源结算。

当前剩余修复：积压来源应根据当前 Task/版本、workspace writer 与已核验后继完成事实过滤已被取代的旧 Attempt，保留全部历史；增加同一 Run 先有关闭历史、后继 Task 已通过、再发生新关闭的回归。没有将旧历史直接删除或伪造为已通过。按用户单次最多3轮规则，本轮停止继续修复/恢复；F04/F11 均未恢复运行。

## 用户要求继续后的历史过滤修复

恢复来源只读过滤已被成功执行取代的旧记录：旧观察停止 confirmed；当前 Task passed 且 executionVersion 更高；存在当前版本 succeeded Attempt 和 stopped Session；旧 Session stopped；无旧租约、未完成 Git/workspace 操作；当前 workspace writer 已不是旧 Attempt；原派发 claim/slot 已释放且关联完整。缺少任何条件都保留阻塞，不以 Task passed 单独推断安全。

历史 Attempt、Session、恢复事件与预算不改写；过滤仅影响本次待处理来源。Debug `resume.history.superseded` 记录旧 attemptId 和 succeeded_replacement，便于说明为何跳过。新增6项回归覆盖成功替代以及缺少成功后继、仍是 writer、停止未知、Session 活动、租约未释放时不得跳过。6项新回归及8项相关关闭恢复回归通过；类型检查、构建 smoke、链路图检查和 diff 检查通过。

## 正式部署与恢复结果

2026-11-16T04:35:18.729Z，Host `6dd3013a-5147-463b-ad3a-4968ccac18e0` ready，加载本轮修复。部署前确认无活动 Session；旧 Host 正式停止取得 processExit confirmed、lock acquirable、discovery removed。生产只读核验 F11 待恢复来源仅剩当前 T003。

首次恢复命令 `c6cd02e7-1c18-4dd4-a596-89c48744c7d0` 返回 command_expired，但正式恢复查询确认 F11 workspace retained、租约0、无待处理 Git 操作，允许 resume。未把过期响应当成已恢复。

- F11 正式恢复命令 `33900964-65b2-474c-a2e7-ff640908f059` completed，Run revision21→22；T003 第二次 Attempt `c64db8b3-43e8-4959-af85-8b1e603463e2`，Session `704ab0f9-0475-4e4a-b030-391db0adc367` 于 2026-11-16T04:40:44.257Z started，executionState=running。
- F04 正式恢复命令 `dcb7d3c5-7ac2-4e66-b254-f8bb5c54f226` resumed，Run revision36→37；未验收 Task 第二次 Attempt `8772f40b-4263-4f05-b4e1-b27a1c3023f8`，Session `9221157b-eba5-440d-997f-7aac6f04d7ee` 于 2026-11-16T04:42:01.074Z started，executionState=running。

两个新 Session 均已出现运行录制水位64。本记录确认实际执行启动，不代表 Task 或 Feature 已验收。已通过 Task 不重跑；未验收 Task 按现有恢复策略重新认领，尚未实现同 Attempt 仅补验收。未直接修改生产 SQLite、删除锁/Session/worktree、改模型或清零用量。

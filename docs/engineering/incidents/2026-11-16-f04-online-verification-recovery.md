# F04 失败验收的在线恢复接线

## 现象与证据

desktop-platform 的 P02-F04 Run `62fa1b17-f0d2-4f5f-87bf-ef22b1a94229` 因 `infrastructure_error` 暂停，留下三个隔离租约。失败 Attempt `0ef0987d-afbb-4b62-bcc6-78ca6243a6fe` 已结束且 Session stopped；此前的工程排障已核实实际检查因 VM 测试文件缺失而未执行，并补充空结果 Mock 及语义交接，未冒充 VM 已实现。

正式 recovery 没有启动恢复观察，resume 不具备可核对来源，只返回 occupancy_unresolved。并发槽位仍允许其他独立 Feature 执行，但旧实现需要 Host 启动恢复创建观察，故无法在其他 Session 活动时独立恢复 F04。

## 修正边界

- 在显式 resume 的 revision 与归属核验之后，新增只针对该 Run/Feature/Batch 内失败验证的恢复来源。必须为 paused/infrastructure_error、failed/non_code_failure/verification、当前 pending Task 同 executionVersion、没有更新 Attempt、Session stopped，并存在原 owner 的隔离租约。
- 只记录目标恢复 fence，不运行全局 dispatch fence，不改变其他 Run、Task 版本或预算。原 Attempt、Session、失败检查与诊断保持不变。
- 生产在线路径被动观察原进程及验证进程组缺席；活动或未知进程不作为可释放证据。后续继续使用既有独立协调器，核对工作区、资源组、写入者、录制、制品、Git 与检查身份，并由事务指纹和停止令牌精确释放原占用。代码变化只表示需要重验。
- 在线恢复成功时不重跑整个启动扫描。已有补推送、仅收尾恢复也仅在启动恢复门禁仍阻塞时重评该门禁，避免把并发活动 Run 当成旧 Host 遗留现场。
- 恢复继续沿用原 Run 与 Batch；不重置预算、不新增 Run、不切换当前 Task 模型，不批准候选或人工事项。

## 离线验证

新增真实临时 SQLite/Git 回归覆盖首次在线恢复、同目标重复恢复、其他项目拒绝、停止未知拒绝、活动 Session 拒绝、Task 版本过期拒绝，以及历史/已通过 Task/预算不变；测试禁止调用全局恢复扫描。已有恢复协调、真实 Host 幂等恢复与被动进程观察作为定向回归。

部署与生产恢复结果在本次验证完成后记录，不将命令 accepted 当成 Session 已启动。

## 最终验证与生产结果

- 恢复协调、真实 Host 幂等恢复、被动进程观察：43项通过；显式启动等待边界与真实后台启动：38项通过；工作区保留模块：24项通过；包含 Host 关闭与人工取消的 Runtime/在线恢复定向14项通过。最后真实 service_close 的三项录制缺口回归2项通过。类型检查与构建 smoke 通过；未跑全仓测试。此前扩展启动恢复测试的3项已知失败见 F09 恢复 incident，本次不宣称已修。
- 当前全局命令是 `/Users/ganlu/bin/shiploop` 到本仓库 `packages/cli/dist/bin.js` 的链接，构建已更新实际安装。正式 Host graceful stop 记录进程退出、锁可获取、发现移除；没有直接 kill、删锁或修改生产 SQLite。
- 最终 Host `e8735b75-7fdd-4282-a836-a22cb8bed9df`，启动于北京时间2026-11-16 10:06:21；加载构建 `37499c08e1bf9dc8d8d78dac90e3fdf7d1bbb9fd.a318486026a42583`。
- F04：恢复命令 `1367a509-91bc-4f31-8818-fd073f739c83`，原 Run revision22→23；新 Attempt `ee8869a4-c4fa-4d1c-8026-3c68389fbc22`，Session `dc650589-8cc8-4500-af84-9ae01759daa1`，北京时间10:12:10 started，水位128、tool_started。保留之前2个已通过 Task。
- F11：受信 service_close 结算已释放全部隔离，工作区 retained。首次完整核对超过命令有效期返回 command_expired，未误称 resumed。重新读取后命令 `ee1a6f52-2163-48f2-9f0e-0c50703ca235` 正式恢复；新 Attempt `b6c250d2-29c3-4a6b-86c9-16d94fee0158`，Session `4d88c70f-50ba-4c6b-b588-57f69446c2b8`，北京时间10:12:56 started，水位64、tool_started。原 cancelled Attempt与录制缺口保留。
- F05/F06/F07/F08/F12：分别核对本轮暂停回执与正式 recovery 可恢复性后恢复原 Run，当前 queued/dependency_pending；没有重复 execution start。F01/F02/F03/F09/F10 的 succeeded 记录未重跑。有效 maxConcurrentWorks=3，已确认2个独立运行 Session，其余受真实 DAG 约束。
- 一次泛化 paused 批量恢复脚本被自动权限审核拒绝，未执行；后改为显式目标与本轮 pause 回执逐项核对，正式恢复成功。未绕过审批，未创建新 Batch/Run、未重置预算，未主动 commit/push ShipLoop 源码。

## 后续已知体验问题

启动恢复扫描仍约一分钟；完整恢复核对可能超过命令默认有效期，需查回执与当前恢复结果后再发继续命令，不能重放过期信封。此处已保留事实，尚未改成统一诊断或自动二段恢复。

## 部署过程中发现的关联缺陷

- 正式 graceful 停止确认退出和释锁后，F11 当前 Attempt 保留为 cancelled，控制结算明确 `service_close`。它的资源保留此前被另一个独立工作区的租约阻塞：retention 适配和 Workspace 底层各有一次全局 owner 检查。两处均限定为同一个规范工作区资源键，独立工作区不再互相阻塞，仍保留 writer/版本及同资源竞争核对。新增真实 SQLite/Git 回归并跑保留模块24项通过。
- 兼容历史 service_close：正式显式恢复验证同身份不可变结算、控制原因、停止证明、当前 Task 与资源归属后，允许 cancelled Task 返回 pending 开始新 Session。原 cancelled Attempt、累计预算与不完整录制不修改。人工 user_cancelled 对照回归必须拒绝。已知关闭录制缺口仅允许 recording_required、terminal_watermark_unknown、recording_failed:aborted，不由缺口本身推断已停止。
- 首次恢复扫描超过60秒，原 CLI/启动器强制回收仍在核对的启动候选。显式启动等待上限改为300000毫秒，默认15000毫秒不变；参数边界及真实 detached 启动定向38项通过。实际恢复扫描曾耗时63123毫秒，需后续单独优化；本次不跳过恢复步骤。

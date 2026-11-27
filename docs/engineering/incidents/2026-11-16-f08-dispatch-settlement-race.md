# F08 停止收尾与派发结算竞态

## 证据与根因

Run `a26af418-2c64-43ff-b1eb-c0555ad56df0` revision55 暂停原因 dispatch_lease_unverified。T005 第五次 Attempt `6b698b94-27e2-4ee5-a1da-4250d582499d` 于 2026-11-16T11:48:43.385Z 因 quota_blocked failed；Session `c973404a-514c-4af1-8f07-216a24574bbf` stopped、录制完整。结算制品 `0a0ab0a8-c3f7-47f3-9477-9262ac7892e6` 明确 stop.confirmed=true、cleanupStatus=confirmed。

生命周期先写入失败及临时隔离的工作区租约，监督器随后异步核验、备用授权/切换或保留现场。调度扫描在此中间状态调用派发结算，把 claim `97fc0cea-79e7-4a71-b1cb-96d729d1f89a`、slot `e6dd90bc-a39a-419c-a2b4-1e052d81ebbb` 隔离为 stop_unverified；隔离时间 11:48:43.488Z，尚早于工作区保留操作 11:48:43.509Z。备用切换随后因为 claim 已 quarantined 拒绝。最终现场已 retained、无 workspace leases，但派发隔离继续阻止 resume。派发 lease 当时尚未到期，不是超时失去归属。

## 修复与验证

Work consumer 跟踪本 Host 实际未完成的 Runtime completion；只在该 consumer 已写终态但监督收尾仍在进行时，延后派发结算及心跳续租决策。完成、拒绝或启动异常均清除等待标识，再按持久证据处理。不授予停止证明、不延长租约、不释放隔离资源、不作用于跨 Host 历史。未知停止、过期、旧 owner/version 仍由原有围栏拒绝。

真实 SDK 配合本机假 HTTP 429，确定性地在备用授权阶段插入 settleDispatch、heartbeat、scan：先复现 claim 被误隔离，修复后保持 held 并成功切备用。4项 Runtime 相关测试及8项派发收尾测试通过。两项旧组合测试原先被 task_check_policy_missing 挡在派发前，现显式禁用其范围以外的默认 Task verifier，恢复生命周期测试意图；生产验收门禁不改。类型检查、构建和 smoke 通过。未跑全仓测试，未发真实模型探针。

## 部署与恢复

部署前只读确认无活动模型 Session。正式 stop 命令 `5eb9037f-b7f9-42b7-a235-4043220dde92` 返回 processExit=confirmed、lock=acquirable、discovery=removed。首次 start 超过60秒预算，启动器回收候选；正式 status 确认 discovery_absent 后，使用支持的180秒预算启动。Host `ab79a75d-7045-4978-a1c8-b5606933bbf8` 于 2026-11-16T12:13:03.955Z ready。启动耗时原因尚未确认；只读采样保留于本机临时目录，不据此认定为锁损坏。

正式启动恢复核验历史 stopped/retained 证据后，F08 recovery 显示无占用、无 pending Git、resume executable。命令 `72a63a04-3a3f-45ca-9953-cd3ee12f3d84` completed，Run revision55→56。新第六次 Attempt `0680e4e2-a66a-4b89-bc39-32d732dc3d6d` 启动后再遇额度失败，系统按原授权配置自动创建备用第七次 Attempt `27eee5f8-e189-41b2-b646-e4bffc4119b7`，Session `5f3ccf68-362d-48ad-b632-55910851c280` 于 2026-11-16T12:15:33.502Z started/running，未再次出现本次派发隔离错误。未手动更换模型或增加模型探针。

已通过7个 Task、失败历史、会话、工作区和累计用量保留；未直接修改生产 SQLite 或手工释放派发槽位。该证据确认真实执行及备用切换恢复，T005 业务断言与 Feature 最终验收仍待后续流程验证。

## 最后 Task 推送恢复与 Feature 完成

随后 T005 已通过，最后一个 Task（显示 T007，检查键 p02-f08-t008）也于 2026-11-16T12:35:04.075Z 验收 passed，Attempt `5d0761d5-b41b-4448-8bba-a5d630ff4127` 本地提交 `737fdb267a4384f169444bf8139e0358022c783f` 已成功。推送前 ls-remote 退出128、stopConfirmed=true、分类仍为 git_failed，Run revision68 暂停 auto_push_remote_before_git_failed。不能把该分类直接认定为网络故障。

正式 resume 命令 `82c34bbb-ad62-47d1-a516-83c71058bea9` 先核验原验收、提交、停止和所有权，补推送 succeeded，然后 revision68→69、resumeScope=final_verification；无新增编码 Attempt/Runtime。2026-11-16T12:38:32.847Z Feature delivered，Run succeeded/feature_finalized；正式查询确认 Feature completed、delivery succeeded、9个成功 Task、无活动租约，6个失败 Attempt 历史仍保留。工作区依策略 retained/dependency_content_protected，不手工删除。

此轮没有新增源码修复或重启 Host，未擅自更换模型。最终 Feature 验收/交付已完成，不代表整个 Phase 已验收。Git 原始退出128的具体外部原因仍未确认。

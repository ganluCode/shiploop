# 已交付工作区的安全清理接口

## 问题

上一轮回收20个历史工作区后，P01仍有6个残留，Feature均completed且业务Task全部passed：F04/F05/F06/F09被后续检查政策变化阻断；F08的推送证据与最终成功收尾分属不同Run；F07被已取消并确认停止的独立集成操作误判占用。解除旧条件后，F07还因两个没有文件的空设计目录被保留。

## 修复

- 工作区清理独立于新执行授权。仅在Feature已经交付、当前业务Task全部通过、Run冻结planDigest仍一致且没有人工阻塞时，允许使用原Batch冻结的审批检查政策核对原批准。计划变更、拒绝或撤销不由该兼容路径放行。
- 推送意图可以来自先前失败/取消的Run，但必须属于同一项目、Feature和分支，现场HEAD必须匹配，且当前远端身份摘要和SHA重新核验一致。原Run和push状态不改写，新的观察保存在清理证据中。
- 独立integration只有在所属Run已取消、存在正式确认停止的Run/Batch证据、且没有未确认停止的集成进程时才不再阻塞Feature工作区清理。集成目录和历史operation仍保留，未清锁或伪造完成。
- 完整双次扫描确认没有文件、也没有排除内容的空目录树可随worktree回收。未知文件、未知忽略内容、符号链接和活动占用继续阻断。
- 实际删除复用原有fencing、Git元数据锁、停止核验、源仓库/分支前后校验和非强制git worktree remove。

## 正式接口

Core命令为workspace.cleanup；独立能力位同名；HostClient提供cleanupWorkspace：

```ts
await client.cleanupWorkspace({
  projectId,
  featureId,
  workspaceId,
  expectedWorkspaceRevision,
  commandId,
});
```

命令绑定目标及版本，不接受force或路径输入。返回completed回执中的result：featureId、workspaceId、status与reason。status为cleaned、already_cleaned或retained。completed只表示该请求得到持久结果，retained仍未删除。当前仍遵守项目workspaceCleanup启用政策。

同主体commandId绑定操作、项目、Feature、workspaceId与版本，重连时间变化不会使相同请求失效；同键不同目标拒绝。持久回执重放不重新执行，进程内并发命令合并，单工作区清理串行核验。内部cleaner输入先写恢复回执；重启后依据pending意图与实际Git/目录状态恢复删除后未提交结果的操作。手动清理纳入Host排空，停机期间拒绝新请求。

Host新增独立握手schema 7以声明清理能力；旧版5/6握手返回原能力集合，原status/stop schema 6、发现schema 1、Core应用信封schema 5均不变。新版客户端仅在服务端明确400 unsupported_schema_version时尝试已知版本6，畸形响应不触发降级或业务请求。

本轮未新增CLI别名或UI按钮；正式HostClient和通用Core命令均已接线。

## 验证

- 共享真实Git/SQLite清理器21项通过，覆盖分支/源仓库保留、未知内容和人工阻塞、幂等与恢复。
- 新增空目录先失败复现，再修正后与历史审批、恢复、命令/占用保护等7项定点回归全部通过。
- 命令与协调器快速回归16项通过；真实HostClient HTTP、旧版握手投影与清理回执重放通过。
- Host客户端、应用命令和HTTP传输109项全部通过。
- 构建与Core/Host/CLI冒烟通过；681生产源码边界检查0诊断，相关diff检查通过。
- 全仓npm test的light组2308通过、29失败（13文件），standard/heavy未运行。与本轮前已记录的文档schema、工具链/依赖、历史摘要、静态层边界及返工摘要失败一致，未宣称全仓通过；完整名称见harness报告日志。

## 部署

正式HostClient确认没有活动模型Session后，最终旧Host通过host.stop确认进程退出、锁可获取、discovery移除。停止命令30d6fe08-4da6-4904-91b3-94db28aecb79；最终Host实例f36e16bc-d17f-4daf-8b5c-3f81040acbb7于2026-11-19T14:36:19.542Z ready。

每个目标均经正式cleanupWorkspace调用，并重放相同commandId核对持久回执。首次6条回执和F07补充重试保留为独立报告；最终目录、Git登记、分支和占用结果见harness/reports/2026-11-19-worktree-interface-cleanup.md。

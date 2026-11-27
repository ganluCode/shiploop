# P03-F07 连续集成冲突恢复

## 现场

- 项目：`acd37b04-391d-45e6-8f74-c6c472087bbb`。
- 原 Run：`acdb0fd8-4db2-4464-a46c-740222608504`。
- 集成操作：`d91fbb04473a70ae80212750ab53471d18a65a2dc6ca2bf08bf2b2f399d94844`。
- 四个冻结前驱依次为 F04、F06、F03、F02；多个分支在 `AGENTS.md` 的相同位置追加不同交接记录，产生真实冲突。
- 之前已有显式 GitAgent 授权入口，但本次尚未授权，不能把重复确定性 merge 当成 GitAgent 执行。

## 修复

1. 中间合并步骤不再提前验证尚未合入的后续前驱。GitAgent 停止后，使用既有受控文件接纳流程核对 HEAD、冲突文件哈希、合并父链和路径，再继续原冻结顺序。最终仍必须执行原完整组合验证。
2. 连续前驱冲突不再一律视为旧候选重试。只有旧冲突证据哈希、原计划、历史步骤前缀和受控成功合并父链一致，且旧执行停止、派发身份已核验，才允许为下一处冲突冻结新授权。旧候选 hold、历史和预算计数保留。
3. 候选受控提交事务内的授权、候选、Feature revision 和资源读取复用当前 CommandTransaction，避免嵌套原子事务抛错后被误报为 `authorization_not_current`。真实授权或 revision 变化继续拒绝。

## 验证与恢复

- 相关五个测试文件共 92 项通过；生产边界检查通过；构建和 Host/CLI smoke 通过。
- 全仓 typecheck 仍被既有 `test/modules/scheduling/p05-5-f007-resource-query.test.ts:32` 的 `SlotRun.id` 类型错误阻塞；本轮未改该文件。
- 三次 GitAgent 执行均只修改 `AGENTS.md`，停止已确认。最后一次完整候选验证后因旧事务缺陷保留 hold，未删除或重跑该候选。
- 正式停止接口确认 process exit、lock acquirable、discovery removed 后重启。最终 Host 实例为 `8ab9b6bd-d57e-4d5f-8aa6-a56ab3cece34`。
- 正式文件接纳命令 `b31db143-ff21-4e21-985f-1d4cc5dc603d` 完成于 `2026-11-19T01:41:19.542Z`，结果 `completed/resolved`，runtimeCalled=false。客户端等待超时后查询原回执，没有重复提交。
- 原 integration operation 正式 `succeeded`；集成提交及后继执行基线：`bd1755168111b75b759f2d948bfcc65246a5b6f1`。完整验证结果引用为 `195b0b47-5e99-4e6f-a528-db12b200ed90`。
- F07 首个 Task 为“核实前置集成基线并形成双入口装配交接”；Attempt：`b6cf8c61-c292-4a81-b51b-aff08d14f503`，Session：`eec8e947-5958-4288-bf55-c77d2ef6bbaa`，实际 started 于 `2026-11-19T01:41:29.646Z`。随后录制水位从 64 推进至 192。
- 同期 Run 查询仍为 queued/resource_busy、Attempt preparing，不能据此否认已确认的真实 Session，也不能把 Session 启动当作 F07 或 P03 已验收完成。
- 未修改生产 SQLite、删除锁、修改模型、重跑已通过的 F01-F06，亦未清除旧失败和人工审批记录。

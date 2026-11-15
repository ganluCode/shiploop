# Desktop Platform P01 阶段收尾

日期：2026-11-15。状态：修复并通过正式接口完成阶段关闭。

## 原因与修复

- `execution finalize` 默认请求超时为 3600000ms，超出 HostClient 允许的 60000ms。改为 60000/120000ms 的请求/提交预算；超时仍按 commandId 查询回执。
- Batch 交付汇总直接比较当前 Run 的 workspaceBaseline；finalization-only 重试使用恢复后的工作区，导致 `target_baseline_ambiguous`。汇总现在沿原始历史链读取授权，核对项目、Batch、Feature、workKey 和 planDigest；循环、缺失或冲突保持拒绝。真实 Git HEAD、祖先与证据检查不放宽。
- 无活动 Attempt/租约的取消可直接写 stopped，但旧路径未填写停止证据。停止控制现在为该路径发布正式证据；旧 stopped/null/无证据记录可通过显式 retry_probe 补证，明确 false/已确认/uncertain 不被兼容逻辑覆盖。Phase 原有阻塞查询未修改。
- 公开停止记录缺少 CAS revision，客户端无法合法提交 retry_probe。查询增加可选 revision，新 Host 返回实际值，线校验兼容旧响应并拒绝非法版本号。

## 验证

- `npx vitest run test/modules/recovery/legacy-stop-settlement.test.ts test/modules/planning/p05-2-phase-lifecycle.test.ts test/modules/delivery/batch-target-baseline.test.ts test/modules/host/p05-9-f006-batch-delivery-host.test.ts test/modules/execution/control/p04-7-manual-stop-contract.test.ts test/modules/cli/p05-9-batch-delivery-cli.test.ts --maxWorkers=1`：6 文件 / 48 项通过。
- 原 Runtime 停止控制、Phase 生命周期与旧停止补证组合：3 文件 / 28 项通过。
- `npm run build` 与后续增量 TypeScript 构建通过。
- 扩展的 `parallel-leaf-production.test.ts` 组合长时间无结果，本次主动中止，退出 130；不计为通过。
- 正式数据仅通过公开 HostClient 复核 5 条 Batch 级、10 条 Run 级旧停止记录并发布新 evidence Artifact；没有改库或释放未知租约，核对 Run 终态未变化。
- Phase `0d3e3c4b-5bd2-42de-86ce-6bf48c373b2e`：关闭命令 `0b06b4bc-74ac-4ea0-89e8-df8ceee85905` completed，closed/revision=5。

## 自动候选与人工验收的区别

Desktop Platform 已先人工合并 main 并完成验收。修复后收尾命令 `c754a8bb-fd73-4763-9be4-33cb82c1b1a2` 正确拒绝 `target_head_drift`，没有生成或批准自动候选。没有回退 main 或用人工测试冒充候选验证。阶段依据负责人已确认的有遗留项人工验收，通过独立 phase.close 关闭。

正式 Host 经优雅停止/启动加载修复，沿用原数据根。源码工作区还有其他会话变更，本次提交仅包含本条修复，不包含其他未提交内容。

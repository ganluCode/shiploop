# Verification Rework Contracts Implementation Plan

> For agentic workers: use superpowers:executing-plans, single agent, test each task before continuing.

**Goal:** 统一检查失败诊断、代码返工计数和恢复结果口径，避免入口版本错误消耗模型返工。

**Architecture:** 扩展现有检查协议，保留成功报告与旧诊断兼容；用一处可信分类映射接入普通验收和恢复验收。入口契约测试复用已交付 F09 实现，分别验证源码与候选构建，不调用生产全局命令验收未部署功能。不新增默认无进展暂停门禁，不重置历史预算。

**Tech Stack:** TypeScript, Vitest, Node22, existing Core/Host/CLI and isolated SQLite fixtures.

## Approved Behavior

- 交付后缺少冻结测试属于代码未完成；编码前允许正常 TDD 红灯。
- 环境、协议、授权、停止不确定不计为代码失败；实际消耗和历史保留。
- Session started / Attempt completed / Task passed 分开表达；自动重试内不发送最终失败事件。
- 结构化错误不替代冻结目标、文件系统、完整输出和停止证据核验。

## Tasks

- [x] 1. 结构化检查失败协议：scoped-check 输出失败原因及目标；验证器解析并保留文本兼容。覆盖格式、伪造目标、路径、重复/冲突报告、分块输出及停止不确定。
- [x] 2. 统一失败分类：普通/恢复适配器共享映射，接入现有幂等预算结算；不凭非零退出码推断代码失败。
- [x] 3. 返工上下文与结果：冻结命令与持久报告沿用原链路，代码身份制品追加分类证据；双语返工模板与临时 Hook 区分启动、完成、验收。自动重试静默规则保留。
- [x] 4. 对象选择契约：在独立 F09 交付基线补齐源码 CLI、构建 CLI、HostClient 与直接 HTTP 矩阵，已通过。
- [x] 5. 定向测试和构建通过；诊断与部署边界见同目录实现说明。未重启 Host、未改生产元数据。

## Validation Notes

- 旧基线 25f2da96 的两项测试失败已复现；修正过时夹具的缺检查政策及手工验收与自动验证器竞争，保留原状态和预算断言。
- 主目录有另一会话的未提交修改，本修复独立保存；对象契约测试基于 F09 的 552d8db4，不能提前把该 Feature 全量合入主目录。

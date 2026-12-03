# P09-11 F-012 配置跨层场景与测试索引交接

状态：Task 局部资产已登记；Feature 门禁、Phase 集成、真实模型与负责人确认均为 not_run。

固定 requirements SHA-256：67ab94c5d0abb07c1863a717869c6fd20df3465cf9a90cf8091fab84fa915022。

## 分层验证边界

Task 局部仅检查场景组装、证据格式、实际测试索引、调用方影响和失败不误标通过。test/modules/p09/f11/t012.test.ts 是冻结入口。

Feature 门禁按 package.json 和 scripts/verify.ts 的职责执行受信测试并集、typecheck、check:boundaries 与 build；不把全仓 verify 当作 Task 局部检查。

Feature 门禁必须按受信配置执行配置解析、命令事务、协议、Task 冻结和装配五组 Task/Feature 测试并集，并执行其所需 typecheck、check:boundaries 和 build；本 Task 不运行 Feature 门禁。

Phase 集成必须使用临时 dataRoot、隔离真实 Git/SQLite、真实 loopback Host/HostClient 和受控无模型进程。正式 Host 不重装、不停止、不重启。

## Phase 必需场景

| 场景 | 状态 | 事实与证据 |
| --- | --- | --- |
| CFG-LAYERS-YAML-JSON | not_run | 三种 Runtime 的 YAML/JSON、各层覆盖设置/移除、effective 来源、持久值、命令回执、诊断只读性；SQLite 快照、HostClient 查询、回执 |
| CFG-WATCH-CAS-BARRIER | not_run | 屏障控制 watch 有效更新、坏文件、外部 CAS；后续 Task 生效、坏文件保留旧值、冲突不覆盖他人；文件摘要、revision、HostClient |
| TX-CAS-ROLLBACK-REPLAY | not_run | F-003 CAS、全局依赖漂移、事件/回执失败回滚、丢响应重放；真实 SQLite 前后值、revision、事件与回执数量、屏障就绪/放行 |
| FREEZE-SESSION-A-TASK-B | not_run | F-007 活动 Session A/后续 Task B 与准备-认领交错；请求、输入制品摘要、Attempt/Session、预算事实 |
| REJECT-PROCESS-BOUNDARY | not_run | 未知 Runtime、缺引用、认证撤销/过期、白名单外模型、非法 sandbox/命令、超时/取消、停止不确定；实际 argv/cwd/env、退出/保留证据、配置目录摘要 |
| DELIVERY-EVIDENCE-P09-13 | not_run | 受测 SHA、配置/输入摘要、Node、Runtime/provider/model、场景与证据引用；P09-13 独立执行 |

所有真实 SQLite/Git/Host/进程及跨层故障场景缺失、失败或 not_run 时，不能由 Task 局部绿灯替代，也不能宣称 Phase 已通过。

## 实际索引和调用方影响

| 层面 | 实际入口/影响文件 |
| --- | --- |
| 配置解析 | test/modules/p09/f11/t001.test.ts、test/modules/p09/f11/t002.test.ts、packages/core/src/ports/settings-schema.ts |
| 命令事务 | test/modules/p09/f11/t003.test.ts、test/modules/commands/command-settings.test.ts、packages/core/src/application/command-service.ts |
| 协议与文件 | test/modules/p09/f11/t004.test.ts、test/modules/p09/f11/t010.test.ts、packages/host/src/client/app-client.ts、packages/cli/src/app-execute.ts |
| Task 冻结与输入 | test/modules/p09/f11/t007.test.ts、test/modules/p09/f11/t008.test.ts、packages/core/src/ports/execution-input-prepare.ts |
| 装配与拒绝 | test/modules/p09/f11/t005.test.ts、test/modules/p09/f11/t006.test.ts、test/modules/p09/f11/t009.test.ts、test/modules/p09/f11/t011.test.ts |
| 基础回归 | test/modules/runtime/task-model-hot-update.test.ts、test/helpers/p02-2/index.ts、test/helpers/host/index.ts、test/helpers/p03-6/input-binding-fixture.ts、test/helpers/temp-sandbox.ts |

## 交接与执行矩阵

Node 22.19.0 的 Task 局部检查为本 Task 唯一执行层；Node 24.14.1、Node 26.7.0、macOS 矩阵的 Feature/Phase/CI 均为 not_run。本 Feature 不执行真实付费模型。真实 Codex/Claude CLI、Pi live、认证文件和 Node 22/24/26 矩阵由 P09-13 在独立授权下执行，未执行一律 not_run。负责人状态为 pending。

test/index/phases/P09/features/P09-11/f012-phase-integration.json 登记 Phase 必需入口 test/phase/p09/harness-configuration.test.ts，当前文件不存在，证据索引将其列为 absentAssets，不得伪造通过。

### P09 集成后的源码索引更新

本次仅更新受测文件的源码摘要；原 Task 局部执行记录保持历史含义，不代表当前合并结果已通过 Feature、Phase、CI 或真实模型验收。旧摘要保存在索引的 sourceInventoryHistory 中。

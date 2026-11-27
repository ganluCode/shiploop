# F08 局部测试失败被误判为基础设施错误

Run `a26af418-2c64-43ff-b1eb-c0555ad56df0` revision42，7/9 Task 已通过，T005 对应检查键 p02-f08-t007。第二次 Attempt `0b55b6fd-5627-4e5e-9f28-4ba1bb1516de` 的模型正常 completed、Session stopped、录制完整；检查批次 `ce82d417-047a-4928-827e-f720d9cc6011` 为 inconclusive，三个租约 quarantined。

检查输出制品 `af5354a2-2ba9-4f08-927e-ef5a33357455` 只有 JSON 报告临时路径及 Required local test coverage not confirmed。定点重跑确认 mock.test.ts 共42项，34通过、8失败，涉及累计顺序/重置、缓存和整体完整度。不是模型停止或缺失测试文件。

根因在 desktop-platform 的 scripts/scoped-unit-check.mjs：仅测试全部通过才输出 SHIPLOOP_NODE_CHECK_RESULT，真实断言失败时不输出协议；Core 因 invalid_result_protocol 无法归为可修复的代码失败，转 infrastructure_error。

本次仅修改 F08 worktree 的检查脚本及 tooling 回归：已收集覆盖所有确认目标、无进程/套件异常的断言失败仍输出协议，退出码保持1，并附有界失败详情。缺文件、零测试、全跳过、未知目标、异常报告和进程异常仍拒绝，不缩减测试范围、不伪造通过。新增真实失败 Vitest 夹具先红后绿，22项 tooling 回归通过；实际业务42项仍为34通过、8失败，修正后能输出 collected=true 协议和8条断言证据。未直接编辑业务 Mock 或弱化其断言。

正式 resume 命令 `f1ad7cdb-c5fb-498d-9d78-245629f29b2e` resumed，revision42→43。原 Task 新 Attempt `baa28916-fac6-4b34-ab25-495d636c7d90`、Session `5a67b9b9-33b5-4cb0-a43a-0688ecf036ce` 于 2026-11-16T11:45:44.057Z started，录制水位96。已有第三次历史 Attempt，当前为第四次；未假称仅新增第二次或清零历史。该证据确认恢复执行，8项业务失败仍待编码与正式验收解决。

未重启 Host、未更换模型、未直接写生产 SQLite、删除锁/租约/会话或重跑已通过 Task。检查脚本改动位于 F08 worktree，将由原有正式交付策略处理；未直接同步其他并发工作区。

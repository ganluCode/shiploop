# F12 启动前集成冲突与 GitAgent 重试

## 现场

- 项目：`acd37b04-391d-45e6-8f74-c6c472087bbb`，P02-F12。
- 原 Run：`2699de29-6551-4df3-9f40-db384f09aaaf`，启动前依赖集成遇到 `merge_conflict`。
- 原操作：`b90cc7dfd0c6c314451020f33db33e6ef3ecbbf82c0ed3445ab3be12bf884a6d`。
- 冲突文件：`docs/engineering/shiploop-adoption-log.md`。
- 第一次真实修复 Attempt：`c95b89a6-bd60-4680-81d7-a2cd00f780d6`。
- 模型：`wlb/gpt-6.1-sol`；真实会话返回 `Connection error.`，停止已确认，未产生候选或提交。

## 缺陷与修复

1. 公开冲突处理入口增加 `resolution.gitAgent=true`，由正式命令冻结修复范围和预算。
2. 修复消费者先准备上下文，再启动真实 GitAgent；受控提交只完成当前合并步，后续仍按原冻结 DAG 合并顺序执行并做组合验证。
3. 同 operation 的唯一授权使失败无法重试。v81 迁移保留所有授权，以新 commandId 追加修复代次；旧 commandId 仍幂等重放。
4. 重试要求旧 Attempt 失败、进程停止已确认、没有候选或持久 hold、授权范围一致，实际工作区与旧冻结检查结果一致。项目、revision/CAS、资源所有权、原预算仍重核。
5. 旧派发 claim/slot 在新授权事务中按完整身份释放；新 Attempt 追加 resume 派发代次并继续累计 Attempts/Runtime Starts，不重置预算。
6. 调度器保留修复失败的具体原因，不能把失败当作成功交接；只消费最新授权。
7. `git repairs` 查询同时覆盖启动前集成修复，不再仅显示独立修复 Run。

## 部署中发现的升级阻碍

升级前停止探针把历史验证器 PID 被无关 shell 复用判成 `process_stop_unknown`。
现场 PID `65602`：历史启动时间为 `Mon Nov 16 05:52:38 2026`，进程组 `65602`；新 shell 启动时间为 `Mon Nov 16 13:41:49 2026`，进程组 `65601`。

修正为：启动时间和进程组均不同，并且原进程组为空时，才确认是历史 PID 复用；未知探针、相同身份、相同进程组或原组有成员仍拒绝。

升级备份遇到百万级历史制品：只读统计为 1,107,908 个 ready 制品，其中 999,681 个 `workspace_evidence`，正文总计 345,642,055 字节。数据库约 705 MB；正式启动 120 秒等待不足。保留备份过程，不删除制品或手工改库。

完整备份随后明确失败于 `RangeError: Invalid string length`：完整清单的 `files/sources` 超过 V8 单字符串容量。改用分块 JSON 写入和带类型的流式 JSON 解析器读取，保持原 JSON 格式及原始字节 SHA-256；验证器和正式备份回执读取共用分块读取。没有省略制品或跳过逐文件校验。

## 验证

- 修复授权、调度、公开命令、修复步骤和迁移一致性：165 项通过。
- 升级停止探针与备份：18 项通过。
- 分块 JSON：4 项通过；正文备份/验证/恢复回归 12 项通过。
- 额外发现 `p07-3-f016-backup-restore-integration.test.ts` 的 `public-backup-restore-roundtrip` 诊断断言未通过：恢复状态仍为 blocked，但返回 `recovery_failed`，期望为 `restored_data_requires_current_facts`。此项需单独排查，不据此宣称全部备份恢复测试通过。
- 类型检查、边界检查及构建/Host/CLI smoke 通过。
- 本轮依赖准备、修复入口、授权和组合验证：77 项通过。
- 成功集成结果 wire 与 HostClient 回归：55 项通过。

## 后续运行发现与接线

- GitAgent 提示词要求的 `read_project_instructions` 原来不在工具集合中，已补只读工具；文件读取返回模型可见 SHA-256，空的可选 expectedHash 按未提供处理，非空旧哈希仍拒绝。
- Attempt 绑定的相对时间比较存在毫秒漂移误拒；保持冻结绝对截止时间检查，并由 fresh binding 唯一启动 Runtime，避免竞争双启动。未绑定且从未启动的持久 Attempt 可正式继续，已绑定但停止未知仍拒绝。
- 失败进程可能留下授权路径内的部分修改；显式新授权核对实际文件范围、HEAD、index、注册身份，保留已有内容，不要求还原业务文件。
- 最新 GitAgent Attempt `a5a83175-a844-458e-b506-6b14cc456dbd` 已在 `2026-11-16T17:31:22.872Z` 确认停止，结果 modified，仅修改冲突日志，187113 Token。原候选因集成工作区缺少 `node_modules/vitest/vitest.mjs` 验证失败并持久 hold，不是模型未修复。
- 集成验证现在在运行检查前准备依赖：仅复制 package.json 与目标锁文件逐字节一致的可信仓库/前驱 node_modules，工作区外 staging，核对授权后原子发布独立副本。本次匹配来源为 F11，未修改清单和锁文件，未共享可变软链接目录。
- held candidate 不再反复运行同一检查。已停止的 modified 修复保留现场但不阻断全局启动恢复；正式解析完成且真正建立 baseline 后，按完整身份释放旧 repair dispatch/slot。
- 成功结果新增的 integrationId、targetBaseline、planRef/resultRef 原未接入 HostClient 严格 wire 校验，导致查询 response_malformed；已补合法字段校验，未知扩展及错误哈希仍拒绝。

## 正式恢复结果（2026-11-17 北京时间）

1. 优雅停止并正式启动 Host，实例 `9f04fb1f-3c7e-4d3a-b148-fbf121c01dab`。
2. 没有重跑 GitAgent。通过正式 `git.operation.start` 的 `resolution.files`，冻结 expectedHead 和已修复文件 SHA-256，接纳现有修复。原失败检查、hold、Attempt 和 Session 全部保留。
3. 命令 `dc4c8f25-9b47-4494-9d19-5d215c5b9fb0` 返回 completed/resolved，runtimeCalled=false。
4. 合并提交 `f31342c4af56c140179a29e2df3c64dcf8734146`，原冻结四个前驱的组合检查通过，原 integration operation succeeded。没有合并 main。
5. `2026-11-16T17:56:38.943Z`，`P02-F12-T004` 实际 Session started，Attempt `7feb23f2-dc3b-4ecc-8837-08b58ee3b69c`。随后心跳显示工具活动和水位推进；这只代表编码恢复，不代表 F12 全部完成。
6. 查询 wire 补丁在上述 Session 启动后构建，仅客户端立即生效；没有再次重启活动 Host。

# F06 必读输入核验信息不可见

## 现场与根因

P02-F06 Run `4db51414-7695-42f7-9cf0-58b98ae442bd` revision27 暂停于 `category_not_switchable`。第一次 Attempt `126b29d6-65d1-48f3-9f01-64bb2499000c` 因 `quota_blocked` 失败后，自动使用已配置的备用策略创建第二次 Attempt `d17d7374-6f9f-4b0a-a1d2-5b5b73367856`。后者 Session `e28bd606-8b61-4055-a357-8ec6adee71dc` 已停止且录制完整，结算制品 `068420a0-1552-4c18-9729-66b5339f7609` 的实际失败为 `required_input_blocked`。

模型读取 requirements 正文后报告工具未返回 sha256、sizeBytes、verified，随后调用 report_input_blocked；录制消息 sequence123、125、129 保留该事实。工具实际已校验长度与哈希，但只将核验信息放在 details 中，模型可见 content 只有正文。工具描述要求核对这些字段，形成不可满足的输入要求。category_not_switchable 是该失败不允许继续备用切换的外层决策，不是供应商错误原因。

## 修复与验证

read_required_input 在模型可见 content 中增加独立 JSON 文本块，提供 purpose、artifactId、sha256、sizeBytes、verified；原文作为另一个文本块完整保留。details 继续保留供展示，文件 locator 不暴露。绑定范围、正文哈希和长度核验不变。

回归只检查模型可见 content，先复现缺失字段导致失败，再验证修复通过。相关2项回归、类型检查、构建及 smoke、diff 检查和链路图检查通过；未跑全仓测试、未发送模型探针、未手动切换模型、未直接修改生产数据库。

## 部署与恢复

构建完成时 F05 存在活动 Session，未中断该模型。进一步核对 production-pi.ts 的固定 argv 与 production-pi-runner.ts 的工具装配，确认修复模块由每个新 Runner 子进程从 dist 加载；本次不必重启 Host，构建即对后续 Session 生效。

正式 resume 命令 `053ccb95-ef90-4dd7-b7b9-31fc1d89fd59` completed，Run revision27→28。原 Task 的第三次 Attempt `2d979406-1ee0-4f49-9ba7-f40bada696a2`、Session `1a06d249-ba2c-4fe3-ade6-bdd8c2d1862a` 于 2026-11-16T07:15:58.518Z started，executionState=running、录制水位64。确认的是实际执行启动，不代表 Task 或 Feature 已验收。原成功 Task、失败 Attempt、用量与会话历史保留，未擅自切换模型。

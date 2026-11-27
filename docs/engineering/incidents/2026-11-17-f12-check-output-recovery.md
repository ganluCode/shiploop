# P02-F12 检查输出持久化失败

## 现场与证据

- Run：`2699de29-6551-4df3-9f40-db384f09aaaf`。
- T003 第二次 Attempt：`787e1d46-1f74-4a65-901d-2ab86de4835a`。
- Session 已在 `2026-11-16T20:13:05.370Z` 停止；验证批次 `3ecf754a-32bb-4249-a161-58d19b4cc2e5` 留在 running。
- 检查 `p02-f12-t008` 收集到 13 个测试，真实 exitCode=1。原始输出显示 workbench 页面接线等业务断言失败，不能当作验收成功。
- 证据 Artifact `260d4ad2-93be-4b4e-9283-dfe6fa0a5c63`，SHA-256 `d8cb4e6aa7ee2184d8eef38417a937954eaa0d7ce9e71eb34ce3e43178f6f2d1`。
- 输出 tail 长 13,391 个码点，但 `CheckResult.save` 只接受 8,192 个，复现报错字段为 outputTail。原始输出已完整发布；结果保存失败使正常失败/返工链未继续。
- debug 上下文仍带回退前 Attempt ID，实际验证批次绑定的是回退后 Attempt。不能仅凭日志上下文判断串用了旧 Attempt。

## 修复

1. 检查结果的展示摘要按持久契约去除终端控制序列和非法控制字符，按 Unicode 码点保留最后 8,192 个。完整输出 Artifact 和证据不裁剪、不改写。
2. 每项检查保存后发出结构化 `verification.check.result`，包含状态、原因、退出码、停止确认、测试数和证据引用，不复制正文。
3. 对已中断的 verification，正式显式恢复核对整组进程停止、资源归属、工作区和 Artifact 后，可将批次未完成/缺少检查结果标记为需要重新验证。保留旧批次和 Attempt，不伪造通过；其他身份、证据与停止缺口仍拒绝释放。

## 离线验证

- 修改前两项回归分别复现 outputTail 拒绝和 incomplete verification 无法恢复；原恢复套件其余 43 项通过。
- 修改后长输出/终端控制字符/完整证据、执行器契约及暂停通知共 30 项通过。
- 显式恢复未完成检查，停止确认与停止未知两项通过，旧批次和累计预算保留。
- 类型检查、677 文件边界检查、构建及 Host/CLI smoke 通过。

## 恢复

1. 已核对无活动模型，正式 stop/start 完成；新实例 `a46169bf-8cf3-4561-846d-3cf0965f6aa2`。
2. 首次 resume 命令 `44e2a926-9478-45a8-b469-c9efc1fc44e1` 完成证据核对，释放三项隔离租约并保留工作区；但后续核验超过默认 60 秒命令有效期，明确 command_expired，未完成 resume。未把 outcome_unknown 当成功。
3. 使用协议已有的五分钟 expiresAt，正式命令 `d5063d97-0d4b-4d5d-a4b8-c1dcc9d80e77` 于 `2026-11-16T20:34:16.301Z` completed/resumed。预算上限没有改变；原七个成功 Task 和未完成批次/Attempt 历史保留。
4. 首选模型报告 quota_blocked，程序按项目已有配置回退 `wlb/gpt-6.1-terra`；没有手动修改模型配置。
5. `2026-11-16T20:34:28.240Z`，T003 新 Session 实际 started，对应 Attempt `b13f7315-eb1a-4553-90ca-16199f1b6a7b`。公开 Run control 为 running，进度 7/9。此处只确认恢复执行，不代表业务失败测试已修复或 F12 已验收。

## 后续暂停：code_attempts_exhausted

- `2026-11-16T20:37:05.942Z`，Run revision=74、paused。T003 两次后续验证批次 `a55b8796-6a0a-4473-826a-dd4b135d60c5`、`4cd98f59-3194-414c-bdac-df11f94dea67` 均正常保存 failed，说明输出持久化修复已生效。
- Task code_attempts_used=3：一次旧中断尝试的 code 预占、两次已结算 code_failure。三次 rate_limited 预占均为 infrastructure，没有计入代码额度。没有重置历史或提高上限。
- 最新 Attempt `66eaf8b4-56df-417c-9da5-fe54c80aef90` 的模型明确报告缺少手工 View；其任务边界禁止代替页面模块开发。最新两个检查的代码摘要均为 `da321b45740dd1c841a49d0035509744e7620f1c8fb817e13446403488a8bddf`，测试失败并未因重试改善。
- 原始输出 `ba498126-60af-43c6-927a-eba162b0d75b` 显示 workbench-page、页面入口、事实轴、主题和导航动作等断言失败。模型会话消息 `29231bf5-6e67-4841-9786-ca6749e0a5ea` 明确记录本次未修改文件、局部检查收集 13 项、exit 1。
- 实际 `workbench-surface.tsx` 仍为组合诊断面，联合场景文件也记录 UI owner 未交付。核对 main 与 design/ui：后者无相对 main 的提交差异，未找到对应页面 View。受管 UI 制品为设计文档/视觉稿，公共设计仍将 React/Mock 原型列为待实施，不能等同于代码交付。
- PRD R-005 要求合入按 UI Contract 实现的 View 后联调，并明确 View 未交付时记录阻塞。因此此次需要先交付并正式绑定页面代码，或另行明确授权实现页面及调整计划；继续 resume 或只加代码尝试次数无法补齐此输入。本次保持暂停，未改生产元数据、未调用模型、未扩大任务边界。

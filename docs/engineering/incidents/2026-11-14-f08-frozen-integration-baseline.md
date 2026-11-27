# F08 恢复时错误依赖主目录 HEAD

## 现象与根因

F07 已交付后，通过正式 resume 恢复 F08/F09，F08 仍被 `target_head_drift` 阻塞，F09 等待 F08。Batch 授权冻结的公共基线为 `3041d9eb6256b2419126c15d41f5fca6d4d68e24`，源仓库 main 后来前进到 `73e3730`。

依赖准备错误地读取源目录当前 HEAD 并要求其等于冻结公共基线。授权并未要求源目录始终停留在该提交；F08 的实际编码起点应是其唯一前驱 F07 的正式交付提交。

## 修复与验证

- Git driver 的 `facts(commit?)` 支持读取完整不可变提交 ID，省略参数仍读取当前 HEAD；拒绝分支名与缺失提交。
- DAG 输入核验读取已授权公共基线的提交事实，不再错误依赖主目录当前 HEAD。保留授权摘要、仓库绑定、前驱交付证据与祖先关系检查。
- 未修改生产 SQLite、未移动 main、未将新 main 提交混入 Feature，也未新建或重置 Run。
- 真实临时 Git 回归先复现读取旧 SHA 却返回新 HEAD 的错误，修复后通过；既有 Git driver 7 项回归、类型检查、构建与生产入口冒烟通过。未跑全量测试。

## 实际恢复

- F08 Run：`38b4996f-1e5a-482e-a7fe-b14d06fc0314`，正式 resume command `dfe018cb-2bc0-4c76-ab1f-c4989d0236f6`。
- F09 Run：`3b533648-7c73-4b1b-a9d7-7f603cf940c3`，正式 resume command `2dda6d72-77c3-442a-8c88-743b6261e4dd`。
- F08 冻结执行基线及 worktree 的 baseCommit 均已核对为 F07 交付 SHA `f8a48c1a9a48947c3ebb88690a4c89ca02a9c4cb`，不是 main。
- 2026-11-14 09:55:40（北京时间），F08 首个 Task Session started；Attempt `d8908e97-595c-4a1d-a452-01d0d1efe40a`。F09 继续按 DAG 等待 F08。
- 启动不代表验收完成。后续执行及验收结果以正式控制查询和 Batch 日志为准。
- 本轮修复已构建并重启生效，ShipLoop 源码尚未提交或 push。

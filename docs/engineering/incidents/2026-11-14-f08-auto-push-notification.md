# F08 Task 推送确认异常及暂停通知缺失

## 现场

2026-11-14 10:29:52（Asia/Shanghai），desktop-platform 的 F08 Run
`38b4996f-1e5a-482e-a7fe-b14d06fc0314` 暂停，reason 为
`auto_push_failed_or_unknown`。F09 Run `3b533648-7c73-4b1b-a9d7-7f603cf940c3`
仍为 queued / dependency_pending。Host PID 3157 正常 ready。

F08 已通过 2/9 Task。当前第三个执行的 Task（显示编码 T009）对应 Attempt
`85083181-1aff-4e08-9271-463ec79612fe`，Runtime 于 10:29:17 停止，局部检查
于 10:29:20 passed，受控本地提交于 10:29:32 succeeded。不要把第三个执行的
Task 与显示编码 T003 混为一谈。

推送意图 `5b73c8a1-f994-4d26-873d-22f3a4d18b58:push` 状态 unknown，提交
`c69999af761af739229dcd829633e2c300014cb4`。本轮只读 `git ls-remote` 已核对
远端 `refs/heads/feat/p01/f08-f08` 为同一 SHA；本地提交没有丢失，远端已包含它。

## 原因和证据边界

1. `sqlite/auto-push.ts` 对读远端、推送、确认读取的异常统一 catch，丢弃具体阶段、
   Git 原因和退出码；没有在已停止的推送报错后只读核对远端，回执异常可直接阻塞收尾。
   历史异常原文没有保存，无法进一步确认当时属于超时、连接还是其他 Git 异常。
   当前远端一致不能证明当时每个命令都成功。
2. Runtime 正常结束会将 Run 暂存为 paused / verification_not_assembled，随后自动验收。
   `work-execution.ts` 在验收/提交/推送异常后仅调用 `recordRunReason`，没有追加
   `execution.run.paused`。事件日志最后停在 git.operation.settled，因而没有暂停
   通知可投影；此前飞书 Task 通知仍有 delivered 回执，不能归因为机器人全局不可用。
3. Attempt 留在 verifying，三条工作租约继续持有，心跳仍显示 verification / session=stopped。
   心跳存在不代表模型仍在工作，也不能据此强制释放资源。

## 修复

- 自动推送先读到相同远端 SHA 时直接确认；推送或后置读取抛出确认停止的 Git 异常时，
  仅追加一次只读远端观察。每次读写均重核授权，SHA 完全一致才写 succeeded。
  不重复 push，不强推；停止未确认、授权失效或远端不同仍保持 unknown。
- 异常保留安全阶段、原因、退出码、停止确认。Task 暂停 reason 编码为
  `auto_push_<remote_before|push|remote_after>_<cause>`；未知异常保持通用码，
  不保存任意 stderr、URL 或异常正文。
- 验收异常按原 Attempt owner / Host / executionVersion 和 Run revision 核验，
  同事务记录暂停原因与暂停事件。重复处理不重复事件，用户 pause/cancel 或新 owner
  不被迟到异常覆盖；Task、预算、已通过结果和占用不作伪造或释放。
- 同步 `docs/engineering/run-flow/flow-data.js` 推送判断。

## 验证与部署边界

定向无 LLM 回归覆盖真实临时 bare Git 远端、回执丢失、确认读取失败、SHA 不匹配、
授权撤回、停止未确认、暂停事件幂等和通知投影，以及原生产验收链与飞书卡片。

按用户要求，未对生产 Run 发起 resume、重验、push、SQL 修改或 Host 重启。
代码构建不等于运行中的 Host 已加载新代码；历史 unknown、verifying Attempt 和占用
保持原样，之后需经正式恢复/收尾入口核对处理。

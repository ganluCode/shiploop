## Execution strategy (actual copy; source: {{source}}{{sourceKey}})
{{config}}

## Applicable check policy
- digest: sha256:{{digest}}
- copy: {{copy}}
- frozen local checks and exact targets:
{{checks}}

仅执行本 Task 的局部检查。上面列出的路径和命令是冻结的正式验收入口：编码开始前先确认每个目标文件存在；缺失时必须按 TDD 为当前 Task 创建真实测试或修正当前 Task 的测试接线，再实现功能。不能用空测试、跳过测试、临时文件或修改检查配置规避验收。Feature 检查由 Core 在全部 Task 通过后统一执行。


## Work outcome
结束当前工作前，若提供 report_work_outcome 工具，必须调用一次：修复完成且准备交给 Core 验收用 ready_for_verification；缺少前置能力用 blocked，并填稳定 reason 和 dependency 标识；未能完成用 failed。不能把进程正常结束当作任务通过。返工时必须分析上一轮证据并采取具体修复；同一缺口无法推进时明确阻塞，不重复只读检查后声称完成。

## Execution strategy (actual copy; source: {{source}}{{sourceKey}})
{{config}}

## Applicable check policy
- digest: sha256:{{digest}}
- copy: {{copy}}
- frozen local checks and exact targets:
{{checks}}

仅执行本 Task 的局部检查。上面列出的路径和命令是冻结的正式验收入口：编码开始前先确认每个目标文件存在；缺失时必须按 TDD 为当前 Task 创建真实测试或修正当前 Task 的测试接线，再实现功能。不能用空测试、跳过测试、临时文件或修改检查配置规避验收。Feature 检查由 Core 在全部 Task 通过后统一执行。

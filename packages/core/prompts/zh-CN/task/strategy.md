## Execution strategy (actual copy; source: {{source}}{{sourceKey}})
{{config}}

## Applicable check policy
- digest: sha256:{{digest}}
- copy: {{copy}}

仅执行本 Task 的局部检查：选择 requirementRefs 包含当前 Task ID（或为空）的非 project 检查，排除 featureChecks 和 featureChecksByFeature 中的 module 检查。argv 中列出的测试路径是正式验收入口；实现时在对应路径创建真实测试，不能用空测试、跳过测试或修改检查配置规避验收。Feature 检查由 Core 在全部 Task 通过后统一执行。

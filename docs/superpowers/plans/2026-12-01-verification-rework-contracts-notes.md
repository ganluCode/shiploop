# 检查诊断与返工契约实现说明

## 检查结果协议

成功报告仍使用 SHIPLOOP_NODE_CHECK_RESULT。失败使用独立的 SHIPLOOP_NODE_CHECK_DIAGNOSTIC 行，包含 schemaVersion=1、protocol=shiploop.node-check-diagnostic、checkKey、code、target。支持 required_test_missing、invalid_test_target、test_target_outside_workspace、test_runner_unavailable、test_report_unavailable。

诊断不是验收结论。验证器还核对冻结检查键、退出码、信号、完整输出和工作区实际文件；缺失目标必须出现在冻结 argv 中，路径合法且不能穿过符号链接。错误格式、冲突诊断、成功/失败混报均不授予通过。分块 JSON 在完整行或输出结束后解析。旧英文缺失测试诊断仅作兼容回退。

## 失败分类和计数

| 受信结果 | 分类 | 处理 |
| --- | --- | --- |
| failed/check_failed，且正整数 testCount | code | 原有代码返工预算结算 |
| 已独立确认的 required_test_missing | required_test_missing | 交付未完成，原有代码返工预算结算 |
| 工具缺失、进程启动权限错误 | environment | 非代码失败，保留原因和实际用量 |
| 非法目标、越界目标、环境配置缺失 | configuration | 非代码失败，先修正入口或配置 |
| 无报告、无收集数量、损坏协议 | protocol | 不伪造业务失败或通过 |
| 超时、不完整记录、其他不确定性 | timeout/recording/unknown | 非代码失败，保留恢复安全条件 |

普通验收和恢复验收使用同一个 classifyCheckFailures。Attempt 预算仍由现有事务结算，不新增重试计数器，不重置历史。workspace-code-identity 制品追加 assessment（verification 阶段、分类、原因、逐检查失败类型）；这是观察证据，不宣称状态结算成功。

不增加“编码前测试必须存在/通过”的门禁。编码前缺少未来测试是正常 TDD 起点，交付后仍缺冻结测试才是代码未完成。环境/协议错误不立即进入完整模型返工；恢复先修入口，再用已有冻结命令最小复现。

## 模型与恢复报告

中英文返工模板要求先读上一次失败证据并运行最小失败检查；验收未部署功能时用当前 worktree 的源码或构建，不能使用旧全局 CLI 作为新功能验证对象。Session started 仅表示模型开始；Attempt completed 仅表示执行结束；只有正式 Task passed 才表示验收通过。现有通知投影边界和额度内重试静默机制不变，并补回归。

临时 Hook 提示同步以上口径，不修改监听队列或重试过滤；监听进程未重载，Host 未重启。提示词是模型执行约束，不能据此声称所有模型今后都不会重复分析；本轮不增加默认无进展暂停门禁。

## 对象配置契约与版本

项目/Phase/Feature/Task 对象入口已经在 F09 交付版本 552d8db4 实现；契约矩阵在其独立工作树补齐，覆盖源码与构建 CLI JSON、HostClient、直接 HTTP、缺失 ID、跨项目、冲突、重复和未知参数。主目录的旧项目级接口不复制该 Feature 实现。

## 部署边界

本轮只做代码、隔离测试与构建，不修改生产 SQLite，不恢复 Run，不调用真实模型，不重装或重启。主目录出现其他会话未提交改动，因此本轮修复以独立提交交付；合入时应保留主目录并行改动，特别是 missing-scoped-test-rework.test.ts 的重叠修改。

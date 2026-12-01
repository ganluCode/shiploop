# P09-5 进程适配器与验收交接（未完成）

Core 的可信装配选项 `commandProcessBackend` 接受 `native` 或 `execa`，不指定时使用 `native`。Host 的 `productionPiOptions` 也接受同一选择，默认 `native`；切回原生应在可信装配时显式指定，不能对不确定的执行自动重试。选择不来自任务输入或模型输出。Core 声明 Execa `9.6.0`，Node 范围为 `^22.19.0 || ^24.14.1 || ^26.7.0`。Execa 是进程执行库，不提供 OS 沙箱。

调用链包括 Core workspace、基线与恢复的 `CommandProcessPort`，以及 Host production-pi 的受监督 Runner；Git/worktree 和检查通过装配的 Port 执行。`ENOENT` 分类为 `missing_command`，`EACCES`/`EPERM` 为 `permission_denied`，其他启动错误为 `spawn_failed`。输出通过现有有界流和收集器处理，溢出、丢弃计数和脱敏证据仍须检查。取消或进程退出不等于停止确认：身份或进程组清点无法确认时保留 `uncertain` 和资源占用，不向未知进程发信号。

## 证据来源与待执行范围

- Task：`test/modules/p09/f05/t001.test.ts` 至 `t008.test.ts` 为已存在的局部入口；`t009.test.ts` 登记兼容矩阵、构建产物选择和范围索引。Task 结果不代替真实资源验证。
- Feature：由受信配置确认 Task 测试并集，去重；此处不假定配置已经确认或运行。
- F-007 Phase：`test/modules/runtime/p04-7-process-fault-matrix.test.ts`、`test/modules/runtime/supervised-command-process.test.ts` 和 `test/modules/runtime/supervised-process-stopping.test.ts` 提供双后端树停止、监督和清理场景。握手、完整 Port 对照、输出和冻结监督者仍须按 `test/modules/p09/f05/README.md` 核对补齐。
- F-008 Phase：`test/modules/runtime/p09-execa-host-recovery.test.ts`、`test/helpers/process-recovery-matrix.ts` 和 `test/modules/onboarding/baseline-host-faults.test.ts`、`test/modules/onboarding/baseline-host-recovery.test.ts`、`test/modules/onboarding/baseline-execution.test.ts`、`test/modules/runtime/p04-8-recovery-recording-fault-matrix.test.ts` 登记正常、重启、未知身份、授权及输出证据。测试 Host 必须使用临时 dataRoot。

Task 单元索引位于 `test/index/phases/P09/features/P09-5/tasks/`，F-007/F-008 Phase 集成索引分别为 `f007-phase-integration.json` 和 `f008-phase-integration.json`；各索引只引用当前 worktree 中实际存在的测试文件，并使用对应 `schema_version`。Feature 并集、Feature 配置确认和 Phase 真实资源矩阵是三个独立范围。

Phase 与 CI 真实兼容矩阵当前均为 `not_run`。每个组合分别记录 macOS 版本、受测 SHA、实际范围、状态、日志及清理结果；缺失或未执行保持 `not_run`。`.github/workflows/node-compatibility.yml` 在 macOS `macos-15` 上声明 Node `22.19.0`、`24.14.1`、`26.7.0`，每个版本运行 `npm run build`（其中包含 `scripts/smoke-built-entries.ts` 的编译后 `.js` 入口、监督入口、双后端模块和 Execa 依赖解析检查）及双后端代表回归；固定 Node 22.19.0 的本地包工具链再运行 `npm run pack:local` 与 `npm run verify:artifacts`。工作流配置不是本次运行证据，CI 未运行时仍为 `not_run`。

| Node | 后端 | macOS | 受测 SHA | 范围 | 状态 | 清理结果 |
| --- | --- | --- | --- | --- | --- | --- |
| 22.19.0 | native | not_run | not_run | CI/Phase | not_run | not_run |
| 22.19.0 | execa | not_run | not_run | CI/Phase | not_run | not_run |
| 24.14.1 | native | not_run | not_run | CI/Phase | not_run | not_run |
| 24.14.1 | execa | not_run | not_run | CI/Phase | not_run | not_run |
| 26.7.0 | native | not_run | not_run | CI/Phase | not_run | not_run |
| 26.7.0 | execa | not_run | not_run | CI/Phase | not_run | not_run |

`npm run pack:local` 只在仓库声明的 Node 22.19.0/npm 10.9.3 macOS 工具链上运行；Node 24/26 的工作流证据来自各自的 `npm run build`、编译后入口冒烟和代表回归，不把固定工具链脚本冒充为其他版本的本地包结果。真实构建、打包、本地包仅依赖声明产物启动命令，以及双后端跨版本进程执行由 Feature/Phase/CI 门禁承担；同提交同范围不重复运行。未执行项保持 `not_run`，Phase 尚未完成不得宣称整个 Feature 集成验收通过。

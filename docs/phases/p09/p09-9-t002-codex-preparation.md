# F09-T002 Codex 准备转换

`createCodexPreparation` 是显式可信装配入口，只支持 F001 精确帮助核对版本 0.155.1 的新执行。不注册生产 runtime，不启动模型、工具或进程，不创建 worktree、不写全局配置或复制认证文件。

复用 P09-8 的 `createHarnessPreparation`，以当前批准请求、workspace authority、真实目录检查器、环境引用解析器和不可变输入读取器核对授权、路径身份、prompt/manifest SHA256、UTF8 字节数和限额。普通代码 dirty 不作为拒绝依据。公开 prepared 仅含引用和授权快照，正文/环境保留于私有上下文。

`command(prepared, currentRequest)` 只给可信监督启动器使用。返回绝对可执行文件、argv 数组、固定 cwd、显式环境、独立 stdin 和有限输入/输出/超时；无 shell，不从 Host 环境展开。模型通过冻结的 --model 传入，provider/模型完整策略同时进入可信原生核验绑定。无额外可写目录或任意 argv/config 通道。准备和生成启动参数前后都复核工作区、授权及环境引用。

沿用 `createNativeSecurityProjection`，强制要求版本、sandbox、命令拦截及可信 hook 能力。独立 `verifyNative` 必须核对同一可执行文件身份、版本、argv、业务身份/权限摘要、认证引用、资源集合及环境名，并证明配置/MCP/插件/规则隔离、认证来源绑定、hook 已实际加载。回显绑定只用于内存测试，不能作为生产证据。帮助参数不证明可阻断的 Core 命令授权；无法落实时必须拒绝。不得使用 full-auto、审批/sandbox 绕过参数或复制认证材料兜底。

该模块没有资源释放或清理所有权；未来启动与协议模块必须接入 P09-8 的 secure-harness/监督启动器，保留独立停止、私有资源清理和 Recorder 结算。这里只生成私有命令，不构成完整可运行 Adapter。

## 验证范围

Task 测试 `test/modules/p09/f09/t002.test.ts` 使用内存输入、目录检查器及安全能力替身，覆盖 stdin/argv、环境过滤、摘要与大小、身份/目录/符号链接漂移、失效授权、原生能力不足和异步检查后撤销。先以缺失模块红测复现，再补实现。

真实 Codex CLI/认证/配置隔离、工作树与环境可见性、原生命令 hook、进程监督与资源清理为 F009 Phase 场景，状态 **not_run**；Node 22/24/26 矩阵未在本任务全部执行。不把局部替身通过当作生产或跨层验收。

# Harness 凭据引用诊断契约

`createHarnessCredentialDiagnostics` 是可信 Host 装配注入的本地诊断端口，不建立凭据注册表、不自动发现凭据、不注册生产 Runtime。配置/effective/导出/Runtime 请求保留原不透明 credentialRef；秘密只能留在已有 Host 凭据边界。

Host 的 resolve 仅按 `{ projectId, credentialRef }` 查找已登记来源。来源必须绑定同一项目、真实 Runtime ID、provider 和完整引用。用户侧别名经可信 RuntimeRegistry 解析；Pi 沿用 pi，Codex 沿用 codex，Claude 沿用 claude-cli。Codex/Claude 别名由可信 inputAliases 显式提供，不硬编码全局厂商映射。

来源的 inspect 方法兼容既有 WorkAuthenticationSource.inspect（接收 nowUtcMs/signal，只返回状态）；Pi 可沿已批准来源封装，Codex/Claude 沿已有可信 forRequest 认证闭包提供。本接口不读取项目目录、环境变量或用户全局配置；不得在 resolve/inspect 内新增推理、登录、刷新或复制凭据。未装配来源时返回 source_missing，不能回退到 owner 或未隔离全局身份。

公开投影仅含 schemaVersion=1、稳定 state、canStart、inference=not_checked，不返回原始输入、引用、异常、文件内容或第三方错误。缺引用、无来源、绑定不匹配、缺失认证、过期、撤销、拒绝、未知和未检查分别表达；ready 只说明当前本地可信状态，不证明远端认证有效。

调用方必须在真实启动边界调用 assertReady，不能复用早先 inspect 的 ready。withHarnessCredentialGate 是显式可信装配的生命周期包装器，在 prepare 和 start 均重新核验，准备对象绑定本包装器，撤销后拒绝启动；该包装器不自动启用生产路线或替代既有 Core 权限/资源门禁。Pi 原生产 prepareAccess 仍保留其独立授权与认证核验。Phase 集成负责实际生产装配与真实隔离认证文件场景，本局部测试不声称已执行。

总诊断时间默认最多5000毫秒，超时中止 signal 并返回 not_checked。来源应遵守中止并自行释放只读句柄。此输出不是授权凭证，版本与设置schemaVersion=2、Harness方法契约版本2相互独立。

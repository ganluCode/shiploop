# 生产 Runtime 政策

所有项目政策放在 schemaVersion: 2 的 policies 下；JSON/YAML 等价，需用 config create/update 或显式 config watch 提交。不要直接修改 SQLite。

Host 停机与业务恢复分别核验：进程停止、记录收尾及失败证据落盘都确认后，历史记录不完整不应阻止 Host 退出，隔离租约仍保留。对 runtime_failed 且已停止、仅用量范围不完整的现场，execution resume 会核验精确结算制品、进程组停止、工作区归属与 CAS，再解除匹配隔离并重试未通过 Task；原 Attempt、缺口和预算累计保留，不允许续接不完整原生会话，不重跑已通过 Task。

| 段 | 主要字段 | 默认与边界 |
| --- | --- | --- |
| piAgent | transient_retry_attempts、transient_retry_backoff_base_seconds | 10 次连续重试，基数 1 秒，等待 2/3/4…秒最多 60 秒；完整响应成功重置连续计数，累计故障保留 |
| piAgent | fallback_on_connection_exhausted、fallback_on_server_exhausted、fallback_on_authentication | 默认 true，仍要求已批准 fallbacks、停止与录制完整、预算充足；Task 显式 fallbackPolicy 优先 |
| piExecution | maxRequests | 默认 256 请求；模型输入输出完全沿用 Pi Provider/Model 配置，ShipLoop 不额外截断；旧 maxInputBytes/maxOutputTokens 字段兼容读取但忽略 |
| piExecution | thinkingLevel、commandTimeoutMs、codemode | 思考档未配置时不发送思考参数，由 Provider 决定；显式 off 表示请求关闭思考；其余默认 600000 毫秒、true；high 模型档与思考档独立 |
| featureAutoFix | enabled、strategy、maxRepairs、maxTokenTotal、timeoutMs、maxTurns | 默认关闭；strategy 缺省选 high、次数缺省 3；三个预算字段可省略，省略表示不增加 Feature 专属限制，仍受父 Batch/Host/模型约束 |
| deliveryPolicy | auto_push、push_remote | 默认 false、origin；正式 commit 还需 commitMode: task_and_feature 及 confirmed gitIdentity |
| workspaceCleanup | enabled | 默认关闭；开启后成功验收、交付且 Feature push 已确认才尝试安全清理，保留本地和远端分支 |
| feishu | enabled、notify | 默认关闭；开启后未指定事件默认全开 |

Feature 所有 Task 通过才执行已声明的 Feature 检查。失败时开启 autoFix 才调用独立修复 Runtime；每次修复停止确认后重新检查，最多三次，不重复已通过 Task、不替代人工审批、不运行全仓测试。修复轮次持久化，重启不能清零；未配置 Feature 专属预算时仍受父 Batch 剩余预算、Host 单次上限和最终截止时间约束。

auto_push 在 Task/Feature 检查与审批通过且本地 commit 成功后执行，精确 SHA 到分支、不 force。回执未知先查远端；远端地址漂移或认证失败保留本地提交并停止交付。不要为重试 push 而重跑已完成代码。Git 隔离环境不默认继承用户全局 credential helper。

临时 DNS、连接中断、超时或远端 429/500/502/503/504 最多自动重试 3 次，依次等待 1、2、4 秒，仍受现有 Git 操作预算与授权约束。每次先核对远端 SHA，已推送则直接确认；鉴权、非快进拒绝、未知错误及停止未确认不自动重试。耗尽后保留本地提交与未知交付记录，通过正式 resume 恢复，不重跑已验收 Task。Debug 事件 `git.push.retry` 记录阶段、原因、重试次数和等待时间，不记录原始 stderr 或凭据。

自动清理通过 `policies.workspaceCleanup.enabled: true` 显式开启，JSON/YAML 均支持。Feature 交付唤醒与 Host ready 后每 30 秒有界补扫共用正式非强制清理器；Host 停止时等待清理收尾。该政策独立于获批编码/提交政策摘要，不需要为清理重跑 Task。缺少确认的 Feature push、HEAD 漂移、未停止或未释放的写入者、同 worktree 占用、脏文件和受保护 ignored/目录内容均保留现场。`node_modules` 等 ignored 内容不会自动视为可丢弃。保留/清理原因记录为 `workspace.cleanup_evaluated` 事件并写入 Batch 流程日志；不 force、不删除分支，不把清理失败回写成 Feature 失败。

飞书 notify 字段：run_started、task_started、task_completed、feature_completed、rate_limited、model_fallback、error_stopped、human_blocked。未指定的事件默认开启。启动只认 Session started，不把排队、命令 accepted 或预占当成模型启动；首个 Session 合并展示 Feature 与当前 Task 开始，其后按 Task/Attempt 通知。使用持久通知队列，失败不会回滚业务；网络结果未知可能重复消息，以 delivery ID 识别。普通成功 Run 不重复发送错误通知。

## 轻量流程日志

Runtime 提供 `read_required_input`，按本次已绑定 purpose 读取必读制品，返回正文及哈希核验信息；不接受任意文件路径或未授权制品。Runner 启动前会传递并复核完整 requiredInputs，不能用其他文档替代。输入不可读时必须调用 `report_input_blocked`，该结构化标记会阻止正常完成结果进入验收，不能只在普通回复中描述阻塞。

基础设施验收失败的暂停分支与用户暂停均接入持久通知，显示任务编码、Run 原因和执行阶段；由现有 `error_stopped` 开关控制。暂停不等于 Task 永久失败，也不自动授权恢复。

Host 在 ready 后按已提交状态和索引持续生成 Batch 流程日志，只保存一份，位于 `<数据根>/logs/batches/<batchId>.log`：

```bash
tail -F "$HOME/Library/Application Support/shiploop/logs/batches/<batchId>.log"
```

同一 Batch 内跨 Feature、Run 或重试无需更换文件；新 Batch 需要更换 batchId。汇总行保留 Feature/Task 编码并附带 runId，并发执行的节点按观察顺序交错记录。升级后须重启 Host 才开始生成汇总日志，不自动回填已处理的历史节点；仅构建不会让正在运行的 Host 启用此功能。

筛选单个 Run：

```bash
tail -F "$HOME/Library/Application Support/shiploop/logs/batches/<batchId>.log" | grep --line-buffered -F 'runId=<runId>'
```

不再单独写入 Run 流程日志；已有旧文件保留，升级时沿用旧扫描游标，不重复回放历史节点。

日志记录启动/暂停/结果、检查摘要、Git 节点和活动阶段，默认两秒观察、30 秒心跳；包含 Task 编码、完成数/总数、耗时、最近活动间隔与记录水位。不复制模型回复、工具参数、命令输出或凭据；详细排查按 execution recordings/session 的正式接口定向读取。

`heldLeases` 仅说明占用记录，`liveness=unprobed` 表示没有额外探测进程存活，不能把心跳当模型持续生成或任务验收成功。每文件 4 MiB，保留 `.1`、`.2` 两个轮转副本，故使用 `tail -F`。日志故障不改变业务状态；重启从持久扫描位置继续，崩溃末批可能重复，节点带 event sequence。日志首次启用只接续当前现场，不全量回扫历史会话。

卡片与 Nezha 使用相同的宽屏分组布局和颜色：项目与任务、状态详情、Task 用量；成功绿色、失败红色、降级/人工确认橙色。Task 累计当前 Run 内该 Task 的各次尝试，显示难度、执行模型、会话耗时、输入＋输出 Token（含缓存读取和写入、单位 k）、缓存命中率和连接故障次数。缓存命中率＝累计缓存读取 Token ÷ 累计全部输入 Token（普通输入＋缓存读写），不计输出，不平均各次尝试的百分比。已包含在输入中的缓存不会重复计数。缺失值或零输入的命中率显示未知，部分数据标注已记录部分；历史通知缺少缓存字段时不会伪装为完整总量；不扫描 transcript 或把缺失指标当零。

注意实际时限取所有层最小值。Core 未配置时 Work 为60秒、工具30秒，不会因为生产 Shell 默认600秒就自动延长。Host 默认每 Session 最多256请求；模型上下文和输出能力由 Pi Provider/Model 配置决定，不施加额外输入字节、输出 Token 或估算剩余上下文的限制。Batch 有获批截止时间/启动计数，Token/费用总预算可省略；显式修复总预算不足时拒绝新请求，不通过缩短模型输出凑预算。长度截断报告 model_output_truncated，不当连接中断重试或判成功。

飞书机器人通过专用私有凭据接口管理，不写入普通项目配置、审批快照或对话：

```bash
shiploop feishu list --data-root "$DATA_ROOT" --json
shiploop feishu set --input /absolute/private/bot.json --data-root "$DATA_ROOT" --json
shiploop feishu remove --id ops --revision 1 --data-root "$DATA_ROOT" --json
```

输入 JSON 为 `{"id":"ops","expectedRevision":0,"name":"运维通知","key":"<机器人Key>","secret":"<签名密钥>"}`。Key 与完整 `webhookUrl` 二选一，凭据通过私有文件或 `--input -` 标准输入传递，不支持命令行 Key/secret 参数。创建使用 revision=0；编辑和删除先 list 读取 revision。编辑省略 secret 保留原值，null 清除签名密钥。响应只含 id、name、revision、enabled、hasWebhook、hasSecret，不返回完整或部分凭据。HostClient 同时提供 listFeishuBots/setFeishuBot/removeFeishuBot，供桌面端接入。

机器人全局管理，项目政策通过 `policies.feishu.botIds: [ops, dev]` 选择接收者；未指定沿用 `[default]`，空数组不发送。旧单机器人配置兼容为 default。每次发送读取当前私有凭据，编辑后无需重启；新接口首次安装需要重启 Host。凭据与 Provider 共用私有锁和原子写入，避免覆盖 OAuth 更新。

多个目标并行发送；同一通知首次发送冻结目标列表，已确认成功目标通过 SQLite 投递进度持久记录，失败后只重试未确认的目标。进度与最终发送回执分开，迁移87增加 destination_progress 列。关闭机器人会跳过该目标；删除仍被未完成投递引用的机器人会导致该目标失败，先移除项目选择再停用。远端已接受但响应丢失时仍可能重复，不能宣称严格 exactly-once。

私有凭据最终保存在当前 data-root 的 pi/auth.json（0600，目录0700），保留现有厂商字段。旧格式仍支持：

```json
{"feishu":{"type":"webhook","url":"https://open.feishu.cn/open-apis/bot/v2/hook/<id>","secret":"<可选签名密钥>"}}
```

不在对话中索取 Key，不读取/展示现有密钥。私有 pi/runtime.json 可配置 pi_agent、execution、notifications.feishu，变更需重启 Host；项目政策覆盖默认，私有显式数字 execution 值为不可放大的部署上限。新 Invocation 冻结配置，运行中的执行不热改。不要为了验证配置擅自发送真实模型或飞书请求。

编码工具包括文件读写/精确替换、rg 搜索、受监督 Shell 与目录规范读取；默认 Codemode 是 SDK 内置受信扩展，不需要 PI_CODEMODE 环境变量。提示优先批量独立读取/搜索，依赖命令和写操作顺序执行。Shell 在可信项目模式中不是强 OS 沙箱。模型不能自行 commit/push/改官方元数据或数据库。

仅 Core 已选定的 Skills 才加载，init 注入不等于选定；根 AGENTS.md 自动读取，编辑子目录前查询祖先规范。规划仅有读取/搜索/候选提交，不可写代码或执行 Shell；候选仍须人工审阅和正式批准。

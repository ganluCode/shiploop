/* Reviewed behavior, not a live status page. Keep stable IDs when updating a branch. */
(function () {
  const source = (path, anchor = 'export ') => ({ path, anchor });
  const app = name => source(`packages/core/src/application/${name}.ts`);
  const adapter = name => source(`packages/core/src/adapters/${name}.ts`);
  const port = name => source(`packages/core/src/ports/${name}.ts`);
  const sources = {
    cli: source('packages/cli/src/host/args.ts'), host: source('packages/host/src/runtime/host-startup.ts'),
    preview: app('execution-preview'), start: app('execution-start'), preflight: adapter('execution-preflight'),
    scheduler: app('work-scheduler'), dispatch: adapter('work-execution'), dag: app('task-dag'),
    integration: adapter('dag-integration'), integrationContext: adapter('sqlite/dag-integration-context'),
    input: app('execution-input-prepare'), workspace: app('workspace-preparation'), worktree: adapter('fs/feature-worktree-preparer'),
    runtime: app('runtime-execution'), pi: source('packages/host/src/runtime/production-pi.ts'),
    runner: source('packages/host/src/runtime/production-pi-runner.ts'),
    thinking: source('packages/host/src/runtime/production-pi-thinking.ts'),
    fallback: source('packages/host/src/runtime/production-pi-fallback.ts'), failure: port('runtime-failure'),
    verification: adapter('work-task-verification'), verifier: app('node-task-verification'),
    taskCommit: adapter('sqlite/task-commit'), commit: app('controlled-git-commit'),
    gitDriver: adapter('fs/git-commit-driver'), push: adapter('sqlite/auto-push'),
    closeout: app('feature-closeout'), closeoutContext: adapter('sqlite/feature-closeout-context'),
    closeoutStop: adapter('sqlite/feature-closeout-stop'), autoFix: app('feature-auto-fix-policy'),
    featureRepair: adapter('sqlite/feature-repair'), finalization: adapter('finalization'),
    finalizationExec: app('finalization-execution'), finalizationComplete: app('finalization-completion'),
    retryFinal: app('finalization-retry'), retryReasons: port('finalization-retry'),
    resume: app('execution-resume'), resumeReasons: port('execution-resume'), control: port('execution-control-query'),
    stop: app('execution-stop-control'), startup: app('work-startup-recovery'), process: adapter('process/command-process'),
    retentionStore: adapter('sqlite/workspace-retention'), workspaceStore: adapter('sqlite/workspace'),
    batch: adapter('batch-delivery'), batchFlow: app('batch-leaf-finalization'), batchAuto: app('batch-finalization-runtime'),
    phaseApproval: app('phase-delivery-approval'), cleanupPolicy: app('workspace-cleanup-policy'),
    cleanupRuntime: app('workspace-cleanup-runtime'), cleanupReasons: port('workspace-cleanup'),
    settings: app('effective-settings'), budget: port('execution-budget'), time: port('execution-time-limits'),
    composition: adapter('composition'), debug: adapter('fs/execution-debug'), debugContext: app('execution-debug'),
    debugCli: source('packages/cli/src/debug.ts'), audit: source('docs/testing/2026-11-11-feature-start-gates-audit.md', '## 2.'),
    taskClaim: adapter('sqlite/task-claim-store'), startupStore: adapter('sqlite/work-startup-recovery'),
    recoveryResumption: app('work-recovery-resumption'), recoveryReconciliation: app('work-recovery-reconciliation'),
    taskPushRecovery: adapter('task-push-recovery'), pendingTaskPush: adapter('sqlite/pending-task-push'),
    taskModel: app('task-runtime-strategy'), retainedTarget: adapter('sqlite/retained-integration-target'),
    taskEvidence: adapter('sqlite/task-evidence-runs'), closeoutStore: adapter('sqlite/feature-closeout-store'),
    predecessor: adapter('sqlite/delivered-predecessor'), closeoutAssembly: adapter('feature-closeout'),
    closeoutRecovery: adapter('finalization-dispatch-recovery'),
  };
  sources.resume.anchor = 'export function createExecutionResumeService';
  sources.start.anchor = 'export function createExecutionStartService';
  sources.resumeReasons.anchor = 'export const EXECUTION_RESUME_REJECTED_REASONS';
  sources.retryReasons.anchor = 'export const FINALIZATION_RETRY_REJECTED_REASONS';
  sources.control.anchor = 'export function deriveExecutionControlNextActions';
  // code, meaning, condition, resulting behavior, next action, linked view.
  const r = (code, title, when, effect, action, view = 'stop') => ({ code, title, when, effect, action, view });
  const gates = {};
  function gate(id, title, refs, inputs, pass, failures, note = '') {
    gates[id] = { id, title, refs, inputs, pass, failures, note };
  }
  gate('host-ready', 'Host、协议与本机访问可用？', ['cli', 'host', 'startup', 'debug', 'debugContext', 'debugCli'],
    ['环境：dataRoot、目录权限、writer.lock、discovery', '协议：schemaVersion、protocolVersion、认证 token', '配置：SHIPLOOP_HOST_BIND/HOST/PORT/ADDRESS/LISTEN*', '进程：Host lifecycleState、quiesce、startup recovery'],
    ['连接同一规范数据根上的 ready Host；无实例时由受控启动器启动。', '持有有效 writer fence，启动恢复没有未解决隔离；协议和认证匹配。'], [
      r('bind_address_override_rejected', '尝试覆盖监听地址', '设置不允许的 SHIPLOOP_HOST_* 监听环境变量。', 'CLI 输入拒绝，未创建 Run。', '移除监听覆盖；Host 固定 loopback。', 'entry'),
      r('host / filesystem / protocol', '发现、认证或环境不可用', '目录不可访问、锁权限失败、Host 不可达或协议不匹配。', '命令失败；不能据此断言 Host 已停或锁损坏。', '核对数据根、Host 状态及当前调用进程的目录权限。', 'entry'),
      r('startup_recovery', '旧执行尚未安全恢复', '旧进程、写入或隔离资源尚未核对。', '调度/恢复受阻，保留现场。', '进入启动恢复，核对停止和工作区证据。', 'resume'),
    ], '独立 Debug 日志通过 debug on/off 热切换，debug status 查看写入健康和活动阶段；debug logs 按 Batch/Run 查询。日志包含 gate 和原因码，可对照本字典；pending_commit 仅代表事务内观察，不证明提交成功。操作说明见 ../run-debug.md。');
  gate('authorization', '范围、计划与审批有效？', ['preview', 'start'],
    ['元数据：project/phase/feature 归属与状态', '元数据：coding Tasks、DAG、planDigest、approved 决定', '配置：检查政策摘要、权限、Runtime 策略', '命令：commandId、requestDigest、expectedRevision、previewDigest'],
    ['项目 active、Phase open，所选范围和依赖闭包合法。', '目标 Feature 当前计划已批准；重复同一 commandId/请求重放原回执。', 'start 提交时再次以当前身份、版本和摘要复核，避免预览后发生变化。'], [
      r('ownership / invalid_graph', '归属、范围或 DAG 不合法', '跨项目/Phase、空范围、自依赖、环或缺节点。', 'preview/start 拒绝，未启动模型。', '修正目标范围和正式依赖元数据。', 'entry'),
      r('approval_not_current / authorization_invalid', '计划或检查政策未获当前批准', '未批准、被拒绝，或计划/检查身份变化。', '授权拒绝。', '核对受影响计划，再经正式审批接口处理。', 'entry'),
      r('stale_revision / preview drift', '预览与提交之间发生变化', 'revision、代码、权限、输入或预算摘要不再匹配。', 'CAS/提交拒绝，保留原事实。', '重新读取和 preview；不要直接改 SQLite。', 'entry'),
      r('idempotency_key_reuse / active_run_conflict', '重复命令身份冲突或已有活动执行', '同 commandId 不同请求，或目标已有冲突 Run/Batch。', '拒绝重复执行。', '查原回执/活动 Run，使用原 Run 控制入口。', 'resume'),
    ]);
  gate('preflight', '可提前核对的执行配置齐全？', ['preflight', 'input', 'pi', 'taskCommit'],
    ['元数据：confirmed Profile、Task executionConfig、需求与文档制品引用', '配置：modelMap、provider/model 注册、私有认证存在性、检查范围、gitIdentity', '环境：Node、Pi、rg、私有目录、工作区可准备性'],
    ['所需 Runtime、工具、输入、局部检查和提交身份可用。', '静态就绪只证明配置/认证材料可解析，不证明服务端一定接受真实请求。'], [
      r('profile_not_confirmed', 'Profile 未确认', '项目 Profile 不存在、未确认或模块选择不可用。', '认领/输入准备被阻塞。', '检测、补齐并正式确认 Profile。', 'entry'),
      r('verification policy missing', 'Task / Feature 检查范围缺失', '没有 required 局部检查、检查定义不可选或消费者未装配。', '启动或后续验证拒绝；不能用空检查冒充通过。', '配置明确局部检查并确认受影响政策。', 'verification'),
      r('runtime / credentials / tools unavailable', 'Runtime、模型、认证或工具缺失', '私有 Pi 配置、白名单、credentialRef 或本地执行工具不可用。', '启动前拒绝或认领准备失败。', '核对实际生效配置和冻结 Task 策略。', 'runtime'),
      r('required_input_blocked', '制品或冻结输入不可读', 'PRD/架构/设计/Skills/失败证据缺失、归属不符、hash/version 不匹配。', '输入准备/读取失败，可能留下待恢复执行。', '核对制品索引与绑定，不改写历史快照。', 'task'),
      r('delivery policy unready', '交付身份或政策不完整', 'commitMode、已确认 gitIdentity、remote 等不满足所选政策。', '启动预检或后续提交受阻。', '正式补齐项目交付配置。', 'git'),
    ], '预检不是所有动态门禁的全集；认领、进程启动和外部调用前仍会重核。');
  gate('new-run-budget', '允许创建这些新 Run？', ['start', 'budget'],
    ['预算：maxRuns、maxTotalAttempts、maxRuntimeStarts、maxNoProgressRuns', '时间：deadlineUtcMs、runTimeLimitMs', '可选预算：maxTokenTotal、maxCostTotal 与持久用量'],
    ['新建数量在正式预算内，deadline 有效；冻结范围和预算，创建持久 Batch/Run/派发意图。', '这里只接受执行授权，不代表 Session 已启动。'], [
      r('budget_exhausted', '新建额度或截止时间不足', '新建所需名额/预算不满足，或绝对截止时间已到。', 'start 拒绝，不自动重置计数。', '通过正式预算修订或新的执行授权处理。', 'entry'),
      r('budget_usage_unconfirmed', '无法核实可选资源预算', '设置了 Token/费用约束，但当前用量链无法证明剩余额度。', '拒绝或报告预算未知，不能伪造为已消费 0。', '核对具体动作与持久用量支持情况。', 'entry'),
    ]);
  gate('dispatch-current', '当前 Run 仍获准调度？', ['dispatch', 'scheduler', 'startup'],
    ['状态：Run/Batch status、pauseRequestedAt、purpose', '元数据：派发意图、scopeFeatureIds、Feature 当前批准', '环境：Host ready、startup recovery、quiesce'],
    ['尚未终态/暂停/取消；按 planning、coding、finalization-only 分流。', '已完成成员保留作依赖证据，不重复编码。'], [
      r('run_control_blocked / execution_not_current', '暂停、取消或执行身份已变化', 'Run/Batch 状态或暂停意图不允许继续。', '等待控制收尾或停止调度；不启动新 Attempt。', '读取 control/recovery，再选择正式控制动作。', 'stop'),
      r('startup_recovery / scheduler_capability_missing', '恢复未完成或消费者未接线', '启动恢复阻塞，或所需认领/验收/交付消费者不可用。', '排队或阻塞，不等于模型运行中。', '核对装配与恢复诊断。', 'resume'),
    ]);
  gate('dependency-ready', '直接前驱已真实交付？', ['integrationContext', 'integration', 'dag'],
    ['元数据：feature_dependencies、前驱 status/deliveryStatus', '证据：前驱 Git operation、receipt、SHA/tree、verificationRefs', '授权：成员批准、仓库绑定、冻结 DAG 摘要'],
    ['每个直接前驱都有有效正式交付证据；单前驱可复用其交付 SHA，多前驱需要组合基线。'], [
      r('dependency_pending', '依赖尚未完成', '前驱仍 pending/running/paused，尚无当前有效交付。', '正常 queued，等待前驱事件或周期补扫。', '观察前驱；不要重复 start 或手改 passed。', 'scheduling'),
      r('dependency_failed / delivery_not_current', '前驱失败或交付证据失效', '前驱失败/取消，或交付/检查证据缺失、过期、不匹配。', '后继阻塞；其他独立并发 Feature 不因此被视为已停止。', '先恢复前驱或修复正式交付证据链。', 'resume'),
      r('dependency_edges_changed / approval_not_current', '依赖或成员批准漂移', '冻结依赖边、成员范围或批准摘要与当前不一致。', '拒绝准备基线。', '通过正式修订和授权处理变更。', 'entry'),
    ]);
  gate('baseline-ready', '依赖基线可固定并交接？', ['integration', 'worktree', 'workspace'],
    ['Git：授权 targetBaseline、前驱实际交付 SHA、祖先关系', '元数据：run_execution_baselines、integrationId、仓库绑定 revision', 'Git：现有 Feature 分支/HEAD、干净度、可快进状态'],
    ['单前驱满足复用条件时固定其正式交付 SHA；多前驱使用经验证的组合 SHA。', '创建/复用 worktree 时消费同一固定基线；不按 Feature 执行先后猜起点。'], [
      r('input_missing / ancestor_not_verified', '提交对象或共同祖先不可核验', '前驱提交缺失，或无法证明其与授权目标的合法关系。', '阻塞，不从任意当前 HEAD 开始。', '核对交付 SHA、仓库绑定和集成输入。', 'integration'),
      r('workspace / branch / head conflict', '分支、目录或现有 HEAD 不可安全接收', '路径被占用、已有分支分叉、脏文件或内容碰撞、工作区身份变化。', '保留现场，不 reset、不覆盖分支。', '进入工作区/停止证据诊断；必要时正式 Git 恢复。', 'task'),
      r('integration_not_verified / integration_pending', '尚无可用组合基线', '合并/验证未完成，或结果不完整。', '后继 queued/blocked，不启动其模型。', '查看组合验证或 GitAgent 授权状态。', 'integration'),
    ], 'DAG 准备已修复误读主目录当前 HEAD 的问题；公共授权基线与前驱交付 SHA 是不同身份。');
  gate('slots', '存在可用的并发槽位和资源？', ['scheduler', 'dispatch', 'integrationContext'],
    ['配置：Batch maxConcurrentFeatures、项目/全局执行上限', '元数据：claim/slot、lease state、owner/version、过期时间', '资源：Feature code、worktree writer、migration、contract、Git 公共元数据'],
    ['编码要求 DAG 就绪；不同 Feature 的 Planner 独立规划，不等待编码前驱。Planner 与编码共用项目当前 maxConcurrentWorks，编码 Batch 另受批准快照容量约束；认领时原子登记 Attempt 与资源。', '多个 Feature 可以并发；同一工作区写入和冲突资源仍串行。held/quarantined 均占槽，满额排队不创建 Attempt；释放后补扫补位，重复扫描运行中的 Planner 不重准备或改写失败原因。', '同一 Host 的 Runtime 已写入终态、但监督收尾 Promise 尚未完成时，扫描与心跳延后派发结算，显示 runtime_settlement_pending；避免把停止核验和备用切换前的临时工作区隔离当成遗留未知停止。此等待不延长租约、不释放资源；收尾完成或拒绝后重新按持久证据判断。'], [
      r('resource_busy / slot occupied', '正常占用或槽位已满', '其他合法执行占用所需资源。', 'queued 等待，不代表业务失败，也不代表所有任务没在跑。', '核对持有者与当前活跃 Attempt。', 'scheduling'),
      r('resource_quarantined / occupancy_unresolved', '隔离占用未证明停止', '租约到期、旧 writer/claim 状态未知。', '保留隔离；过期不能授权抢占。', '核对原进程与停止证据，走正式恢复。', 'resume'),
      r('budget_exhausted / stale claim', 'Attempt 额度或认领身份失效', '新 Attempt 所需预算不足，或准备后 owner/version/revision 改变。', '认领拒绝，不能重复启动模型。', '读取当前预算与 command/claim 回执。', 'resume'),
    ]);
  gate('task-ready', 'Task DAG 与冻结输入有效？', ['dag', 'input', 'dispatch', 'taskClaim', 'taskModel'],
    ['元数据：Task kind/status、dependsOn、manualBlock、executionVersion', '证据：有效 passed、上一失败 Attempt、失败制品引用', '配置：executionConfig、low/medium/high 实际策略、检查副本', '制品：requiredInputs、manifest/prompt、文档版本与 hash'],
    ['只选择 DAG 就绪的 coding Task；通过状态需要对应有效证据。', '认领前按最新配置选择默认模型和备用；显式 Task 覆盖优先。认领后将实际模型固定到 Attempt，不改变运行中的任务；返工包含对应失败证据。'], [
      r('task_strategy_changed / selected_strategy_changed', '认领前模型配置变化', '准备输入和认领之间默认模型或备用策略已更新。', '旧输入被拒，未启动模型；下次调度重新准备。', '核对最新有效配置与 Attempt 的 selectedStrategy；无需取消 Batch。', 'task'),
      r('waiting_approval / manual_block', '存在明确人工事项', 'Task/验收存在当前人工审批或手工阻断。', '等待审批；不会自动伪造人工决定。', '读取具体事项，不将计划审批与执行事项混为一谈。', 'verification'),
      r('dependency_blocked / evidence_invalid', '依赖或已通过证据不可用', '上游 Task 未通过、失败/跳过，或证据与当前身份不符。', 'Task 不认领；可能进入显式重验。', '核对依赖与证据版本。', 'verification'),
      r('required_input_blocked / preflight_failed', 'Task 输入或策略准备失败', '配置、文档、检查、副本或失败证据无法绑定。', '认领/预检失败；不能靠新 Session 绕过。', '修复绑定原因，再恢复原 Run。', 'resume'),
      r('required_inputs_changed', 'Claim 必需输入不一致', '准备快照与当前需求或声明的返工失败证据引用不一致。', '认领拒绝，不创建 Attempt 或启动模型。', '查 task.claim.error.eligibility；比对需求与 rework.failureEvidenceRefs 的制品 ID、版本和 hash，不靠重复 resume 修复。', 'task'),
    ], '返工失败证据属于必需输入：Claim 与 DAG 已通过证据判定都要纳入声明的 failureEvidenceRefs；不接受缺失需求、缺失证据或未声明额外输入。Task 已成功但后继报 dependency_failed 时，检查有效通过证据，不直接重跑成功 Task。');
  gate('worktree-ready', '受管工作区准备完成？', ['workspace', 'worktree'],
    ['Git：branchName、baseCommit、expected HEAD、repositoryBinding', '文件系统：canonicalPath、directoryIdentity、gitCommonDir、symlink', '进程/证据：workspace operation journal、旧 Git writer、占用租约'],
    ['在授权 worktree 创建或安全复用分支；固定基线、路径和身份一致。', '准备依赖和构建输出的结果可核验；不在项目主目录直接编码。'], [
      r('workspace_invalid / source_dirty', '路径、仓库或内容不满足准备条件', '目录身份变化、分支已占用、源现场脏或非安全快进。', '预检失败/阻塞，保留文件。', '核对 workspace operation 与实际 Git 状态。', 'git'),
      r('process / dependency preparation failure', 'Git 或依赖准备失败', 'Git/安装/构建进程失败、停止不确定，或依赖快照不可复用。', '不进入模型；停止未知时隔离。', '查看命令退出码、输出制品和停止证明。', 'stop'),
    ]);
  gate('runtime-ready', '允许并能够启动 Runtime？', ['runtime', 'pi', 'runner', 'thinking'],
    ['配置：runtime/provider/model、credentialRef、fallbacks、白名单', '配置：thinkingLevel、codemode、maxRequests、命令超时', '环境：Node/Pi/rg、SHIPLOOP_PI_BOOTSTRAP、认证文件与网络', '身份/预算：Session/invocation、Runtime 预占、父 deadline、权限 grants'],
    ['冻结模型/权限与实际能力匹配，认证材料可解析；预算允许真实启动。', 'thinkingLevel 未配置时不向 Provider 强加 reasoning 参数；模型输入输出能力沿用 Pi 配置。'], [
      r('configuration / authentication', '模型、认证或工具能力不满足', '模型未注册、白名单不匹配、凭据不可用、Bootstrap/工具初始化失败。', '启动拒绝或 Runtime failed，按类别记录证据。', '核对冻结策略与私有 Pi 配置，勿仅凭 ready 判断真实调用成功。', 'runtime'),
      r('budget_exhausted / timeout', 'Runtime 或时间额度不足', '父 Batch/Run deadline、Session timeout 或 Runtime 启动额度不足。', '不新增 Runtime 或受控停止。', '读取当前动作实际消费的预算维度。', 'resume'),
      r('permission / claim / input identity changed', '启动授权失效', '权限、claim、输入绑定或启动期间停止意图改变。', '拒绝启动；不能换 Session 躲过检查。', '核对控制与输入快照。', 'stop'),
    ], '普通 Task 的请求次数、工具/父层时间约束仍存在；不是“取消所有限制”。');
  gate('runtime-result', '模型与工具本次执行成功？', ['runtime', 'runner', 'fallback', 'failure'],
    ['外部：Provider HTTP/限流/认证/配额/服务端错误', '环境：网络连接、runner/子进程、Shell/rg/文件工具结果', '配置：请求重试、线性退避、已批准备用策略、maxRequests', '控制：用户 pause/cancel、Host quiesce、工具/Session 超时'],
    ['本次 Runtime 正常结束，完成消息/用量/输出制品记录；接下来还需停止确认与独立验证。', '测试失败的工具结果可以反馈模型继续修复；不把工具执行成功当 Task 通过。'], [
      r('rate_limit / transient_connection / transient_server', '可恢复的服务端或网络故障', '符合瞬态分类，当前重试或备用政策允许处理。', '先受控重试；耗尽后按冻结策略切备用或停止。', '进入路由判断；保留真实错误类别。', 'runtime'),
      r('authentication / configuration / protocol', '认证、配置或协议错误', '请求被拒、模型不可用、输出/工具协议不合法。', '按错误类型停止或进入获准降级，不能全部当限流。', '查看精确 Provider/runner 诊断。', 'runtime'),
      r('timeout / request budget / user stop', '超时、请求额度或停止意图', '工具/Session/父层到期、请求次数耗尽、收到 pause/cancel。', '受控停止并核对进程组；未知停止保留隔离。', '进入停止与结算链。', 'stop'),
      r('process / required_input_blocked', '运行器或受控输入失败', 'runner 断连/崩溃，或被要求读取未绑定输入；也应核对 read_required_input 是否把核验信息放在模型可见 content，仅 details 不可见。', '失败分类及停止证据决定能否正式恢复；category_not_switchable 可能只是外层备用决策，须读底层结算原因。', '修复根因，不把所有情况转为代码返工。', 'resume'),
    ]);
  gate('route-retry', '当前错误允许重试或降级？', ['runner', 'fallback'],
    ['配置：pi_agent.transient_retry_attempts（0–10）、backoff base、60 秒退避上限', '配置：fallback_on_connection_exhausted / server_exhausted / authentication', '冻结路由：fallbacks 顺序、fallbackPolicy、认证/能力', '预算：父 deadline、剩余请求/Runtime 额度'],
    ['仅符合当前错误类别及政策时，原模型受控重试或按顺序尝试已配置备用模型。', '路由是每个 Task 冻结的；当前 Task 使用备用不应污染后续 Task 主模型。'], [
      r('category_not_switchable / route exhausted', '错误不可降级或备用已用尽', '类别不受政策允许、没有备用、路由无合法下一项。', '本次失败进入停止/结算；不会任意换模型。', '检查精确错误及路由诊断。', 'stop'),
      r('fallback unavailable / budget exhausted', '备用不可启动', '备用未注册/无凭据或父预算不允许。', '停止，保留原调用及路由记录。', '修复配置或正式恢复预算。', 'resume'),
    ]);
  gate('stopped', '执行及子进程已确认停止？', ['process', 'stop', 'closeoutStop'],
    ['进程：持久 processIdentity、PID 出生信息、processGroup、子孙进程', '证据：Runtime settlement、Verifier/Git/repair 停止记录', '资源：workspace lease、dispatch claim/slot、owner/version'],
    ['以可信身份/进程组与持久停止证据确认，不以 UI 无输出或 PID 消失猜测。', '停止确认后才可结算资源，并依据业务结果验证、暂停、取消或恢复。'], [
      r('stop_unconfirmed / process_identity_missing', '身份或停止证据不足', '无法确认进程从未启动、已停止或子孙进程全部退出。', 'uncertain / quarantined，禁止抢占或伪造成功。', '通过受控停止核验/恢复入口补证据。', 'resume'),
      r('process_active / stop_failed', '进程仍活动或停止探测失败', '原进程组仍有成员，或 OS 权限/探测不能得出结论。', '保持占用与隔离，不自动释放。', '核对原操作和进程身份；不盲 kill。', 'stop'),
    ]);
  gate('task-verified', '独立 Task 验证通过？', ['verification', 'verifier', 'dag'],
    ['配置：冻结局部检查 checkKeys/argv/cwd/environment/timeout', '外部：测试进程退出码、shiploop.node-check 协议、收集目标', '证据：checkResult、代码摘要、Artifact、Attempt/executionVersion'],
    ['只跑对应 Task 的必需检查；结果协议、实际目标、退出码与输出证据完整且身份匹配。', '工作区双次扫描核对当前登记、HEAD、索引和文件内容；独立 worktree 的提交/refs 变化不作为当前代码漂移。', '有显式人工事项时按事项处理；无事项不额外创造人工门禁。'], [
      r('task_verification_failed', '相关代码检查失败', 'required 检查实际失败，且失败证据完整。', '依据 Task 尝试政策返工或暂停/失败；保留已通过其他 Task。', '将真实失败证据绑定到下一次获准返工。', 'task'),
      r('inconclusive / invalid_result_protocol / not_run', '结果不足以判定通过', '零测试、未运行、协议/目标不符、缺输出证据或消费者不可用。', '不能作为 passed，进入阻塞/失败及恢复路径。', '先修验证器、配置或环境，不盲目让模型改业务代码。', 'resume'),
      r('evidence_invalid / control changed', '验证期间身份或控制状态变化', '代码、政策、输入、executionVersion 或 pause/cancel 已变化。', '旧验证不能复用为当前通过。', '按正式重验或恢复入口处理。', 'resume'),
    ]);
  gate('task-rework', '允许继续当前 Task 返工？', ['dag', 'input', 'dispatch'],
    ['策略：maxCodeAttempts、maxAttemptsPerTask、恢复模式 auto/new/required', '预算：Run/Batch Attempt、Runtime、deadline', '证据：上一失败 Attempt、停止/录制完整性、失败制品、原 worktree'],
    ['仅在 Task/父层允许并且停止/输入证据齐全时创建后续 Attempt。', '保留原 Task 身份与已通过 Task；工作流 resume 不等于 SDK 原生续接。'], [
      r('attempt / no_progress / deadline budget', '返工或父预算不足', 'Task 尝试上限、无进展、Run/Batch 额度或时间不满足。', '暂停/失败；不静默重置计数。', '核对正式预算和具体失败类别。', 'resume'),
      r('rework / recording / native resume unavailable', '返工输入或续接条件不足', '失败证据/录制缺失、工作区不可信，或 required 原生续接无法兑现。', '拒绝继续，保留历史。', '修复输入与恢复能力，不能假装原生续接成功。', 'resume'),
    ]);
  gate('git-ready', '提交授权与 Git 现场一致？', ['taskCommit', 'commit', 'gitDriver'],
    ['配置：deliveryPolicy、commitMode、已确认 gitIdentity', '证据：验证 passed、codeDigest、允许文件范围、审批', 'Git：expected HEAD、index、工作区内容、pending operation、writer 停止'],
    ['Core 受控提交匹配验证后的代码与路径范围，写意图后执行。', 'no_change 可复用已核验提交，但不是跳过验证。模型不自行管理正式 Git 交付。'], [
      r('identity / authorization / content mismatch', '身份、代码或提交范围不一致', '未确认 Git 身份、HEAD 漂移、验证后内容变化或超范围文件。', '拒绝提交，不改写既有历史。', '核对提交政策、工作区和当前验证摘要。', 'git'),
      r('pending / outcome_unknown', 'Git 副作用发生但回执未知', '进程或 Host 在提交与回执之间中断。', '保留 pending，先 reconcile，不能盲目重复 commit。', '读取正式 Git 操作与真实提交事实。', 'resume'),
      r('task_commit_* / process failure', 'Git 命令或内容处理失败', 'Git/权限/索引/文件处理出错。', '任务收尾暂停/失败；不能据 Runtime completed 当交付完成。', '查看 Git 命令诊断和输出证据。', 'resume'),
    ]);
  gate('push', '所需远端推送已确认？', ['push', 'gitDriver', 'taskPushRecovery'],
    ['配置：deliveryPolicy.auto_push、push_remote', 'Git/外部：remoteIdentity、目标 branch、commit SHA、远端认证与网络', '证据：git_pushes 意图、状态和远端实际 SHA'],
    ['auto_push 未启用则跳过推送步骤，不声称已推送。', '启用时核对远端身份和目标 SHA；已匹配直接确认。推送或确认读取异常后，在进程确认停止、授权仍有效时先只读对账；临时 DNS、连接、超时及远端 429/500/502/503/504 最多重试 3 次，等待 1/2/4 秒且受现有 Git 预算约束。每次重试先核对远端 SHA，已匹配不再写入；不强推。鉴权、非快进拒绝、未知错误及停止未确认不重试。只有 SHA 完全匹配才记 succeeded。'], [
      r('auto_push_failed_or_unknown / auto_push_<stage>_<cause>', '远端操作失败或结果未知', '网络/认证/remote 失败，或推送后读取无法确认。stage 为 remote_before、push 或 remote_after；Task 暂停原因保留安全 cause，如 auto_push_push_timeout。', '本地提交仍有效；远端交付待核对。Task 验收异常原子写入 execution.run.paused，投影为流程日志与飞书暂停卡片；不会伪造 Task 失败或释放占用。', '核对 git_pushes 和远端 SHA，再经正式收尾恢复。历史通用错误码可能已丢失原始原因，不能反推为认证失败。', 'resume'),
      r('auto_push_intent_changed / remote mismatch', '远端或推送身份变化', '同一操作的 remote/分支/commit 与原意图不符。', '拒绝推送或保持未知。', '核对政策与持久意图，禁止强推掩盖。', 'git'),
    ]);
  gate('all-tasks', '全部 coding Task 有效通过？', ['dag', 'closeoutContext', 'taskEvidence', 'predecessor'],
    ['元数据：coding Task 集合、manualBlock、status、executionVersion', '证据：每个 Task 的 succeeded Attempt、验证与提交结果'],
    ['所有实际 coding Task 均有有效通过证据，进入 Feature 自动验收。', '同项目/Feature/批准计划、当前执行版本的 Task 证据可来自已终止旧 Run/Batch；原归属不改写。活动旧 Run、未停止 Session 仍拒绝。历史 planning Task 不重跑。'], [
      r('ready / dependency waiting', '仍有可执行或等待的 Task', 'Task DAG 尚未全部通过。', '回到调度/Task 执行循环。', '执行下一个就绪 Task；正常等待不要求人工修状态。', 'task'),
      r('failed / manual / invalid evidence', '存在失败、人工事项或无效证据', '尚有失败或阻断，或 passed 标记缺有效证据。', 'Feature 不交付；按具体 Task/证据恢复。', '查看对应 Task 及失败证据。', 'resume'),
    ]);
  gate('feature-verified', 'Feature 范围独立验收通过？', ['closeout', 'closeoutContext', 'verification'],
    ['配置：Feature 明确检查集合、当前批准政策', '证据：Task 通过、当前代码摘要、完整 Feature 验证结果', '状态：Run/Batch、工作区、停止/占用、人工事项'],
    ['运行明确 Feature 检查并核对证据；不静默升级到项目全量测试。'], [
      r('verification_failed', 'Feature 检查确实失败', '相关必需检查失败，存在可读取失败证据。', '进入已配置自动修复判断；不是立即人工接管。', '查看自动修复策略和剩余次数。', 'feature'),
      r('verification_outcome_unknown / evidence missing', '验收结果未知或证据缺失', '消费者异常、结果协议错误或输出/身份不足。', 'blocked / reconcile_required，不能当作可安全修代码的失败。', '先核对验证器、配置、停止和证据。', 'resume'),
    ]);
  gate('auto-fix', 'Feature 自动修复可执行？', ['autoFix', 'closeout', 'featureRepair'],
    ['配置：featureAutoFix.enabled、maxRepairs（缺省 3）、strategy（缺省 modelMap.high）', '授权/预算：父 Batch/Run、允许路径；显式 maxTokenTotal/timeoutMs/maxTurns 若有配置', '证据：失败报告、停止证明、代码/政策摘要'],
    ['启用且未耗尽次数、策略和父授权有效时，复用 Runtime 做受控修复。', '修复结束需先确认停止，再回到 Feature 验证，不直接把 Feature 标记成功。'], [
      r('disabled / repair limit exhausted', '未启用或次数耗尽', 'enabled 不是 true，或 repairCount 达到 maxRepairs。', '验收失败留存，停止自动修复。', '查看失败证据，决定人工修复或正式恢复。', 'retry-final'),
      r('feature_auto_fix_strategy_missing / preflight', '修复策略或输入不完整', '指定策略/缺省 high 不可用，或权限、输入、参数预检失败。', '修复失败/阻塞；启动前失败必须明确 adapterStarted=false。', '修复配置或接线，不伪造已执行修复。', 'resume'),
      r('repair_stop_unconfirmed / repair_outcome_unknown', '修复停止或结果未知', 'Runtime/进程未能可信结算。', 'reconcile_required，保留资源。', '进入停止核验后再恢复。', 'resume'),
    ]);
  gate('feature-approval', '当前执行人工事项已满足？', ['closeout', 'finalizationComplete', 'phaseApproval'],
    ['元数据：当前 Task/Feature 人工事项、required、planDigest、codeDigest', '证据：正式人工决定、人工报告引用'],
    ['没有显式人工事项则继续；已有事项必须匹配当前计划/代码证据。', '计划批准、执行中人工事项、Phase 最终人工验收是不同决定。'], [
      r('waiting_approval / approval_stale', '存在尚未满足的人工事项', 'required 人工审批缺失，或代码/计划变化使原决定失效。', '暂停等待，不能自动代签。', '读取具体审批事项并经正式接口决定。', 'feature'),
    ]);
  gate('integration-merge', '确定性合并成功？', ['integration', 'integrationContext', 'process'],
    ['Git：固定目标 SHA、前驱交付 SHA、固定 mergeOrder、独立 integration worktree', '资源：Git 公共元数据、workspace owner/version、停止记录', '配置：已确认 Git 身份、允许组合范围'],
    ['只合并冻结输入并核对祖先关系/实际结果；受控写入独立集成工作区。'], [
      r('merge_conflict', '真实 Git 冲突', '受控 merge 产生冲突文件。', '保留冲突现场，后继不启动。', '使用独立的 GitAgent 冲突修复授权，不沿用 Feature autoFix 授权。', 'integration'),
      r('source_dirty / input_sha_drift / process unknown', '输入、工作区或进程不可信', '分支/SHA 变化、源现场不满足保护条件、Git 进程结果未知。', '阻塞/隔离，不用强制覆盖消除。', '核对正式 intent、journal、进程和仓库状态。', 'resume'),
    ]);
  gate('integration-inputs', '固定输入与集成授权可核验？', ['integration', 'integrationContext'],
    ['授权：targetBaseline、仓库绑定、固定成员/依赖/批准', 'Git：目标提交对象、前驱交付 SHA、共同祖先', '证据：前驱检查输出、制品 hash、当前交付 receipt'],
    ['冻结目标和每个前驱提交都存在，授权/输入身份与证据一致。', '读取授权 SHA 的事实，不要求源目录当前 checkout 等于该 SHA。'], [
      r('input_missing / ancestor_not_verified', '提交或祖先关系不可核验', '提交对象缺失，或连合法共同祖先都无法证明。', '阻塞，不继续准备组合。', '核对仓库与正式交付 SHA。', 'integration'),
      r('authorization_changed / input_evidence_changed', '授权或输入证据变化', '成员批准、依赖、仓库绑定或制品摘要与冻结授权不符。', '拒绝用漂移输入生成基线。', '通过正式修订/授权处理。', 'entry'),
    ]);
  gate('single-reuse', '可直接复用单前驱交付？', ['integration'],
    ['DAG：直接前驱数量', 'Git：授权 targetBaseline 是否为该前驱交付 SHA 的祖先'],
    ['只有一个直接前驱，且其交付提交包含授权公共基线，直接固定其 SHA。'], [
      r('multiple predecessors', '需要组合多个前驱', '直接前驱数量大于 1。', '正常进入确定性组合，不是执行失败。', '创建集成工作区并合并冻结输入。', 'integration'),
      r('independently advanced predecessor', '单前驱也需要合入公共基线', '前驱不包含完整授权基线，但已证明合法共同祖先。', '进入确定性合并，再验证组合结果。', '按冻结目标与前驱交付生成组合，不改变源目录。', 'integration'),
    ]);
  gate('integration-check', '组合结果验证通过？', ['integration', 'batchFlow', 'batch'],
    ['配置：已交付前驱检查 / Phase 组合检查集合', '证据：合并 SHA/tree、逐检查结果、输出协议及引用', '元数据：输入摘要、政策、仓库/资源身份'],
    ['运行当前组合范围的真实检查，逐检查匹配自身 checkKey，再验证整体完整性。', '通过后封存结果；后继只消费固定且有证据的基线。'], [
      r('verification_failed / inconclusive', '组合验证失败或不确定', '实际检查失败、not_run、协议错误、缺证据或环境问题。', '后继保持阻塞；失败事实保留。', '核对逐检查结果，使用正式重验/修复入口。', 'integration'),
      r('integration_stop_unconfirmed / authorization_changed', '验证期间控制或停止不确定', '进程未停止，或范围/政策/身份漂移。', '隔离或拒绝发布组合基线。', '先恢复停止和资源一致性。', 'resume'),
    ]);
  gate('git-repair', '已有本次 Git 冲突修复授权？', ['integration', 'batch'],
    ['授权：source operation、冲突证据、target SHA、允许文件、CAS、资源 owner', '策略/预算：GitAgent provider/model、次数/时间/Token 子预算', '停止：旧 merge writer 已可信停止；不得与编码并发写同一目录'],
    ['持有当前授权后才执行 GitAgent；修复文件范围受控，之后正式提交并重新组合验证。'], [
      r('authorization missing / stale / scope mismatch', '没有适用授权', 'Feature 自动修复授权不等于 Git 冲突修复授权，或原授权已变化。', '冲突现场保持，不自动调用模型。', '经正式冲突授权入口核对本次范围。', 'integration'),
      r('repair failed / outside paths / stopped unknown', '修复或收尾不可确认', '模型修复失败、写出范围、预算耗尽或停止未知。', '不发布组合成果；保留证据。', '核对修复 Attempt、停止与验证。', 'resume'),
    ]);
  gate('batch-ready', 'Batch 叶子汇总可自动推进？', ['batchAuto', 'batchFlow', 'batch', 'composition'],
    ['元数据：固定 Batch 成员、依赖闭包、叶子集合、成员交付', '证据：各叶子分支实际 SHA、交付证据、覆盖所有输入', '配置：Phase 组合检查、deliveryPolicy；自动消费者已装配'],
    ['满足自动候选条件后，通过正式 batch.finalize 生成候选，集成叶子并做组合检查。', 'DAG 后继准备与 Batch 末尾叶子汇总是两个不同触发点；不用等新 Feature 才合并叶子。'], [
      r('members incomplete / active / failed', '成员尚未交付齐全', '还有 active、paused、failed 或缺当前交付的成员。', '等待或报告阻塞；不能把 Batch 已创建当完成。', '查看具体成员，不重跑已交付 Feature。', 'scheduling'),
      r('leaf coverage / evidence / policy', '叶子、证据或检查配置不完整', '叶子未覆盖所有输入，分支 SHA 改变，或缺 Phase 组合检查。', '不生成通过候选，保留原因。', '核对 Batch DAG、叶子和检查政策。', 'batch'),
    ], '当前 Batch 交付适配器仍将源目录当前 HEAD 与 targetBaseline 比较；主目录切换/前进可能触发 target_head_drift。这里标为现存风险，不混同已修复的后继 DAG 准备。');
  gate('phase-approval', 'Phase 最终人工批准有效？', ['phaseApproval', 'batch'],
    ['元数据：Phase open、全 Phase 叶子/成员、Batch succeeded', '证据：候选摘要、组合 SHA/tree、验证、预算摘要', '人工：当前候选对应正式 owner 决定'],
    ['非人工集成/组合检查先完成，再由负责人对当前候选显式批准。', '此图不代表自动合并 main；批准、发布/合入操作仍按正式命令与政策执行。'], [
      r('phase approval pending', '等待负责人验收', '机器部分就绪，但尚无当前候选的人工批准。', '自然停在 ready_for_phase_approval，不是编码错误。', '查看正式候选/报告并人工决定。', 'batch'),
      r('phase_batch_not_succeeded / approval_evidence_changed', '候选或证据已变化', 'Batch 未成功、叶子不全、工作区/验证/候选 SHA 变化。', '拒绝人工批准过期候选。', '重新核对组合和当前候选。', 'batch'),
    ]);
  const resumeFailures = [
    r('already_terminal', '目标已是终态', 'Run/Batch 已 succeeded、failed 或 cancelled。', '拒绝复活旧终态。', '缺收尾时评估 retry-final；编码重试需相应正式入口。', 'retry-final'),
    r('not_resumable', '目标不是当前可恢复状态', '仍活动/未暂停，或 Batch 存在不符合现有恢复规则的多个未结束 Run。', '拒绝恢复，不重复 start。', '读取各 Run 状态；当前并发暂停需逐 Run 恢复。', 'resume'),
    r('stale_revision', '目标版本过期', 'expectedRevision 与当前 Run/Batch 不一致。', 'CAS 拒绝。', '重新读取版本后提交；同命令重放保持原信封。', 'resume'),
    r('cancelled_not_resumable', '已有取消意图', 'Run/Batch 正在取消，不能用 resume 抵消。', '拒绝。', '等待正式停止结算，按历史结果选择后续入口。', 'stop'),
    r('recovery_unsafe', '历史恢复事实不安全', 'interrupted 或停止/写入事实尚未可靠结算。', '保留隔离。', '核对 startup recovery 和停止证据。', 'resume'),
    r('authorization_invalid', '当前计划授权无效', '项目/Phase 或当前计划/检查批准不再适用。', '拒绝继续。', '经正式修订/批准处理受影响身份。', 'entry'),
    r('resume_stale', '恢复准备已过期', '依赖、任务策略、权限、输入或摘要与恢复快照不一致。', '拒绝用旧准备提交。', '读取当前事实并重新准备恢复。', 'resume'),
    r('occupancy_unresolved', '仍有活动或隔离占用', 'Attempt、claim/slot、held/quarantined lease 尚未结算。', '禁止重复 writer。', '核对所属进程与停止/资源恢复。', 'stop'),
    r('workspace_invalid', '原工作区不可核验', '目录缺失、仓库/分支/HEAD/身份变化或检查失败。', '不能新建 Session 绕过旧现场。', '核对 workspace operation、Git 回执与实际现场。', 'task'),
    r('budget_exhausted', '适用预算耗尽', 'Attempt/Runtime/无进展、Run 时间或父 deadline 不满足。', '不重置累计计数。', '按实际动作核对并正式修订预算；恢复原 Run 不新增 maxRuns。', 'resume'),
    r('budget_usage_unconfirmed', '资源用量无法确认', 'Token/费用约束存在，但缺可核实用量。', '拒绝按未知余额继续。', '核对实际支持与持久用量。', 'resume'),
    r('evidence_invalid', '已通过 Task 证据失效', '当前代码、检查或输入与历史 passed 证据不匹配。', '不能仅信 passed 标记。', '走明确重验/修复路径，保留历史。', 'retry-final'),
    r('dependency_blocked', '编码依赖未满足', '任务依赖失败/跳过/阻断，当前不能继续。', '拒绝本次恢复准备。', '先解决对应上游和人工事项。', 'task'),
    r('startup_recovery', 'Host 启动恢复未开放', '全局恢复仍在进行或 blocked。', '不启动新的执行。', '读取具体恢复证据，不能仅看 Host ready。', 'resume'),
    r('preflight_failed', '生产离线预检失败', '模型/认证材料/工具/检查/文档等准备条件不满足。', '拒绝恢复；返回可提前检测的阻塞。', '按 preflight 详细原因处理。', 'entry'),
  ];
  gate('resume', '原 Run 可以正式恢复？', ['resume', 'resumeReasons', 'control', 'recoveryResumption', 'startup', 'startupStore', 'taskPushRecovery', 'pendingTaskPush', 'closeoutStore', 'closeoutAssembly'],
    ['命令：projectId、run/batch、expectedRevision、commandId', '元数据：控制状态、当前批准、DAG、输入/工作区身份', '证据：停止、录制、pending Git、租约/claim/slot', '预算：原累计计数、deadline 与本次动作所需维度'],
    ['正式 resume 复用原 Run，不重置预算、不新增 Run；恢复 coding / planning / final_verification / approval 中缺失阶段。', '已停止且同 Task/版本的非代码验收失败，即使尚无启动观察，也可只核对目标 Run 的隔离占用；被动确认进程缺席后验证工作区、录制及检查证据，变化代码重验，保留历史失败。在线恢复不全局 fence 其他并发 Run。', '尚无验收证据且因前置条件 blocked 的 Feature 收尾可重新准备，保留 owner 和修复计数；当前租约授予写权限。failed/reconcile_required 不盲目重置。', '事务外准备与事务内 CAS 重核均通过；resumed 只表示回到调度，不表示模型已启动。'], resumeFailures,
    '显式 resume 先核对 Run revision，再尝试恢复积压。auto_push 暂停且本地提交成功的 stopped verifying Task，在启动时保留原 executionVersion/Attempt 并隔离占用；Run 级恢复核对检查、原提交、停止及资源/dispatch 所有权后补推送。recoveryOnly=true 仅结算积压并保持暂停；普通 resume 随后才评估恢复门禁与 CAS。旧检查缺少 Node 环境身份时先重跑相同局部检查。配置同步后下一 Task 读取最新默认模型，已认领 Attempt 保持原模型，无需取消 Batch。当前稳定拒绝枚举有 15 项；control/recovery 均非完整预检。Batch 级入口当前只支持一个未结束且 paused 的 Run。');
  gate('startup-stop', '旧执行可安全结算和释放？', ['startup', 'startupStore', 'recoveryReconciliation', 'process', 'finalization', 'closeoutStop', 'closeoutRecovery', 'retentionStore', 'workspaceStore'],
    ['证据：Attempt/Session settlement、录制水位/制品、历史 Run 链', '进程：持久身份、Verifier/Git/repair 子进程', '资源：所有权、ownerVersion、revision/CAS、pending Git、worktree'],
    ['停止和工作区一致性证明齐全后，精确结算原 owner 的资源。', '独立工作区的租约不阻止本工作区保留；同一工作区竞争、writer/version 漂移仍拒绝。', 'Host graceful 关闭留下的 cancelled Attempt，只有正式 user_pause Run、同 Task/版本、stopped Session 和匹配 service_close 不可变结算核验通过，才能显式恢复到新 Session；录制中断保留，不把人工 user_cancelled 当成关闭恢复。已释放租约但工作区仍隔离时，由显式目标恢复补查来源；Session resultRef 必须验证完整关闭身份，不能因 Attempt diagnosticRef 已转为工作区证据而漏查。', '旧观察停止 confirmed、当前更高版本 Task/Attempt 已通过、相关 Session stopped、旧租约/派发已释放且 writer 已转移时，只读跳过已被取代的历史来源；仍保留全部历史，Debug 记录 resume.history.superseded。任一条件不明仍阻塞。', '仅收尾执行还核对终态历史收尾的 claim/slot/资源、工作区和停止证据，再一致释放；历史进程只被动观察，不重放终止动作。', '重复收尾需追溯完整历史链；released 历史行不得重新激活。'], [
      r('stop_unconfirmed / workspace_not_reconciled', '停止或工作区缺口仍存在', '进程身份/录制/文件事实不足，或有待核对 Git 副作用。', '继续隔离，不释放、不启动模型。', '查看具体缺口与证据来源。', 'stop'),
      r('verification_code_changed', '验收代码与当前现场不同', '恢复观察发现验证批次代码摘要与当前 worktree 不一致。', '启动观察保持隔离；不能复用旧检查宣称通过。', '通过显式 resume 触发受信 resolve；仅符合停止、现场、录制及无待核对操作条件时返回重新执行路径，保留历史检查和失败事实。', 'resume'),
      r('recovery_failed / finalization_recovery_*', '恢复消费者异常或身份变化', '恢复内部出错，或资源全集/归属/CAS 不匹配。', '恢复 blocked；当前部分外层原因仍会压缩为 recovery_failed。', '查底层结构化原因；这是诊断缺口，不自动清空资源。', 'resume'),
    ], 'Debug 的 startup.reconciliation.result 显示真实 status/gaps；task.claim.error 的 eligibility 展示 not_ready 细分。process.running 可能只是 Git/现场核验，不等于模型运行；用新 Attempt、Session 和 Runtime 事件确认。');
  const retryText = {
    run_not_found: ['历史 Run 不存在', '项目内找不到指定历史 Run。'],
    identity_mismatch: ['项目/Feature/Run/Batch 归属不一致', '请求身份与历史执行不匹配。'],
    work_key_mismatch: ['workKey 不匹配', '请求与历史工作或当前计划身份不同。'],
    run_not_terminal: ['旧 Run 尚未终态', 'queued/running/paused/cancelling/interrupted 不能当终态。'],
    unsupported_run_purpose: ['不是 Work 编码用途', '不能借其他用途进入仅收尾。'],
    project_not_active: ['项目非 active', '项目生命周期不允许执行。'],
    authorization_invalid: ['当前批准或 Phase 状态无效', '计划/检查政策不再获准。'],
    tasks_not_passed: ['coding Task 未全部通过', '仅收尾不允许补跑编码。'],
    occupancy_unresolved: ['原占用尚未结算', '仍有活动/隔离资源或停止未知。'],
    workspace_invalid: ['原 worktree 不可信', '目录/身份/检查不满足。'],
    already_finalized: ['所有交付轴已有效完成', '不自动重复成功成果。'],
    batch_not_continuable: ['父 Batch 不允许继续', '终态、取消、停止未知、暂停意图或同 Phase 冲突。'],
    budget_exhausted: ['父预算不足', '新增仅收尾 Run 名额/无进展/时间等不足。'],
    active_run_conflict: ['同 Feature 已有活动 Run', '另一恢复/重试已先提交。'],
    stale_revision: ['准备后 Batch 版本变化', 'CAS 或状态发生竞争。'],
    authorization_stale: ['受限 scope 已过期', '计划/输入/代码/检查身份变化。'],
  };
  gate('retry-final', '允许新建“仅收尾”Run？', ['retryFinal', 'retryReasons', 'finalization'],
    ['命令：historicalRunId、featureId、workKey、commandId', '证据：全部 coding Task passed、当前验证/审批/提交三轴', '预算/身份：同父 Batch 剩余额度、revision、原 worktree、完整历史链'],
    ['原 Run 保持 failed/cancelled 等历史终态；创建只含缺失步骤的新 Run。', 'scope 限定 Task 重验、Feature 检查、审批、提交对账/提交、最终结算；零编码 Attempt、零 Runtime。'],
    Object.entries(retryText).map(([code, [title, when]]) => r(code, title, when, '拒绝新增仅收尾 Run，历史不变。', '按对应正式诊断处理；不直接改终态或重置计数。', code === 'tasks_not_passed' ? 'task' : 'resume')),
    'retry-final 会新增 Run，区别于 resume。零模型收尾仍受部分共享预算门槛影响，图如实保留当前行为。');
  gate('cleanup', '工作区可以安全清理？', ['cleanupPolicy', 'cleanupReasons', 'cleanupRuntime'],
    ['政策：自动清理开关、成果保存/交付授权', '证据：执行与验收成功、停止确认、提交/推送、制品保存', '资源/Git：无活动/隔离占用、tracked/untracked/ignored 内容分类、目录身份'],
    ['授权有效、成果已保存、工作区与停止证据完整，且无需保护的内容/占用。', '通过受控工作区清理入口删除工作区；保留 Run/Session/制品/交付审计。'], [
      r('cleanup_disabled / authorization_missing', '没有自动清理授权', '项目未开启自动清理或缺适用授权。', 'retained；不影响已完成的交付事实。', '核对正式政策；可在满足安全条件后手工触发正式清理。', 'cleanup'),
      r('occupancy_active / occupancy_quarantined / stop_unknown', '仍有占用或停止未知', 'claim/slot/lease/进程仍活动或隔离。', 'retained / quarantined，不强删。', '先核对原占用与停止结算。', 'resume'),
      r('tracked_changes / untracked_changes / ignored_*', '存在需保护文件', '未提交修改、未跟踪文件，或 ignored 内容未确认可再生。', '保留现场。', '明确保存或分类后重新评估；git status 干净不是唯一条件。', 'cleanup'),
      r('acceptance_* / delivery_incomplete / evidence_*', '验收、交付或证据未闭合', '检查/人工事项、提交、必需推送、制品保存或证据有效性不足。', '保留，不把 Runtime completed 当清理授权。', '完成缺失收尾并重新核对。', 'retry-final'),
    ]);

  const views = {};
  const node = (id, title, row, col = 0, options = {}) => ({ id, title, row, col, ...options });
  const edge = (from, to, label = '', options = {}) => ({ from, to, label, ...options });
  function view(id, title, summary, nodes, edges, notes = []) { views[id] = { id, title, summary, nodes, edges, notes }; }
  // Gate failure edges are rendered as short side branches. Each opens the full
  // reason list, where every reason states its outcome and linked next layer.
  const decision = (id, gateId, row, next, options = {}) => node(id, gates[gateId].title, row, 0, { gate: gateId, next, ...options });
  const step = (id, title, row, next, options = {}) => node(id, title, row, 0, { next, ...options });
  const end = (id, title, row, options = {}) => node(id, title, row, 0, { kind: 'terminal', ...options });
  const chain = nodes => nodes.flatMap(n => n.next ? [edge(n.id, n.next, n.gate ? '通过' : '', { outcome: n.gate ? 'pass' : 'flow' })] : []);
  function linear(id, title, summary, nodes, notes = []) { view(id, title, summary, nodes, chain(nodes), notes); }

  linear('entry', '启动与执行授权', '从 CLI 命令进入 Host，核对可提前发现的条件，正式创建持久执行。', [
    step('command', '选择单 Feature / Feature 集合 / Phase', 0, 'host', { refs: ['preview', 'start'], detail: '使用正式 preview/start；同一 Phase 内按冻结范围和 DAG 授权。不是在这里自动规划或批准计划。' }),
    decision('host', 'host-ready', 1, 'scope'), decision('scope', 'authorization', 2, 'preflight'),
    decision('preflight', 'preflight', 3, 'budget'), decision('budget', 'new-run-budget', 4, 'persist'),
    step('persist', '持久 Batch / Run / 派发意图', 5, 'queue', { refs: ['start'], detail: '先事务内写入，再由后台调度消费。accepted 是授权接受，不是任务完成。' }),
    end('queue', '进入后台调度', 6, { view: 'scheduling', refs: ['scheduler'] }),
  ], ['配置读取和同步影响未来准备；已创建 Run/Task 的冻结快照不应被当前 YAML 悄悄替换。', '图不调用模型，不读取或修改生产 SQLite。']);
  linear('scheduling', '调度与并发准入', '同一后台调度服务处理多个 Run；依赖、槽位与资源决定实际并发。', [
    decision('current', 'dispatch-current', 0, 'parents'),
    decision('parents', 'dependency-ready', 1, 'baseline'),
    decision('baseline', 'baseline-ready', 2, 'task', { view: 'integration' }),
    decision('task', 'task-ready', 3, 'slots', { view: 'task' }),
    decision('slots', 'slots', 4, 'claim'),
    step('claim', '原子认领就绪 Task', 5, 'worker', { refs: ['scheduler', 'dispatch'], detail: '登记 Attempt/额度/claim/slot/租约后，交给输入与工作区消费者；禁止先启动模型后补登记。' }),
    end('worker', '进入 Task 工作循环', 6, { view: 'task', refs: ['dispatch'] }),
  ], ['多 Feature 并发不意味着同一 worktree 多个 writer。migration/contract 等共享资源仍受互斥约束。', '一个 Feature 失败时，后继按 DAG 阻塞；其他独立 Feature 是否继续以各自 Run/Batch 控制事实为准。']);
  linear('task', '单 Feature 内的 Task 循环', '运行一个就绪 Task，验证并提交；再按 Task DAG 选择下一项。', [
    decision('ready', 'task-ready', 0, 'workspace'), decision('workspace', 'worktree-ready', 1, 'runtime'),
    step('runtime', '启动 Session，执行模型与工具循环', 2, 'stopped', { view: 'runtime', refs: ['runtime', 'pi'] }),
    decision('stopped', 'stopped', 3, 'verify'), decision('verify', 'task-verified', 4, 'commit', { view: 'verification' }),
    step('commit', 'Core 提交 / 可选 auto_push', 5, 'all', { view: 'git', refs: ['taskCommit', 'push'] }),
    decision('all', 'all-tasks', 6, 'feature'), end('feature', '进入 Feature 自动验收', 7, { view: 'feature', refs: ['closeout'] }),
  ], ['all-tasks 不通过可能只是还有正常待执行 Task：回到本层开头，不是所有“不通过”都意味着报错停止。', 'Runtime 成功、Task 检查成功、提交成功、Feature 交付成功分别记录。']);
  linear('runtime', 'Runtime、模型与工具', '冻结策略 → 实际调用 → 受控重试/备用路由 → 停止与录制结算。', [
    decision('ready', 'runtime-ready', 0, 'session'),
    step('session', '登记 Session / invocation 与启动预占', 1, 'call', { refs: ['runtime', 'pi'], detail: '通过受监督进程启动私有 Pi runner；绑定 Task、输入与工具权限。' }),
    step('call', '模型请求与工具调用', 2, 'result', { refs: ['runner'], detail: 'Shell、搜索、patch、受控文件读取等按当前工具授权执行。请求与工具结果写 Session 记录，流程日志只展示阶段和活跃度。' }),
    decision('result', 'runtime-result', 3, 'stop'),
    decision('retry', 'route-retry', 4, 'call', { offPath: true }),
    decision('stop', 'stopped', 5, 'record'),
    end('record', '结算输出、用量、录制与业务分类', 6, { view: 'verification', refs: ['runtime', 'dispatch'] }),
  ], ['runtime-result 不通过的瞬态错误进入本层“重试或降级”；不可处理错误进入停止链。', '“停止并成功结算”与“业务结果成功”分开。失败 Runtime 不会仅因进程已停而进入 passed。']);
  linear('verification', 'Task 验证与返工', '独立 Verifier 执行局部检查；明确区分代码失败、环境/协议失败和人工事项。', [
    step('scope', '读取 Task 冻结检查集合', 0, 'checks', { refs: ['verification', 'verifier'], detail: '只运行当前 Task 的检查定义，核对 argv、cwd、environment 与 timeout。' }),
    decision('checks', 'task-verified', 1, 'git'),
    decision('rework', 'task-rework', 2, 'work', { offPath: true }),
    end('work', '继续获准 Task 返工', 3, { view: 'task', refs: ['dag', 'input'], offPath: true }),
    end('git', '验收通过，进入正式提交', 4, { view: 'git', refs: ['taskCommit'] }),
  ], ['代码检查失败可进入 rework；not_run、协议错误或环境缺口先处理根因，不能全部消耗代码返工次数。', '有显式人工事项时等待对应决定；不存在事项时，不额外要求每个 Task/Feature 人工批准。']);
  linear('feature', 'Feature 自动验收与修复', '全部 Task 通过后自动进入；通过后交付并唤醒后继，失败按配置受控修复。', [
    decision('tasks', 'all-tasks', 0, 'stopped'), decision('stopped', 'stopped', 1, 'verify'),
    decision('verify', 'feature-verified', 2, 'approval'),
    decision('repair', 'auto-fix', 3, 'repair-work', { offPath: true }),
    step('repair-work', 'Runtime 修复 → 确认停止 → 回到 Feature 检查', 4, 'verify', { refs: ['featureRepair', 'closeout'], offPath: true, detail: '不改写 Task 元数据假装通过。修复输出仍需真正检查。' }),
    decision('approval', 'feature-approval', 5, 'delivery'),
    end('delivery', '正式 Git 交付并结算 Feature / Run', 6, { view: 'git', refs: ['closeout'] }),
  ], ['Feature 验收失败进入自动修复；未启用、次数耗尽或停止未知时停在对应失败/待核对状态。', '交付成功后，后继依赖准备、Batch 汇总和工作区清理分别消费该事实。']);
  linear('git', '提交、推送与交付', 'Task 和 Feature 共用受控 Git 原则；本地提交与远端确认分别记录。', [
    decision('authorized', 'git-ready', 0, 'intent'),
    step('intent', '记录 Git intent → commit / no_change / reconcile', 1, 'push', { refs: ['commit', 'taskCommit'], detail: '先写持久意图，核对验证后路径和代码摘要，再执行 Git。副作用未知时先对账。' }),
    decision('push', 'push', 2, 'delivery'),
    step('delivery', '持久交付成功并释放适用占用', 3, 'wake', { refs: ['closeout', 'finalizationComplete'], detail: 'Task 提交回 Task DAG；Feature 完成写交付证据和 Run 终态，保留历史失败事实。' }),
    end('wake', '唤醒后继 / Batch 汇总 / 清理', 4, { view: 'scheduling', refs: ['composition'], detail: '这三类消费者分别推进；清理保留不会把已成功交付改成失败。' }),
  ], ['GitAgent 只在受控集成冲突修复授权下执行；普通 Task/Feature 正式提交由 Core 管理。']);
  linear('integration', '依赖集成与 Git 冲突', '一个前驱尽量复用；多个前驱按冻结顺序组合，验证后才交给后继。', [
    decision('parents', 'dependency-ready', 0, 'inputs'),
    decision('inputs', 'integration-inputs', 1, 'reuse'),
    decision('reuse', 'single-reuse', 2, 'freeze', { failNext: 'merge' }),
    step('merge', '创建独立集成 worktree', 3, 'merged', { refs: ['integration'], offPath: true, detail: '需要组合时使用授权 targetBaseline 与固定 mergeOrder。单前驱可复用时跳过 merge。' }),
    decision('merged', 'integration-merge', 4, 'checks', { offPath: true }),
    decision('checks', 'integration-check', 5, 'freeze', { offPath: true }),
    decision('repair', 'git-repair', 8, 'checks', { offPath: true }),
    end('freeze', '封存 integration result / Run baseCommit', 7, { view: 'task', refs: ['integration'], detail: '可复用单前驱直接封存前驱 SHA；需组合时先合并和验证，再封存组合 SHA。' }),
  ], ['“可直接复用单前驱”不通过表示需要组合，不是报错；直接进入右侧合并路径。', '真实 merge_conflict 进入 Git 修复授权；验证失败进入正式重验，不覆盖旧失败记录。']);
  linear('batch', 'Batch 末尾汇总与 Phase 停点', '全部 Feature 交付后，自动集成末尾叶子并组合检查；最终负责人验收独立存在。', [
    decision('ready', 'batch-ready', 0, 'candidate'),
    step('candidate', '固定叶子集合与候选摘要', 1, 'merge', { refs: ['batchFlow'], detail: '读取同一 Batch 的固定成员和 DAG 叶子，核对真实分支 HEAD 与交付 SHA。' }),
    decision('merge', 'integration-merge', 2, 'check'), decision('check', 'integration-check', 3, 'machine'),
    step('machine', '机器部分就绪：ready_for_phase_approval', 4, 'owner', { refs: ['batchFlow', 'phaseApproval'], detail: '组合结果、逐检查报告、代码和预算摘要均留证；不是已经人工通过。' }),
    decision('owner', 'phase-approval', 5, 'done'), end('done', '记录正式 Phase 决定', 6, { refs: ['phaseApproval'], detail: '图不自动合并 main。最终发布/合入按对应正式入口及用户授权继续。' }),
  ], ['自动 Batch 汇总有事件唤醒和周期补扫；错误保存在候选/回执中，不代表自动调用模型修冲突。', '现存风险：Batch 汇总仍依赖源目录当前 HEAD 的校验，和已修复的 successor DAG 路径不同。']);
  linear('stop', '暂停、取消、异常与自然停点', '停止是“请求 → 停止核验 → 资源结算 → 持久状态”，不是一个 kill 动作。', [
    step('signal', '收到错误 / pause / cancel / Host quiesce', 0, 'intent', { refs: ['stop', 'runtime'], detail: '运行中任一阶段都可能触发。正常依赖/槽位等待不等于错误停止。' }),
    step('intent', '登记控制意图并停止派发新任务', 1, 'stopped', { refs: ['stop', 'scheduler'], detail: '收敛活跃 Runtime、Verifier、Git 或修复消费者；保存控制操作与结果证据。' }),
    decision('stopped', 'stopped', 2, 'settle'),
    step('settle', '分别结算业务结果、停止事实与资源', 3, 'state', { refs: ['stop', 'dispatch'], detail: 'pause 收敛到 paused；cancel 收敛到 cancelled；错误依分类落为 paused/failed/待核对，不承诺同一固定外层状态。' }),
    end('state', '读取正式 control / recovery，选择后续入口', 4, { view: 'resume', refs: ['control'] }),
  ], ['自然停点：全部交付、等待依赖/槽位、显式人工事项、Phase 负责人验收。它们与 failed 要区分。', '停止未知 → 隔离。租约过期、日志没输出、Host ready 都不能单独证明原进程已停止。']);
  linear('resume', '原 Run 恢复', '先证明旧执行已停止和现场一致，再正式复用原 Run 回到缺失阶段。', [
    step('read', '读取 control / recovery / Session / Git 证据', 0, 'startup', { refs: ['control'], detail: '公开诊断仅提供事实/建议，不是执行授权，也不保证所有后续门禁都通过。' }),
    decision('startup', 'startup-stop', 1, 'resume'), decision('resume', 'resume', 2, 'persist'),
    step('persist', '同 Run CAS 提交恢复意图', 3, 'schedule', { refs: ['resume'], detail: '保留累计计数和历史；按 coding / planning / final_verification / approval 范围继续。' }),
    end('schedule', '重新进入调度，观察真实 Session / 检查启动', 4, { view: 'scheduling', refs: ['scheduler'] }),
  ], ['当前 Batch resume 只能处理一个未结束且暂停的 Run；多个暂停的并发 Feature 逐 Run 恢复。', '终态 Run 不使用 resume；全部 Task 已通过但缺收尾时评估 retry-final。']);
  linear('retry-final', '新建仅收尾 Run', '原终态不复活；只补缺失的检查、审批、Git 对账/提交与最终结算。', [
    decision('eligible', 'retry-final', 0, 'scope'),
    step('scope', '冻结缺失步骤，创建受限新 Run', 1, 'resources', { refs: ['retryFinal'], detail: 'task_revalidation / feature_verification / approval / reconcile_commit / commit / finalize。新建 Run 消费 maxRuns，编码与 Runtime 恒为零。' }),
    decision('resources', 'startup-stop', 2, 'checks'),
    step('checks', '仅执行 scope 中的局部重验与 Feature 检查', 3, 'approval', { refs: ['finalizationExec'], detail: '历史 Task/Attempt 作为证据锚点；当前收尾 scope 负责新检查，不抹掉旧失败。' }),
    decision('approval', 'feature-approval', 4, 'git'),
    step('git', 'Git 对账 / 提交 / auto_push', 5, 'done', { view: 'git', refs: ['finalizationComplete', 'finalization'] }),
    end('done', '完成 Feature 交付与新 Run 终态', 6, { refs: ['finalizationComplete'], view: 'cleanup' }),
  ], ['新 Run 若再次失败，保留该终态及历史链；后续恢复仍须追溯原编码证据和全部停止事实。', '不能将仅收尾入口用作编码修复或额外模型调用授权。']);
  linear('cleanup', '安全清理工作区', '交付之后独立评估；保留不是交付失败，清理也不删除执行历史。', [
    step('observe', '交付事件唤醒 / 周期补扫', 0, 'inspect', { refs: ['cleanupRuntime'], detail: '读取正式执行、验收、交付、占用与工作区内容证据。' }),
    decision('inspect', 'cleanup', 1, 'clean'),
    step('clean', '受控清理工作区并记回执', 2, 'done', { refs: ['cleanupPolicy', 'cleanupRuntime'], detail: '实际执行前再次核对授权、路径和当前占用，防止检查后发生变化。' }),
    end('done', '历史 Session / 制品 / 交付证据保留', 3, { refs: ['cleanupReasons'] }),
  ], ['cleanup_disabled、occupancy_active、未分类 ignored 文件等会保留工作区；必须展示具体原因。']);

  function overview(mode) {
    const shared = [node('entry', '启动与执行授权', 0, 1, { view: 'entry' }), node('schedule', 'DAG 调度与并发准入', 1, 1, { view: 'scheduling' })];
    let nodes, edges;
    if (mode === 'parallel') {
      nodes = [...shared, node('a', '就绪 Feature A', 2, 0, { view: 'task' }), node('b', '就绪 Feature B', 2, 2, { view: 'task' }),
        node('join', '等待前驱交付并组合基线', 3, 1, { view: 'integration' }), node('d', '依赖 A / B 的 Feature D', 4, 1, { view: 'task' }), node('batch', 'Batch 叶子汇总与 Phase 停点', 5, 1, { view: 'batch' })];
      edges = [edge('entry', 'schedule'), edge('schedule', 'a', '槽位允许'), edge('schedule', 'b', '槽位允许'), edge('a', 'join', '交付成功'), edge('b', 'join', '交付成功'), edge('join', 'd', '基线就绪'), edge('d', 'batch', '全部成员交付')];
    } else if (mode === 'serial') {
      nodes = [...shared, node('a', '当前就绪 Feature ①', 2, 1, { view: 'task' }), node('b', '后续就绪 Feature ②', 3, 1, { view: 'task' }),
        node('c', '继续选择就绪 Feature', 4, 1, { view: 'scheduling' }), node('batch', 'Batch 叶子汇总与 Phase 停点', 5, 1, { view: 'batch' })];
      edges = [edge('entry', 'schedule'), edge('schedule', 'a'), edge('a', 'b', '交付 / 释放槽位'), edge('b', 'c', '继续按 DAG'), edge('c', 'batch', '全部成员交付')];
    } else {
      nodes = [...shared, node('task', 'Task 执行、验证与提交循环', 2, 1, { view: 'task' }), node('feature', 'Feature 自动验收与修复', 3, 1, { view: 'feature' }),
        node('git', '正式交付与可选推送', 4, 1, { view: 'git' }), node('batch', '所选 Batch 汇总 / 人工阶段停点', 5, 1, { view: 'batch' })];
      edges = [edge('entry', 'schedule'), edge('schedule', 'task'), edge('task', 'feature', '全部 Task 通过'), edge('feature', 'git', '验收通过'), edge('git', 'batch', '成员交付齐全')];
    }
    return { id: 'overview', title: 'Run 完整链路', summary: '当前源码行为地图 · 启动、自然等待、交付完成、错误停止与恢复', nodes, edges,
      notes: [mode === 'parallel' ? '并发拓扑为示意 A / B → D，不是 desktop-platform 的实时 DAG。实际并发取决于冻结范围、DAG、槽位和资源。' : mode === 'serial' ? '串行表示实际并发槽位为 1，仍按 DAG 选择就绪 Feature；不保证按编号或创建顺序执行。' : '单 Feature 仍可能有前驱；依赖集成发生在其编码开始之前。单 Feature Batch 成功不等于整个 Phase 已人工验收。',
        '任一执行阶段收到错误或控制请求 → 停止链；可恢复 paused → resume；终态且仅缺收尾 → retry-final。', '此页是源码快照，不连接生产 Host、不启动任务、不修改状态。'] };
  }
  window.SHIPLOOP_RUN_FLOW = { schemaVersion: 1, title: 'ShipLoop Run 链路', reviewedAt: '2026-11-16', sources, gates, views, overview,
    navigation: ['entry', 'scheduling', 'integration', 'task', 'runtime', 'verification', 'feature', 'git', 'batch', 'stop', 'resume', 'retry-final', 'cleanup'],
    issues: [
      { title: '并发 Batch 恢复仍有单 Run 限制', view: 'resume', gate: 'resume', refs: ['resume'] },
      { title: '诊断建议与真正恢复条件不完全同源', view: 'resume', gate: 'resume', refs: ['control', 'resume'] },
      { title: '部分异常仍被压成通用 recovery_failed', view: 'resume', gate: 'startup-stop', refs: ['startup'] },
      { title: 'Batch 末尾汇总仍检查主目录当前 HEAD', view: 'batch', gate: 'batch-ready', refs: ['batch'] },
    ],
  };
}());

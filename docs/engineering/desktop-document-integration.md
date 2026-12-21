# desktop-platform 对接 ShipLoop 文档依赖与设计验收

适用范围为 ShipLoop 的 `fix/first-project-feedback` 工作区和 desktop-platform 的 `acceptance/p04` 工作区。下文的 HostClient 方法已在 ShipLoop 源码中实现。新增的桌面 IPC 名称、视图与交互是实施建议。交付前请核对目标分支的同名符号，以及实际打包的客户端版本。

## 1. 用户要能回答什么

在 Feature 详情已有的「文档」页签展示三件事：

1. Planner 当时能看到什么，最终批准的版本用了什么，哪些 Task 受哪些设计约束。
2. 指定 Run 的某一次 Attempt 收到了哪些正文，哪些有工具读取记录，哪些缺乏证据。
3. 新 Run 因设计变更被拦住时，哪里有变化，如何选择沿用已批准版本或返回规划评审。

优先交付「关联文档只读查询 → 启动预检定位 → 明确确认沿用 → 重新预检」。文档写入、模型工具调用、设计约束提取、恢复调度都由 ShipLoop 现有流程负责。

## 2. 现有接线与改动点

以下路径相对 desktop-platform。按表中顺序从 Main 接到页面。

| 位置 | 当前行为和建议修改 |
|---|---|
| `scripts/build.mjs`、`scripts/install-payload.mjs` | Desktop 将公开 `shiploop-host` 打进 `dist/vendor/shiploop-host.mjs`。先构建包含新接口的 ShipLoop，再重建 Desktop，分别验证实际连接的 Host 与客户端。仅重启 Host 无法更新已打包客户端。 |
| `src/main/services/shiploop-client/real-host-client.ts` | 现有 `featureDetailQueries` 从会话提取。沿用当前项目绑定、Host 实例和会话生命周期，新增独立的确认命令端口。 |
| `src/main/services/shiploop-client/workbench-feature-detail.ts` | `hostFeatureDetailQueriesFromSession` 目前只转发两个参数，第三个参数会丢失。改为绑定原方法或完整转发参数。保留旧详情查询，审计查询按需单独加载。 |
| `src/main/services/shiploop-client/planning-launch.ts` | 当前 `startPlanning` 已传 `managedDocuments: true`，保留该行为。规划完成后刷新审计，审批成功后再刷新一次。 |
| `src/contracts/workbench/feature-detail.ts`、`project-documents.ts` | 新增独立的文档审计 DTO 和校验器。原 `fixed_input.documentId` 是制品 ID，`version` 可能是制品哈希，不能用来表示单份设计版本。 |
| `src/shell/ipc/workbench-feature-detail.ts`、`src/contracts/window-policy.ts` | 新增专用读通道和受控写通道，登记窗口权限。原 `workbench:getProjectDocuments` 列目录或读取当前草稿，保留其语义。 |
| `src/shell/renderer/workbench-client.ts`、`src/workbench/composition/` | 补全通道类型、客户端方法、真实与模拟装配。按现有窄 IPC 注册方式检查 preload、主进程注册表和窗口白名单。 |
| `src/workbench/features/detail/`、`src/workbench/query/keys.ts` | 独立查询键、加载状态和失效机制。切换项目、Feature、Host 或 generation 时丢弃旧结果。 |
| `src/shell/renderer/workbench-ui/pages/feature-detail.tsx` | 扩展已有 `FeatureDocuments` 和 `documents` 页签。同步更新消息字典。规划评审页复用同一只读组件。 |
| `src/main/services/shiploop-client/batch-launch.ts`、`src/contracts/workbench/batch-launch.ts` | 当前只保留 featureTitle 和 reason。扩展 blocker 投影和校验，透传下文列出的安全定位字段。 |

## 3. HostClient 契约

仅 Electron Main 使用公开包。读取前调用现有窗口授权和项目绑定检查。用 `shiploopProjectId` 调 Host，使用真实实体 ID，展示编号如 P07-F02 只用于显示。

```ts
import type { HostClient } from 'shiploop-host';

type Snapshot = NonNullable<
  Awaited<ReturnType<HostClient['getProjectDocuments']>>['snapshots']
>[number];

// 在 hostFeatureDetailQueriesFromSession 中保留完整签名
const query = session.getProjectDocuments?.bind(session);
if (!query) throw makeDesktopError('capability_unavailable');
const result = await query(shiploopProjectId, featureId, true);
check(); // 重新校验当前窗口、项目绑定、generation 和 Host 实例
if (result.projectId !== shiploopProjectId || result.featureId !== featureId)
  throw makeDesktopError('permission_denied');
if (!Array.isArray(result.snapshots))
  throw makeDesktopError('capability_unavailable');

const planner = result.snapshots.find(s => s.stage === 'planner');
const approved = result.snapshots.find(s => s.stage === 'feature');
```

这是 Main 服务片段，`session`、`check`、`makeDesktopError` 取自桌面端现有装配。Host 返回普通对象，不带 command receipt 外壳。投影到 Renderer 时去掉 `workingDirectory`，不要直接展开 Host 返回值。

| 调用 | 返回语义 |
|---|---|
| `getProjectDocuments(projectId)` | 工作目录位置，仅供 Main 受控访问 |
| `getProjectDocuments(projectId, featureId)` | 额外返回显式绑定的 `documents: {path, role}[]`，可能只有 PRD |
| `getProjectDocuments(projectId, featureId, true)` | 额外返回 `snapshots`，用于依赖审计。旧客户端可能忽略第三个参数 |
| `keepFrozenDocuments(projectId, featureId, decisionDigest)` | 记录本次差异的沿用决定，成功返回 `{featureId, decisionDigest, keptFrozen: true}` |

### 快照字段

| 字段 | 展示与判断 |
|---|---|
| `stage` | `planner` 为最近一次规划 Task 的输入快照，可能含未采用候选。`feature` 为当前 Feature 的 sourceRefs 快照，是否已批准还要看 Feature 的 planStatus。两者可同时存在且摘要不同。 |
| `id / digest` | 快照制品 ID 与整体摘要。按 stage 分组，按 ID 定位，禁止依赖数组顺序。 |
| `discoveryTruncated / readsTruncated` | 分别指初始发现范围和阅读历史受限。显示「索引未完整展示」「仅显示近期证据」。读取和交付事件共享最多 500 条记录。 |
| `documents[].path / role / required` | 精确相对路径、角色和必读标记。用「来源 + 路径」区分同名文件。保留 `repository/` 前缀，仓库文档不能走公共草稿读取接口。 |
| `version / sha256 / referencedBy` | 数字版本可空。为空时显示摘要短码，保留完整哈希用于比较。`referencedBy` 为记录到的上游引用路径，空值无法推断关联原因。 |
| `taskIds / bindings` | 用真实 taskId 关联 Task 列表。每项绑定有 taskId、criterionId、criterion、checkKeys。展示约束与检查键；没有绑定的旧数据标记「未记录」。 |
| `reads / deliveries` | 两个独立数组，元素为 `{runId, attemptId, readAt}`，时间为毫秒。前者为工具返回正文，后者为原生输入交付。 |
| `changed` | true 表示与当前内容不同，false 表示一致，null 表示无法比较。具体变更用 drift 判断。 |
| `drift` | planner 为 null。feature 包含 pending、decisionDigest、changes、additions 和 confirmedAt。 |

阅读记录按 Feature 内相同路径和内容哈希汇集。切换 Run 或 Attempt 时按两者精确过滤。同一事件可能同时出现于两个快照，禁止直接相加。只看到 deliveries 就显示「已交付」。两者都空时显示「暂无证据」，历史数据和截断数据尤其不能判定为跳读。

**展示边界**：planner 快照不保证列出模型运行中通过分页补读的所有文档。候选未批准时可结合候选 Task 验收项查看拟采用约束，避免将上次 Feature 快照标成此次候选。审计接口没有返回冻结正文、逐条测试通过结果或完整历史快照。可打开的公共工作副本须标注「当前草稿」。检查键只代表预期检查，不能据此绘制「设计已落实」绿勾。

## 4. 建议的桌面 IPC

以下为拟新增的内部接口，沿用现有 WorkbenchResult 和错误映射。

| 通道 | 请求 | 响应 |
|---|---|---|
| `workbench:getFeatureDocumentAudit` | 复用 WorkbenchFeatureDetailQuery，含 desktopProjectId、shiploopProjectId、generation、phaseId、featureId | 同一作用域、显式绑定、快照白名单字段 |
| `workbench:keepFrozenDocuments` | 同一作用域加 decisionDigest，必须为 64 位小写十六进制 | 同一作用域、keptFrozen、decisionDigest |

- 读端参照 `registerRead/scopedRead`。写端参照 `src/shell/ipc/batch-launch.ts` 的命令授权。Main 通过绑定关系和 getFeature 校验项目、Phase、Feature 归属，异步前后重核窗口权限。
- Renderer 仅提交实体 ID 和用户刚确认的摘要。禁止从 Renderer 接收文件系统根目录、任意 Host 路由、凭据或自定义命令。
- 绑定和摘要变更后清除旧确认框。刷新失败时保留原详情，标记审计数据过期并禁用确认。提交过程中禁止重复点击。
- Mock 至少覆盖双快照、仅 planner、无快照、交付未读、历史截断、变更待确认、确认已过期。

## 5. 启动阻塞与沿用

从 `previewExecution` 成功回执中的 `receipt.result.blocked[]` 读取阻塞项。即使回执为 completed，也要检查业务 status。保留 `kind, featureId, taskId?, stage, reason, inputPath?`，继续展示 featureTitle。文档问题可以没有 taskId，多个 Feature 不按标题合并。

| reason | 展示与操作 |
|---|---|
| `managed_documents_changed` | 跳转到对应 Feature 的「文档」，重新查询完整 drift。预检只携带首个路径。 |
| `managed_document_dependency_missing`、`managed_document_dependency_unreadable` | 显示依赖路径，修复文档或权限后重新规划。旧快照缺必读项时，沿用确认无法补齐。 |
| `managed_document_context_missing`、`managed_document_context_invalid`、`managed_document_context_ambiguous` | 缺少有效快照或存在多份冲突输入，返回计划管理处理。 |
| `design_bindings_changed`、`design_checks_missing`、`design_obligation_uncovered` | 检查任务、设计约束和验收检查绑定，重新规划或修订后审批。 |
| 未识别错误 | 保留受控原因码及刷新入口，禁止降级成可直接执行。 |

### 变更确认顺序

1. 仅在当前 feature 快照的 `drift.pending === true` 时展示「沿用已批准版本」和「返回规划评审」。检查当前计划确已批准且用户具备写入与审批权限。
2. 展示 `changes[]` 的 path、previous、current。previous 为空表示新增，current 为空表示当前缺失，两者都有值表示修改。单列 `additions` 供核对，它们不会单独触发阻塞。
3. 确认框说明沿用冻结版本会忽略本次草稿变化。用户明确确认后由 Main 重查同一 Feature，核对快照和摘要，再调用下方命令。Host 校验 `project.metadata.write` 和 `feature.plan.decide`。
4. 收到成功响应后刷新审计，校验 pending 已清除、confirmedAt 有值。丢弃旧的 launchId 和 previewDigest，按原选择范围重新发起批量预检。其他阻塞项仍要逐个处理。
5. 用户选择更新设计时，进入现有规划管理入口，按当前 Feature 状态判断是否允许重规划或修订。新计划重新审批，重新预检。禁止静默替换已批准输入或自动重跑历史任务。

```ts
const decision = approved?.drift;
if (!decision?.pending || decision.decisionDigest !== confirmedDigest)
  throw makeDesktopError('revision_conflict');
const ack = await session.keepFrozenDocuments(
  shiploopProjectId, featureId, decision.decisionDigest,
);
check();
if (!ack.keptFrozen || ack.featureId !== featureId ||
    ack.decisionDigest !== confirmedDigest)
  throw makeDesktopError('protocol_incompatible');
```

必须使用 **drift.decisionDigest**。快照 digest、文件 sha256、计划 planDigest、执行 previewDigest 都不能代替它。此接口直接返回结果，未接收 commandId、expectedRevision。确认成功不会自动启动或恢复 Run。

发生 409、`managed_document_changed` 或 `conflict` 时，重新查询并重新展示差异。若请求超时或断连，先查询相同摘要是否已确认，禁止推断失败后自动重复提交。若新摘要不同，必须重新确认。缺少接口或 Host 不支持新参数时明确显示「当前版本不支持文档审计」，仍可保留草稿浏览。

已有 Run 的 resume、返工继续使用原冻结版本。不要在 resume 前套用新 Run 的草稿变更确认。恢复入口返回缺少冻结依赖等其他阻塞时，按实际原因处理。

## 6. 联调验收

以下命令用于与桌面显示交叉核对。指定与 Desktop 相同的 Host 数据根，使用测试项目和真实 Feature ID。

```bash
shiploop project documents --project "$PROJECT_ID" --feature "$FEATURE_ID" \
  --data-root "$DATA_ROOT" --json
```

CLI 外层有 `result`，HostClient 直接返回内部对象。仅在测试项目明确选择沿用时执行写命令：

```bash
shiploop document keep-frozen --project "$PROJECT_ID" --feature "$FEATURE_ID" \
  --digest "$DECISION_DIGEST" --data-root "$DATA_ROOT" --json
```

| 场景 | 必须观察到的结果 |
|---|---|
| PRD 引用两份设计，另有未采用候选 | 能区分显式绑定、规划输入和批准输入，按 Task 查看约束和检查键 |
| 只有原生交付记录，或只有上次 Attempt 的读取 | 当前 Attempt 不显示已读，证据按阶段和执行身份区分 |
| 审批后修改草稿，两个同名 Feature 同时受阻 | 预检按 ID 精确跳转，各自显示差异和确认状态 |
| 打开确认框后再次编辑 | 旧摘要无法确认新变化，重新拉取差异 |
| 沿用成功或响应丢失 | 查询真实决定，重新预检，原 Run、预算、历史记录不变 |
| 切项目、Host 重连、只读窗口、伪造跨项目 ID | 清除过期响应，未经授权的请求被拒绝 |
| 历史无快照、旧 Host、读取记录截断 | 分别呈现空状态、能力不可用、证据不完整 |
| 打包版 | 使用实际 vendor 客户端连接新 Host，确认第三参数透传、确认命令可用、旧版降级正常 |

ShipLoop 对照源码与回归用例（仓库相对路径）：

- [HostClient 方法和返回类型](../../packages/host/src/client/app-client.ts)
- [Host 路由及错误映射](../../packages/host/src/runtime/app-transport.ts)
- [快照投影、差异及确认事务](../../packages/core/src/adapters/sqlite/managed-documents.ts)
- [执行预检](../../packages/core/src/adapters/execution-preflight.ts)
- [真实 HostClient、规划、审批、暂停恢复与返工测试](../../test/modules/runtime/production-planning.test.ts)
- [CLI 兼容用例](../../test/modules/cli/managed-workflow.test.ts)

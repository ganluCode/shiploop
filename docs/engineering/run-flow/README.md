# Run 链路图

按业务执行顺序查询 PRD、Phase、Feature、Planner、审批、Task、Git、验收与恢复判断，见 [全生命周期判断清单](lifecycle-checklist.md)。三种 Runtime（Pi、Codex、Claude）在 Planner、Task、Feature 修复、并发集成、停止恢复与通知中的实际入口，以及 Runtime completed、Task passed、Feature delivery 与人工批准的边界，见 [三 Runtime 执行链路与完成语义](harness-runtimes.md)。

直接在浏览器打开同目录 `index.html`，无需服务端、构建或联网。HTML、数据、样式和渲染脚本需一起保留。此页只描述源码行为，不连接 Host，不读取生产数据库，不执行模型、Git 或恢复命令。

## 内容边界

- 从已有计划的执行授权开始，覆盖单 Feature、多 Feature 串行与并发、依赖集成、Task、Runtime、验证、Feature 自动修复、提交/推送、Batch 汇总、Phase 人工停点、停止、恢复、仅收尾和清理。
- 以能够被元数据、配置、环境、进程、Git、供应商等外部因素改变的分支为粒度，不展开普通函数内部变量。
- 每个判断只展示通过和不通过。点击分支查看条件、业务去向、处理动作和源码依据。不通过包括正常排队/等待，不都表示错误。
- 顶部并发拓扑是行为示意，不是某个生产项目的实时 DAG。Phase 人工批准不等于本页会自动合并 main。
- 当前限制如实标注；没有把计划中的统一诊断、并发恢复等优化当作已经实现。
- 依据审阅时工作区的实际字节；HEAD、未提交来源列表、逐文件 SHA-256 和锚点行号保存在 `source-snapshot.js`。不能仅凭 HEAD 认为包含全部本地修复。

## 文件与更新

| 文件 | 修改时机 |
| --- | --- |
| `flow-data.js` | 行为变化时改对应 gate / reason / view，通常只需局部修改。稳定 ID 不随文案变化。 |
| `harness-runtimes.md` | Harness Runtime 装配、各阶段入口、完成语义或证据所有权变化时。 |
| `source-snapshot.js` | 完成源码审阅后由命令生成，不手填哈希或行号。 |
| `viewer.js` / `viewer.css` | 仅交互或布局改变时修改，普通 Bug 修复无需改。 |
| `index.html` | 页面外壳，通常不变。 |
| `../../../scripts/check-run-flow.mjs` | 校验结构、来源漂移与公开拒绝枚举覆盖。 |

在仓库根目录执行：

```bash
node scripts/check-run-flow.mjs --check
```

出现 `STALE <sourceId>` 时，只审阅该来源及 `flow-data.js` 中引用它的 gates / nodes，核对相关调用与写入边界。修正实际受影响的条件和转移；不要为了让检查变绿直接重新记录快照。

审阅完成后更新 `reviewedAt`，再执行：

```bash
node scripts/check-run-flow.mjs --record-reviewed
node scripts/check-run-flow.mjs --check
```

`--record-reviewed` 仅表示维护者已审阅列出的来源，不自动证明语义准确。它不修改业务代码或生产状态。

## 数据约定

- `sources`：稳定来源 ID、仓库相对路径和源码文本锚点。锚点应优先选对应导出函数/枚举；跨多函数的综合节点可以引用多个来源。
- `gates`：标题、输入字段、通过条件、完整拒绝原因和当前实现限制。每个原因包含 `code/title/when/effect/action/view`，区分错误分类与外层 Run 状态。
- `views`：阶段节点与连线；`node.view` 下钻，`node.gate` 关联判断，`next` 是通过/完成后的下一节点。
- 判断失败统一显示短侧分支，详细去向在原因面板中展开，避免把所有失败状态拉成蜘蛛网。
- `offPath` 是按条件进入的重试/修复路径，不代表每次执行都进入。进入条件在上游原因明细与本层说明中明确给出。
- `overview(mode)`：三个入口视图共享同一组实际阶段定义，避免复制维护。
- `issues`：当前未完成或行为存在限制的点，点击定位对应判断。

resume 和 retry-final 的原因集合由校验脚本与当前 ports 枚举逐项比对；新增/移除拒绝码必须同步更新图。其他原因可能是分组标题或多层诊断类别，不能把页面标签误当全部 Host 稳定错误码。

## 验证

核心链路 Debug 的开关、查询、字段、分页与保留策略见 [操作手册](../run-debug.md)。日志的 gate 使用本字典稳定 ID；日志记录本次实际路径，图解释源码语义，二者均不替代业务持久证据。

修改数据后运行结构/源码漂移检查；修改渲染后额外检查桌面和窄屏、三个模式、下钻/返回、通过/不通过、原因检索和 hash 深链接。不要为文档改动重跑业务全量测试。

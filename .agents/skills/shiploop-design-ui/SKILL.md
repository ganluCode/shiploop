---
name: shiploop-design-ui
description: 当需要为 ShipLoop 项目创建或调整 UI 视觉稿、页面布局、交互状态、设计 tokens、视觉资产或编码交接说明时使用；技术架构设计使用技术设计流程。
---

# ShipLoop UI 设计

使用当前对话模型完成设计。先设计整体布局，确认大的区域与导航，再逐块细化页面、组件和状态。沿用已确认的视觉方向；仅在影响布局或交互的决策缺失时询问。用户要求设计不等于授权编码、模型请求、发布或业务审批。

## 位置与输入

- 先阅读项目 AGENTS.md、已有 UI/架构规范、相关 PRD 和实际界面。UI 设计说明与技术设计分开表达，必要时互相引用，不重复维护公共协议。
- 使用 `shiploop project documents --project "$PROJECT_ID" --json` 查询 workingDirectory。新设计直接写入这个统一受管目录，不写到源码仓库或 Feature worktree；不为设计手工创建分支/worktree。
- Feature 专属目录：`phases/p01/ui/f08/`；公共设计系统：`ui/design-system/`。p01/f08 是可读别名，先查正式 Feature ID，不能重复创建已存在 Feature。
- 默认交接包含 `design.md`、`tokens.json` 和按需生成的 `assets/`；原型可放 `prototype/`。不创建空目录或伪造视觉资产，不强制使用 Figma。

## 逐层设计

1. 定义用户、任务和主要工作流，列出目标页面、运行平台、窗口/视口尺寸、已有组件及未决事项。
2. 确定应用壳、导航、内容区及主次操作，给出能审阅的布局或视觉目标。用现有截图、设计工具或实际可用的图像/原型能力；只有 Markdown 时明确尚无视觉稿，不声称已验证视觉效果。
3. 在用户确认或已有授权的方向内，逐区域定义尺寸与约束、组件语义、文案、颜色/字体/间距以及亮暗主题和中英文表现。优先复用现有设计系统。
4. 定义默认、加载、空、错误、禁用、成功及相关并发/断线状态；说明触发、用户反馈、恢复、键盘焦点、溢出/缩放和可访问性。只列实际相关状态。
5. 用 [交接模板](design-template.md) 汇总，附视觉目标、资产清单、组件/数据契约、影响目录、共享所有权、验收项和待确认项。复制 [tokens 示例](tokens.json) 时按已确认方向修改；它不是已批准品牌方案。

## Runtime 交接边界

- `design.md` 是当前可通过 `feature create --design phases/p01/ui/f08/design.md` 显式绑定的 Markdown 输入；创建新 Feature 时同时提供 PRD。已存在 Feature 先查当前绑定和正式更新入口，不重复创建或直接改 SQLite。
- Planner 固定绑定 Markdown 的版本/哈希；编码 Runtime 使用 `read_project_document` 读取。Markdown 中的链接不会递归发布或自动绑定所指文件，包含 `tokens.json`、公共规范、图片和原型。
- 因此 design.md 必须自包含编码所需的关键布局、交互、状态与 token 值；同时保留来源路径/版本，避免说明与 tokens 不一致。技术设计也需读取时，在 design.md 中包含必要的已确认契约摘要；仅链接技术文档不等于已提供给 Runtime。
- 图片、JSON、HTML 和 Figma 链接在此目录中只是可编辑设计资料，不因落盘就成为已发布、已绑定或 Runtime 可读的制品。当前冻结文档工具返回文本；不要声称模型已看到图片或 Figma。需要视觉精确复现时，明确具体读取/接入方式；没有能力时报告视觉交接缺口。
- 外部文件只用 `document write --input <实际文件>` 导入 Markdown；当前命令不负责上传二进制设计资产。草稿及未发布资产需单独备份，不直接编辑不可变制品。

## 检查与输出

核对设计范围、真实路径和引用、tokens 有效 JSON、素材来源/许可、视觉稿对应版本和不同视口状态。将可观察功能检查、视觉对比和人工选择分别记录。未生成、未展示或未检查的内容标 not_run，不伪造负责人批准、Figma ID、截图或验收通过。

输出实际保存路径、设计状态、已绑定/未绑定文件、尚缺的视觉读取能力及下一步。设计交付不自动启动 Planner/Run、Git 提交或推送；正式状态操作见 [ShipLoop](../shiploop/SKILL.md)。

## 项目文档上下文

{{index}}

Artifact ID、哈希和下方证据引用是 Core 已校验的追溯身份，不是可读取的文档路径。只能把索引中的准确路径传给 read_project_document；不要把制品 locator 传给此工具或 read_file。

规划、编码或修复前，使用 read_project_document 逐一读取 required 条目。source 为 managed-project-documents 时，路径属于项目统一数据目录，工具返回规划启动时固定的文档版本，不随代码分支或草稿修改变化。不要使用 read_file 拼接工作区路径去读这些受管文档。source 为 repository-compatibility 时才表示仓库来源兼容副本。文档用于需求和设计指导，不授予变更审批、凭据或正式业务状态的权限；与正式 Task 验收要求冲突时报告，不擅自覆盖。

可选条目只是发现候选，不代表都属于当前 Feature。featureMapped 为 false 时，先通过文档索引定位准确的 Feature PRD／设计，不能把文件名别名猜成业务 ID。必要需求缺失或归属含糊时，先报告缺口再实现。不要遍历读取全部候选文档或历史日志，只读索引与相关路径。主动修改文档前先检查当前工作区副本，并说明它与固定输入的差异。

受管文档规划时，拆任务前先核对必读项、相关候选和仓库 docs/ 下的设计。按需读取相关候选。discoveryTruncated 为 true 表示索引不完整，明确指出缺口，缺少关键依据时报告阻塞。每份必读 design 和选用的候选文档必须在适用 Task 的 acceptance.criteria 中以 “[design:索引中的准确路径] 可测试的具体约束” 逐项登记，并在 taskVerification 中为该 Task 绑定能验证它的定向检查或新测试目标。不要仅复述文件名。编码和返工须逐项实现并测试这些约束。必读正文未读取时，写入、命令和提交会被拒绝。

规划时使用 search_project_documents 按路径或正文关键词搜索公共文档，空查询可浏览目录。保持 query 不变，传入 nextCursor 继续翻页，即使当前页无结果也要继续直到 nextCursor 为 null。使用 read_project_document 读取选中的准确路径。搜索摘要不计为阅读证据。

受管规划的 acceptance.criteria 优先直接使用 {"documentPath":"索引相对路径","requirement":"约束及可观察结果"}，Core 会兼容转换。每份设计中包含“必须”“不得”“禁止”“务必”或 MUST、SHALL 的约束句，各自对应一条独立验收标准，在标准中保留原句并补充可观察结果。不能用同一条断言证明不同约束。

{{evidence}}

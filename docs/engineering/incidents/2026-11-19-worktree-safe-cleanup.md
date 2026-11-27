# 已交付 Feature 的安全 worktree 回收

后续更新：本文件保留第一轮保留6个工作区的历史结果。后续已实现正式workspace.cleanup接口并全部回收，最终29条受管记录均cleaned；原因、兼容及回执见[清理接口修复记录](2026-11-19-worktree-cleanup-interface.md)。

## 授权与初始核对

用户明确要求核对所有分支提交/推送情况，修复自动清理，并回收已完成且已推送的 Feature worktree。范围为 desktop-platform 项目 acd37b04-391d-45e6-8f74-c6c472087bbb 的正式受管 Feature 工作区；不删除分支、主仓库、planning、integration 或源码仓库链接。

- 33 个本地分支，30 个与 origin 同名远端 SHA 一致，其中全部 29 个 Feature 分支均一致。
- main 本地领先远端，design/ui 与 fix/p01-composition 没有同名远端；不修改或删除这些分支。
- 所有现存 Git worktree 没有未提交或未跟踪文件。29 个受管记录中：3 cleaned、25 ready、1 retained。
- 工作区根部另有 shiploop 符号链接指向源码仓库，未纳入清理候选。
- 清理前 worktrees 目录占用 12,939,260 KiB；Data 卷可用空间约36 GiB。
- 完整初始审计：harness/reports/2026-11-19-worktree-before.json。

## 原因与修改

原自动清理对 node_modules 一律返回 dependency_content_protected，对常规构建目录也未分类，导致即使 Feature 验收交付并 push 完成仍无法回收。

- 保留所有既有交付、Task、停止、租约、审批及写入者核验。实际删除前重新核对已记录 remote 的身份摘要和远端同名分支 SHA；网络或证据不明确时保留。
- 将 node_modules 视为可重建依赖，将已忽略且无跟踪/未忽略路径的根部 dist/out/coverage/playwright-report/test-results 识别为构建输出。未知忽略文件、环境文件和未跟踪内容继续保留。
- 实际删除仍只用非强制 git worktree remove，不递归 rm、不删除分支；未被Git忽略的依赖目录仍由Git拒绝。
- release 安装产物原子移动至 projects/<projectId>/release-outputs/<featureId>/<commit>/，不复制依赖树、不覆盖既有产物、不跟随内部链接；移动后重新扫描才进入删除。
- 在已启用的 workspaceCleanup 策略下，交付唤醒和历史候选轮询共同执行同一受控路径；保留持久意图、检查点和实际删除回执。

## 验证

- 修复前观察到4个失败回归：可重建内容错误保留、历史push回执未经当前远端核验、未知文件诊断以及真实非强制删除受阻。
- 安全清理/安装产物保留快速测试16项通过，完整扫描28项通过；实际Git清理针对忽略依赖、未忽略依赖、迟到未跟踪及忽略文件的4项复测通过。
- 最终真实Git清理完整文件19项通过，完整扫描28项通过；远端只读探测、自动清理和安装产物保留3文件23项通过。
- 历史清理继续发现内部Planner行误计入业务验收：新增回归先失败，再将Task门槛限定kind='coding'，业务失败仍拒绝；该文件最终12项全通过。
- 构建、Core/Host/CLI smoke与生产边界检查通过；边界检查680文件、0诊断。
- 正式全套npm test在light组停止：2308通过、29失败、13失败文件，standard/heavy未运行。失败涉及既有文档schema、迁移79/82、工具链锁、历史摘要、依赖白名单、Host/CLI边界断言和返工上下文摘要等。没有宣称全套通过；完整逐项失败名称保存在harness报告的测试日志中。

## 部署与清理结果

- 正式HostClient确认live Session=[]。
- 正式停止命令4f6f78f3-0e3b-45c4-9a63-134403de03e3确认processExit、lock acquirable、discovery removed。
- 首次装载时发现远端核验误接本地探测白名单，所有候选安全保留，没有发生删除。改为显式开启仅 remote get-url 与 ls-remote 的只读探测通道；默认探测边界不变，push 和 remote set-url 仍拒绝，临时探测证据停止确认后移除。
- 再次核对live Session=[]后，正式停止命令eb7e808a-3e72-4df2-a35b-822dda4fe759确认停止；修复版本Host 86fb3017-0122-49ab-b02a-f1c22afcb9af于2026-11-19T10:16:35.001Z ready。装载Planner过滤最终版本前再次确认无活动Session，正式停止命令e14e2c51-99c3-4056-b3c3-e68d12a783e4确认停止；最终Host 39c2e209-45ec-4ce5-9ea7-fdf3e10ede47于2026-11-19T10:35:28.208Z ready。
- 实际回收20个历史Feature worktree，cleaned从3增至23；目录和Git登记均移除，33分支SHA全部保留，29Feature分支仍与远端一致。安装产物原子移出后仍存在，源码符号链接保留。
- worktrees目录12,939,260 KiB降至1,649,560 KiB，另保留432,116 KiB安装产物；Data卷可用约40GiB。目录占用降幅不能当APFS物理回收量。
- 6个P01工作区安全保留：F04/F05/F06/F09审批变化，F07占用，F08成功Run关联push回执不足。F09的Planner误判修复后，仍被approval_changed阻止。未扩大授权或改库消除门槛。
- 完整结果与逐项原因：harness/reports/2026-11-19-worktree-cleanup.md；清理前后JSON及完整测试日志位于同目录。

## 单工作区接口建议

当前自动流程复用内部cleanFeature和持久清理意图/回执，本次没有新增HostClient/CLI/UI公共清理命令。后续应以projectId/workspaceId定位，commandId幂等，返回cleaned/already_cleaned/retained及原因和证据；同一命令重放已有回执，不把请求受理当清理完成。人工入口仍复用同一核验和非强制删除路径，不能绕过占用、交付、远端或未知内容保护。

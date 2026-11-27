# P03-F07 安装产物扫描误拒绝

## 现场

- 项目 `acd37b04-391d-45e6-8f74-c6c472087bbb`，Run `acdb0fd8-4db2-4464-a46c-740222608504`，revision74，暂停原因 `workspace_inspection_symlink_rejected`。
- Task `P03-F07-T002`：补齐可安装产品的打包配置与资源接线。原 Attempt `0168348a-49b0-4a8e-ac09-c93a0ea8f104`，Session `395142c1-9c82-49d0-b775-2e1cff9406bb` 已正常停止，exitCode0、录制水位612、缺口0。
- 生成的 `release/darwin-arm64/ShipLoop Desktop.app/Contents/Frameworks/` 含 Electron、Mantle、ReactiveObjC、Squirrel Framework 标准相对符号链接。根 `.gitignore` 已忽略 release，Git 未跟踪该产物，但扫描仍递归到安装包并拒绝链接。

## 修复与边界

- 只排除工作区根部常规 release 输出目录，且 Git 可见内容必须全部忽略、没有任何跟踪路径或未忽略路径。HEAD 中存在但索引删除的路径也视为跟踪保护。
- release 本身必须是普通目录；源码、未忽略内容、忽略例外和根目录链接仍拒绝。不跟随 Framework 链接，不放宽所有 Git 忽略文件。
- 新增 excludedGeneratedPaths 证据，贯通正式丢弃预览、Host DTO、实际清理/丢弃及 Feature 自动清理。被排除内容返回 generated_content_protected，不提供删除授权。
- 未删除或移动安装包、用户源码或历史制品；未直接修改生产 SQLite、删除锁、切换模型或绕过审批。

## 验证

- 新增安装包 Framework 链接回归在旧实现以 symlink_rejected 失败；修复后通过，跟踪路径、忽略例外和根链接拒绝用例通过。
- 扫描、清理、丢弃测试共65项通过，另新增丢弃预览测试1项通过，Feature 自动清理测试6项通过。
- 完整丢弃测试有一项既有迁移断言失败：currentSchemaVersion=79，实际迁移版本82。本轮没有迁移修改，也未修改该断言或共享版本常量，不能宣称完整测试全通过。
- 构建及Core/Host/CLI smoke通过；生产边界检查678文件、0诊断；修改文件定点diff检查通过。

## 正式恢复

- 先经 HostClient 确认没有 started Session；正式停止命令 `f65401b6-e914-4654-b9b6-e628268c124e` 确认进程退出、锁可获取、发现信息移除。
- 修复版本 Host `fc9bb005-1989-4f11-aee1-6bc4b80881cc` 于 `2026-11-19T07:33:15.835Z` ready；旧 Attempt 启动恢复核对 reconciled、gaps=[]，占用已释放。
- 控制接口允许 resume；命令 `da4d633e-91a6-4fd3-ad24-7c922c45a850`，expectedRevision74，结果 resumed/revision75。
- 新 Attempt `380a42e3-386a-48a8-94ef-aefa618b35b2`；Session `ab0adf28-d7b9-4ad9-b973-bddfec645c5a` 于 `2026-11-19T07:35:39.554Z` 实际 started，录制水位64。此时活跃录制缺口1，不据此宣称完整录制或任务通过。
- Run实际running；起始时间仍为首次Session的 `2026-11-19T01:41:29.646Z`，预算未重置。已通过Task未重跑，F07尚未验收完成。

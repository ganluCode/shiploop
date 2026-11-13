# 排障和验收

先查结构化状态，再查定向证据：

```bash
shiploop execution result-diagnostics --project "$PROJECT_ID" --run "$RUN_ID" --data-root "$DATA_ROOT" --json
shiploop execution sessions --project "$PROJECT_ID" --data-root "$DATA_ROOT" --json
shiploop execution session-evidence "$ATTEMPT_ID" --artifact "$ARTIFACT_ID" --project "$PROJECT_ID" --data-root "$DATA_ROOT" --json
shiploop feature report "$FEATURE_ID" --project "$PROJECT_ID" --data-root "$DATA_ROOT" --json
```

状态含义必须分开：

- `accepted`：命令提交成功，异步工作可能尚未开始。
- `pending`：等待依赖、审批、资源或调度。
- `running`：当前仍有活动执行。
- `failed`：当前执行或验收失败。
- `not_run`：明确未执行，不算通过。
- `passed`：对应层级的验证通过。
- `delivered`：交付事实已记录，不等于 Phase 人工批准。

验收时保存测试范围、命令、Git SHA、证据引用、耗时和用量；不要用模型文字替代结构化证据。

## 交付后 worktree 保留与清理

```bash
shiploop config effective --project "$PROJECT_ID" --data-root "$DATA_ROOT" --json
shiploop feature delivery "$FEATURE_ID" --project "$PROJECT_ID" --data-root "$DATA_ROOT" --json
shiploop workspace get "$FEATURE_ID" --project "$PROJECT_ID" --data-root "$DATA_ROOT" --json
shiploop workspace operations --feature "$FEATURE_ID" --project "$PROJECT_ID" --data-root "$DATA_ROOT" --json
```

自动清理默认关闭；用户确认后经配置 CAS 设置 `policies.workspaceCleanup.enabled: true`，保留其他配置。必须先部署并重启包含清理 Runtime 的 Host。它会补扫历史已交付 Feature，但开关开启不等于清理成功。

从 `workspace.cleanup_evaluated` 事件或 Batch 流程日志读取保留原因：`cleanup_disabled` 表示政策未开；`push_not_confirmed` 表示缺少正式推送证据；`stop_unconfirmed` / `occupancy_active` 表示停止或占用未满足；`tracked_changes` / `untracked_changes` / `dependency_content_protected` / `ignored_or_directory_protected` 表示内容受保护。先解决对应原因，不强删、不清空锁或元数据。

`node_modules` 也受保护；其他 worktree 的符号链接可能仍依赖该目录，不能按缓存名直接删除。人工丢弃需独立审阅 `workspace discard-preview`、取得内容丢弃授权后才提交 `workspace discard`。最终以 workspace `cleaned`、cleanup operation 终态及实际目录移除共同确认；分支和历史提交保留，Feature 成功不被清理失败改写。

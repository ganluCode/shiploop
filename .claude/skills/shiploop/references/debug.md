# Run Debug 日志

Debug 日志用于排查 Run 核心链路，不是交付证据，也不会改变执行、预算、审批、恢复或清理。

```bash
shiploop debug on --data-root "$HOME/Library/Application Support/shiploop" --json
shiploop debug on --project "$PROJECT_ID" --data-root "$HOME/Library/Application Support/shiploop" --json
shiploop debug status --data-root "$HOME/Library/Application Support/shiploop" --json
shiploop debug logs --batch "$BATCH_ID" --limit 200 --data-root "$HOME/Library/Application Support/shiploop" --json
shiploop debug logs --run "$RUN_ID" --limit 200 --data-root "$HOME/Library/Application Support/shiploop" --json
shiploop debug logs --run "$RUN_ID" --follow --data-root "$HOME/Library/Application Support/shiploop"
shiploop debug off --data-root "$HOME/Library/Application Support/shiploop" --json
```

日志位置为数据根 `logs/debug/`，一个 Batch 一个 JSONL 文件，Host 级事件写入 `host.jsonl`。默认有限轮转和保留期限；日志写入失败不会阻断业务，`debug status` 会显示 `writeFailures`、`dropped` 和 `lastError`。

重点字段包括 `event`、`phase`、`durationMs`、`runId`、`featureCode`、`taskCode`、`attemptId`、`operationId`、`gate`、`reason`、`expected`、`actual`、`revision`、`exitCode` 和 `cause`。不会记录完整 Prompt、模型回复、工具正文、SQL、环境变量全集、凭据或原始 stderr。

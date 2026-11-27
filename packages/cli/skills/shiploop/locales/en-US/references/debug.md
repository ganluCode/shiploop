# Run Debug Logs

Debug logs explain the Run control path. They are operational diagnostics, not delivery evidence, and do not change execution, budgets, approvals, recovery, or cleanup.

```bash
shiploop debug on --data-root "$HOME/Library/Application Support/shiploop" --json
shiploop debug on --project "$PROJECT_ID" --data-root "$HOME/Library/Application Support/shiploop" --json
shiploop debug status --data-root "$HOME/Library/Application Support/shiploop" --json
shiploop debug logs --batch "$BATCH_ID" --limit 200 --data-root "$HOME/Library/Application Support/shiploop" --json
shiploop debug logs --run "$RUN_ID" --limit 200 --data-root "$HOME/Library/Application Support/shiploop" --json
shiploop debug logs --run "$RUN_ID" --follow --data-root "$HOME/Library/Application Support/shiploop"
shiploop debug off --data-root "$HOME/Library/Application Support/shiploop" --json
```

Files live under `logs/debug/`: one JSONL file per Batch and `host.jsonl` for Host-level events. Rotation and retention are bounded. Write failures never block the Run; `debug status` exposes `writeFailures`, `dropped`, and `lastError`.

# Diagnostics and Acceptance

Query structured state first, then specific evidence:
```bash
shiploop execution result-diagnostics --project "$PROJECT_ID" --run "$RUN_ID" --data-root "$DATA_ROOT" --json
shiploop execution sessions --project "$PROJECT_ID" --data-root "$DATA_ROOT" --json
shiploop execution session-evidence "$ATTEMPT_ID" --artifact "$ARTIFACT_ID" --project "$PROJECT_ID" --data-root "$DATA_ROOT" --json
shiploop feature report "$FEATURE_ID" --project "$PROJECT_ID" --data-root "$DATA_ROOT" --json
```

accepted = submitted, pending = awaiting dependencies/approval/resources/scheduling, running = active execution, failed = execution/check failure, not_run = unexecuted, passed = that verification layer passed, delivered = delivery recorded (not Phase owner acceptance).
Save tested SHA, commands, scope, results, evidence, duration and usage. Model prose is not evidence.
Text reports follow global locale; JSON schema/status fields and raw descriptions remain stable. Inspect bounded session evidence by ID/keyword, never scan whole histories.

## Retained Worktrees After Delivery

```bash
shiploop config effective --project "$PROJECT_ID" --data-root "$DATA_ROOT" --json
shiploop feature delivery "$FEATURE_ID" --project "$PROJECT_ID" --data-root "$DATA_ROOT" --json
shiploop workspace get "$FEATURE_ID" --project "$PROJECT_ID" --data-root "$DATA_ROOT" --json
shiploop workspace operations --feature "$FEATURE_ID" --project "$PROJECT_ID" --data-root "$DATA_ROOT" --json
```

Automatic cleanup defaults off. With user approval, CAS-update `policies.workspaceCleanup.enabled: true`, preserving other settings. Deploy and restart a Host containing the cleanup Runtime first. Scans include historical delivered Features; enabling the policy does not prove removal.

Inspect `workspace.cleanup_evaluated` events or Batch progress logs: `cleanup_disabled` means policy disabled; `push_not_confirmed` means missing formal push evidence; `stop_unconfirmed` / `occupancy_active` require stop/ownership resolution; `tracked_changes` / `untracked_changes` / `dependency_content_protected` / `ignored_or_directory_protected` protect contents. Resolve the actual reason without forced deletion, lock removal or metadata edits.

`node_modules` remains protected; symlinks from another worktree may depend on it. Manual discard is a separate flow: review `workspace discard-preview`, obtain content-discard authorization, then submit `workspace discard`. Verify workspace `cleaned`, terminal cleanup operation and actual directory removal together. Branches/history remain; failed cleanup does not change successful Feature delivery.

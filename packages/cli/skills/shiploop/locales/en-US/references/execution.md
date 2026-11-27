# Execution, Idempotency and Control

## Git Naming

Core freezes Feature `branchName` at creation, e.g. `feat/p01/f02-project-storage`.
The prefix uses persistent Phase/Feature codes; the bounded ASCII title slug falls back to `feature`.
Inspect it through `feature get/list --json`. Renaming titles, revising plans or moving Phases does not rename Git refs.
New Task commits use `T001: Task title`, based on the persistent Task alias. Core commits after verification;
the model must not commit/push itself. Existing workspace branches, commits and durable commit intents remain unchanged.
A branch name does not prove DAG dependency code has been integrated.

## Task Languages

Production preview/resume automatically aggregates offline readiness gaps for Profile, local checks,
Git identity, model registration, preferred credentials, tools, artifacts and selected Skills.
`execution_preflight` carries stage/reason/featureId/taskId; `preflight_failed` preserves this list
in error details.blockers. Do not bypass it by creating another Run or editing SQLite.
No command, credential refresh or model request is made. Local credentials do not prove online readiness.
`budget_usage_unconfirmed` means unknown resource accounting, not exhausted quota or zero usage.
Check identity covers the Feature's applicable checks; immutable old policy evidence preserves legacy approvals.
Declare languages as actual language arrays: ["typescript"] or ["typescript","sql"]. Frameworks such as React/Electron are not languages. Use [] for documentation/unknown languages. Omitted means empty; up to 16 items, each 1–64 characters, trimmed, lowercase, deduplicated and sorted.
Nonempty languages affect plan/input identity and Prompt standards. Changes require formal plan revision/approval, not label edits/SQL. Existing Tasks are not guessed automatically.

```bash
shiploop execution preview --project "$PROJECT_ID" --feature "$FEATURE_ID" --input execution-budget.json --data-root "$DATA_ROOT" --json
shiploop execution start "$FEATURE_ID" --project "$PROJECT_ID" --input execution-budget.json --preview-digest "$PREVIEW_DIGEST" --confirm --command-id "$COMMAND_ID" --data-root "$DATA_ROOT" --json
```

Same commandId/content replays; different content gives conflict/idempotency_key_reuse.
Top-level preview status ready or authorization_ready permits submitting execution authorization.
With authorization_ready, integration_not_ready is deferred: after authorization, the scheduler
validates predecessor deliveries and prepares the DAG baseline before starting the dependent Feature.
Do not treat that entry in blocked as a hard blocker. A root Feature may legitimately deliver with
integrationId=null. Top-level blocked requires resolution first; a preview never starts execution.
A new ID for an active Feature gives conflict/execution_in_progress. After timeout query receipt get "$COMMAND_ID".

```bash
shiploop execution pause --project "$PROJECT_ID" --run "$RUN_ID" --revision "$RUN_REVISION" --command-id "$COMMAND_ID" --data-root "$DATA_ROOT" --json
shiploop execution cancel --project "$PROJECT_ID" --run "$RUN_ID" --revision "$RUN_REVISION" --confirm --command-id "$COMMAND_ID" --data-root "$DATA_ROOT" --json
shiploop execution recovery --project "$PROJECT_ID" --run "$RUN_ID" --data-root "$DATA_ROOT" --json
```

Never stop/recover by PID, lock deletion or session deletion.
New input preparation freezes the global locale; existing execution input keeps its language. Native resume must pass input identity checks, not silently mix languages. Legacy inputs without locale retain their original Chinese runtime behavior.
# Continuous Phase Execution and Check Scopes

Select a Phase in one preview/start authorization; maxConcurrentWorks=1 follows the DAG serially.
Tasks run local checks and commit; Feature closeout runs its own checks, repairs up to
featureAutoFix.maxRepairs, delivers and optionally auto-pushes. Normal closeout and retry-final
do not introduce an owner approval when no explicit human hold or approval item exists.
Phase acceptance remains separate. Budget and deadline limits still apply.

Use policies.verification.featureChecksByFeature to map Feature IDs to confirmed check keys.
After approving a Planner candidate, use `taskIdMapping` from the receipt to find the applied Task IDs.
Register confirmed check IDs under `policies.verification.taskChecksByFeature.<Feature ID>.<Task ID>`.
When enabled for a Feature, preview blocks unbound Tasks. Feature verification includes the bound Task checks
and any explicit Feature checks. New test files may be created during implementation.
Read the current configuration and revision with `config get`, preserve unrelated fields, and use `config update --revision <n>`.
A configured map never falls back to another Feature or global scope. Task checks bind Task IDs
through requirementRefs; module checks reserved for Features are excluded from Task execution.
After policy changes, refresh affected unexecuted plan approvals and preview again.
Resolve verification_policy blockers before starting a model.

## Feature Concurrency and Leaf Finalization

A stopped Task paused by a non-code verification failure can recover through `execution resume --run` without a Host restart. Core observes process absence and verifies only that Run's resource/workspace ownership, recording and check evidence. Changed code requires new checks; historical failures and cumulative budgets remain. Active or unknown processes and stale ownership remain blocked. Online recovery does not scan or interrupt peer Features. Resume a paused multi-Feature Batch one Run at a time rather than issuing another execution start.

A historical cancelled Attempt caused by graceful Host shutdown may retry in a new Session only after verifying its `service_close` settlement, paused Run, stopped process and unchanged ownership. Incomplete recordings remain historical gaps; explicit user cancellation is never eligible. Slow startup recovery can use `host start --start-timeout-ms 300000`; the default remains 15000 milliseconds.

Set policies.executionLimits.maxConcurrentWorks (1–16) in project shiploop.yaml.
Preserve the other executionLimits fields, sync through config update/watch, then preview again.
An optional budget concurrency.maxConcurrentWorks declaration checks the effective policy; it never changes it.
Replaying an issued command preserves its receipt despite later settings changes.
Features use separate worktrees; Tasks remain serial within each Feature. DAG readiness and resource ownership bound actual concurrency.
Predecessor baselines use fixed delivery SHAs. Repository metadata writers queue without stealing retained claims.

Each succeeded Batch merges its scoped leaves, including a single leaf, using its authorized members and delivered ancestors.
Adding a draft successor does not prevent old Batch closeout or authorize that successor. Final Phase approval still requires the candidate to cover all leaves of the current Phase DAG.
Feature closeout wakes Host scans; background compensation remains. Integration creates no coding Run, Phase approval, main merge or main push.
Phase leaves delivered in separate Batches remain outside this final Phase summary entry point. Shared upstream Features may be delivered in earlier Batches; their fixed SHAs and ancestry remain verified.
The candidate status ready_for_phase_approval proves that candidate's merge and checks passed, not that a Phase with added Features is approvable.
Queued successors still receive automatic DAG integration before coding; manually created repair branches are never adopted implicitly.
execution batch-delivery --json exposes finalization identity, revision, status, reason and repair authorization.
execution finalize explicitly requests closeout; replaying its commandId never replays Git writes.

Bind required non-project check keys in policies.verification.phaseChecksByPhase.<phaseId>.
Combined verification unions those checks with leaf-local Feature checks, never the full project fallback.
Cover actual Main/Client/IPC composition, migration registration and cross-module contracts.
Conflicts, uncertain stop and interrupted candidates preserve the workspace. reconciliation_required does not authorize another merge.

## Batch Conflict Authorization

execution repair-authorize <batchId> --project <id> --revision <int> --input <json> --confirm
records a grant for a persisted merge_conflict/integration_conflict candidate.
The JSON supplies phaseId, batchId, candidateId, expectedCandidateRevision, exact writablePaths,
and budget: remainingAttempts (at most 3), remainingTokens, remainingRuntimeMs and deadlineUtcMs (integers).
Optional strategy supplies runtime/provider/model; otherwise the current high strategy is frozen.
Never supply secrets, directory patterns, Git metadata or SQLite paths.
The command checks candidate CAS, fixed deliveries, real conflict paths, stopped processes, scope and policy.
It retains the original failure and accounting. authorized/runtimeExecuted=false proves only that the grant was recorded.
The grant itself does not start GitAgent. To execute, use a new commandId:

```bash
shiploop execution finalize "$BATCH_ID" --project "$PROJECT_ID" --phase "$PHASE_ID" \
  --revision "$BATCH_REVISION" --repair-authorization "$AUTHORIZATION_ID" --confirm \
  --command-id "$REPAIR_COMMAND_ID" --data-root "$DATA_ROOT" --json
```

Each grant admits one supervised GitAgent invocation with the frozen strategy (default high), without automatic retry or fallback.
Child reservations remain bounded by parent Batch capacity. Coding Run counters and old failure evidence are retained.
Core checks exact modified paths and protected bytes/refs/index, confirms stop, runs checks, commits through the controlled service,
continues the frozen merge order and verifies the final composition. A new candidate preserves the original blocked candidate.
Phase owner approval remains explicit; no automatic main merge/push. Further conflict, failed checks, uncertain stop or Host interruption preserves the workspace.
There is no general Batch reconciliation command yet. Query the original receipt; never blindly retry writes, delete locks/worktrees or edit SQLite.

## Reverify An Already Merged Batch

Query `execution batch-delivery <batchId> --project <id> --json` first. When
`finalization.reverifyAvailable=true`, use its candidateId, candidateRevision,
integrationCommitSha and verificationScope:

```bash
shiploop execution finalize "$BATCH_ID" --project "$PROJECT_ID" --phase "$PHASE_ID" \
  --revision "$BATCH_REVISION" --reverify-candidate "$CANDIDATE_ID" \
  --candidate-revision "$CANDIDATE_REVISION" --candidate-commit "$TESTED_COMMIT_SHA" \
  --confirm --command-id "$COMMAND_ID" --data-root "$DATA_ROOT" --json
```

Use a full SHA: either the original merged commit or its single direct repair child in a clean workspace.
Core checks Batch/candidate CAS, the source Git operation, fixed leaves, original checks and stopped writers,
then acquires resources and runs checks only. A new candidate preserves the original failure.
The same commandId replays without repeating checks. No merge, coding Run, delivered Feature or model is restarted.
Owner approval via `phase delivery-approve` is still required. This does not resolve merge conflicts or uncertain stops,
and cannot be combined with `--repair-authorization`.
Dependency preparation reuses only complete npm/pnpm trees matching manifests, lockfiles and installation records.
Without a verified source, it reports package names and check keys rather than installing over the network.

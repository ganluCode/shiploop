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
A configured map never falls back to another Feature or global scope. Task checks bind Task IDs
through requirementRefs; module checks reserved for Features are excluded from Task execution.
After policy changes, refresh affected unexecuted plan approvals and preview again.
Resolve verification_policy blockers before starting a model.

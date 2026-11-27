---
name: shiploop
description: Initialize ShipLoop projects, write PRDs/designs, plan Phases/Features, and operate execution, acceptance, approval, delivery and recovery.
---

# ShipLoop Project Operations

ShipLoop owns project, Phase, Feature, Task, execution, acceptance, Git, evidence and runtime state.

## Required Boundaries

- Query/change business state only through the shiploop CLI or HostClient. Never directly edit core.sqlite, Feature YAML, Task JSON, receipts, sessions or generated acceptance reports. Never bypass services with SQL.
- Use graceful control/recovery, not kill, lock removal or session deletion.
- Retain commandId for writes. On network timeouts query the original receipt before generating another ID. Read current revision and use CAS.
- accepted is submission, not completion. passed, completed, delivered, owner approval and Phase acceptance are distinct facts.
- Verify structured results/evidence; model text saying "done" is not business truth.
- Follow the global locale (default en-US; also zh-CN) for explanations/replies. Preserve commands, IDs, enum values and quoted user/source content. Honor an explicit deliverable language.
- Create new PRDs, designs and Phase planning documents directly in the unified managed workingDirectory returned by project documents, outside the source repository and Feature worktrees. Commands may run from any directory using the project ID. Do not manually create worktrees/development branches or switch branches for these documents.
- Feature creation freezes branch-name metadata, not the dependency baseline. Define and verify the DAG first; Core prepares development branches/worktrees from verified predecessor delivery SHAs during authorized execution. Never infer the base from numbering, the current branch or a manual candidate.

## Variables and Workflow

```bash
export DATA_ROOT="/absolute/path/to/shiploop-data"
export PROJECT_ID="<project-id>"
export PHASE_ID="<phase-id>"
export FEATURE_ID="<feature-id>"
```

Prefer --data-root "$DATA_ROOT" --json for automation.

Before writing requirements/designs or planning, read [documentation conventions](references/documentation.md) and query `project documents`. PRDs/designs default to the managed project data directory, independent of source branches; repository docs remain a compatibility source. Init neither writes PRDs nor automatically scans docs to start planning.

1. Start/check Host with shiploop host start/status.
2. Preview project init, then confirm explicitly.
   Command: `shiploop project init "$REPO" --confirm --name "Project name"` (omit --name for an existing binding).
3. Configure Runtime/Provider/Model and private credential references.
4. Create Phase, import/plan Features, review and approve the plan.
5. execution preview first; authorize execution start using --confirm --preview-digest.
6. Retain Batch/Run/Attempt/Session/Receipt IDs.
7. Observe queries/events with targeted evidence, not whole-log scans.
8. Verify Task/Feature/Phase separately; owners must explicitly decide manual gates.

## Recovery

Same commandId/parameters replays the receipt; changed content conflicts (idempotency_key_reuse).
An active Run for a Feature conflicts with a new execution (execution_in_progress).
Use receipt get, then Run/Batch queries after timeouts. Inspect execution recovery before choosing resume, retry-final or new execution; they are different operations.

## DAG Integration and GitAgent Repair

- Feature dependency completion is not code integration. Successor Features may start only from a Core-published integration baseline and delivery SHA.
- GitAgent repair is authorized by Core and consumed by the default Host consumer. A Runtime result of `modified` means a candidate was produced; it does not mean candidate verification, Git commit, or successor unlock succeeded.
- Candidates must pass independent verification, controlled Git commit, `integrationResult` publication, and successor-baseline binding. Unknown stop state, owner/version drift, or unsettled resources remain blocked; never delete locks, edit the database, or release leases manually.
- Models must not commit, merge, push, edit official metadata, or operate SQLite directly. Formal Git delivery still follows `auto_push` and Core approval/acceptance boundaries.
- See [execution](references/execution.md) for concurrency, Batch finalization and conflict authorization. Batch repair requires `execution repair-authorize`, then explicit `execution finalize --repair-authorization`; authorization is not execution, and Feature auto-fix authority cannot authorize Batch repair.
- Feature delivery or successful push does not prove worktree cleanup. Query `workspace get/operations` and follow [cleanup diagnostics](references/diagnostics.md) to verify policy, retention reasons and final operations. A remaining directory never authorizes forced deletion.

```bash
shiploop project overview "$PROJECT_ID" --data-root "$DATA_ROOT" --json
shiploop phase list --project "$PROJECT_ID" --data-root "$DATA_ROOT" --json
shiploop feature list --project "$PROJECT_ID" --phase "$PHASE_ID" --data-root "$DATA_ROOT" --json
shiploop task list --project "$PROJECT_ID" --feature "$FEATURE_ID" --data-root "$DATA_ROOT" --json
shiploop execution runs --project "$PROJECT_ID" --data-root "$DATA_ROOT" --json
shiploop execution attempts --project "$PROJECT_ID" --data-root "$DATA_ROOT" --json
shiploop execution result-diagnostics --project "$PROJECT_ID" --run "$RUN_ID" --data-root "$DATA_ROOT" --json
```

## Read on Demand

- [UI design](../shiploop-design-ui/SKILL.md): overall layout before detail, visual targets, interaction states, tokens and assets in managed documents; image/Figma links are not automatically bound Runtime inputs.
- [Feature planning](../shiploop-plan-feature/SKILL.md): use the current Harness, real DAG and shared-file ownership; do not start extra models.
- [Configuration files](references/configuration-files.md): create a YAML template and confirm routing/fallbacks before syncing/watching.
- [Documentation](references/documentation.md): conventions and PRD/design templates.
- [Initialization](references/project-init.md): registration and repeated official Skill sync.
- [Providers](references/providers.md): model tiers, private credentials and capabilities.
- [Production Runtime](references/production-runtime.md): retries, auto-fix, auto_push, Feishu and limits.
- [Execution](references/execution.md): start/control/idempotency.
- [Diagnostics](references/diagnostics.md): structured evidence and acceptance.
- [Run Debug](references/debug.md): operational debug switch, active operations, and core-path diagnosis.
- [CLI index](references/cli.md): planning, approval, resources, Git, backup and command families; search relevant sections.
- [Host integration](references/host.md): trusted desktop/cross-language integration.

This Skill provides procedures, not authorization for model calls, execution, deletion, push or approvals. Reuse explicit user authorization; preview unresolved budgets/manual decisions.

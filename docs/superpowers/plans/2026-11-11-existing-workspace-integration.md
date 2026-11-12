# Existing Workspace Integration Implementation Plan

> Execute inline with superpowers:executing-plans; single Agent, no delegation.

**Goal:** Prepare pre-created Feature worktrees from the verified DAG baseline before coding, retaining immutable creation facts and historical evidence.

**Architecture:** Existing DAG integration selects one verified commit, including multi-parent convergence. Workspace preparation retains its original baseline and fast-forwards a clean, unchanged worktree to that commit when necessary. Durable intent, supervised process/stop and HEAD checkpoints make replay verifiable; divergent or dirty worktrees are preserved and rejected. Existing descendants already containing the baseline are reused without mutation.

**Scope:** Workspace preparation ports/application, SQLite preparation journal, filesystem preparer, focused real Git/SQLite tests. No schema migration or direct production SQL edits. Preserve all prior edits. Do not launch unrelated Features or model probes.

- [x] Add failing coverage for pre-created worktree integration, replay, dirty/divergent refusal and source preservation.
- [x] Keep creation baseline immutable; authorize execution baseline separately and persist bounded integration intent/HEAD checkpoints using existing receipts.
- [x] Verify fresh successor worktrees can start at a verified dependency commit that is not on source main.
- [x] Test preparation and claim/restore boundaries; typecheck, boundaries, build once after focused tests.
- [x] Check F02-F06 metadata and physical worktree HEADs read-only; recover F02 through formal control/reconciliation interfaces and the same authorization.

**Review focus:** no branch-name inference; exact frozen SHA; process stop uncertainty retains ownership; replay does not duplicate merge or budget; no mutation of a dirty/divergent worktree; legacy creation baseline/history remain unchanged.

## Verification And Production Audit

14 affected real Git/SQLite preparation cases passed, including integration and HEAD/receipt interruption recovery.
15 reconciliation cases passed. 13 startup cases passed on the first final run; the remaining two passed after
updating outdated fixtures (unique Feature branch names, and Host exit does not release unknown-process quarantine).
Typecheck, boundaries and build/smoke passed. No full suite or live model probe was run.

F02-F06 all have retained legacy planning worktrees at `f0b5a384d9d292a71950dbc45130b8ceed449e91`.
Their physical HEADs match the records and all five worktrees are clean. F03-F06 have no coding Attempts.
These immutable creation baselines remain correct historical facts: each execution receives its verified DAG
baseline at startup; future dependency commit IDs must not be invented or frozen ahead of delivery.

F02 Run `3662c6a7-bea8-424e-b67c-fc5a426cf7e2` now remains paused with `restart_recovery`;
the original unstarted Attempt is interrupted and classified as infrastructure. No lease remains, no new Run
was created, total Attempts remain 1 and Runtime starts remain 0. Recovery reports execution.resume executable.
The existing execution baseline is F01 delivery `af8eacc740530232120cbc2f7b79cc121f25b597`.
Actual branch fast-forward is deferred until authorized coding resumes; no model was started in this repair.

Old Host graceful stop and SIGTERM could not exit because of its orphaned in-memory preflight claim.
Before terminating exact PID 61866, verified its command/start identity, no children, no running checks and
zero unstopped integration processes. No lock, Session or worktree was deleted. Replacement Host
`955e69ba-7ae6-4ada-8649-6a646bf50b92` completed formal startup recovery and is ready.

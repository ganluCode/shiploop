# Concurrent Production Closeout Implementation Plan

Goal: finish the approved Feature concurrency and integration production wiring without starting user workloads.

Architecture: keep Batch concurrency authoritative in project settings; preserve immutable delivery SHAs, CAS, supervised processes and Git journals. Serialize only repository metadata writes. Prepare independent DAG baselines without a global coding barrier. Assemble real leaf finalization and combined verification, preserving manual Phase sign-off and main delivery.

Constraints: single agent; preserve dirty changes; no model calls, production SQL edits, Feature starts, pushes, main merges or production Host restart. Run targeted offline tests and build only.

- [x] Reproduce CLI concurrency declaration mismatch and validate against effective project policy.
- [x] Queue cooperative Git writes with cancellation and bounded waiting; never steal retained/unknown locks.
- [x] Remove unrelated coding admission barriers from DAG baseline preparation; test overlapping successors.
- [x] Assemble default Batch leaf finalization, real merge/verification evidence and Phase approval readers.
- [x] Add automatic candidate preparation after successful multi-leaf delivery, with quiesce and stop recovery evidence.
- [x] Verify merge conflict handling and reject incomplete cross-module registrations; document required integration checks.
- [x] Exercise production-default wiring with temporary repositories and offline Runtime; verify types, boundaries and build.
- [x] Update bilingual operation references and report production activation still pending.

Additional scope: explicit Batch conflict authorization now has a CLI/Host/Core path and immutable grant evidence.
It does not launch a model. The Batch repair execution/commit/re-verification consumer now uses a separate immutable child reservation/usage ledger,
an explicit finalize --repair-authorization command, the production GitAgent authority and supervised Runtime, protected-byte inspection,
controlled repair commit and frozen-order resume. It creates a new candidate and retains the original failed operation/candidate.
It does not reuse a successor Run/dispatch slot or reset coding counters. Unknown stop retains quarantine and blocks shutdown/phase/project lifecycle.
Interrupted candidates retain unknown/inconclusive evidence; automatic Git replay and a general reconciliation command are not claimed.

Project check preparation: desktop-platform shiploop.yaml contains p01-composition and phaseChecksByPhase.
Offline schema/syntax validation passed. A read-only probe correctly rejects the existing F03 Main entry:
projects/storage modules are present but not composed into production startup. No project configuration has been submitted.
User authorized F03 business composition and formal repair tasks. The isolated fix/p01-composition worktree at
/private/tmp/desktop-platform-p01-composition contains the actual Main/SQLite/project IPC/real Client/locale composition fix and contract tests.
The production Main and offline tests now share openDesktopServices; no second same-root owner is acquired.
better-sqlite3 stays external in the Electron bundle. Type checking includes TSX. Electron launch/native ABI remains manual, not claimed tested.
Formal P01-F07 4adbf70b-d5df-452a-b682-c54ec8f1235e has two pending high repair Tasks with fixed existing requirement references;
its managed PRD is phases/p01/features/f07-production-composition-repair.md. F04/F05/F06 remain parallel and F07 depends on all three.
The F07 plan remains draft/unapproved; no execution was started and no historical delivery SHA was rewritten.
Project YAML now contains F07-local Task and Feature checks. Config schema and inline JS syntax validated; production settings are not synchronized.

Validation ledger: real-Git default-assembly success and conflict cases passed; the conflict case exercises grant CAS, expired budget,
uncertain process rejection, supervised fake GitAgent, controlled merge commit, final verification, command replay and Phase approval.
Single convergence-leaf finalization passed. Schema/CLI/Host/check-scope suite: 101 passed. Existing delivery/CLI/Git-queue/runtime suite: 20 passed.
Desktop composition/IPC/settings/Client suite: 25 passed; explicit configured Node 22 local checks: 2 passed. Both repositories typecheck;
ShipLoop build includes temporary Core/Host/CLI smoke, desktop build passed. Closeout-fence regression: 29 passed;
real conflict test also proves unknown process blocks grant, project closeout and Phase close, then replays one authorized repair through Phase approval.
The final candidate query returns the newer repair candidate even when timestamps tie, with its originating authorization ID.
Project check selection confirms each F07 Task selects exactly its own check; the final Phase selects p01-composition.
The complete F03 patch (22464 bytes) is also saved in the managed F07 PRD with expected-hash CAS; it is not dependent on a temporary worktree surviving.
No production Host restart, real model request, push or main merge. No full regression.

Review focus: cancellation while queued; uncertain Git process retaining ownership; changed predecessor SHA/approval; stale Batch/Phase revision; lost wakeup/restart; shared migration/IPC registry changes; no automatic main merge or owner approval.

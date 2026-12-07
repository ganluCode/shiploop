# Work preparation failure settlement and recovery

## Defect

The coding claim consumer registered the Attempt as active before preparing its
workspace. An exception after preparation but before `ExecutionService.start`
only recorded `not_ready`. The unstarted Attempt and its three leases remained
active, preventing pause completion, resume, and Host quiescence indefinitely.
This failure path is reproduced offline; the original exception that left the
December 4 production Attempt behind is not established by retained logs.

## Change

For a preflight Attempt with no invocation, Session, start timestamp, process
identity, or unresolved workspace operation, publish bounded failure evidence
and use the existing preparation-failure lifecycle transaction. Recheck pending
workspace operations in that transaction. Release unstarted leases, classify
the attempt as infrastructure, retain failure history, and clear the in-memory
activity only after durable settlement. Uncertain launches retain occupancy.

## Verification

- Focused preparation, integration quiescence, and Host stop tests: 23 passed.
- Production build, built-entry/CLI lifecycle smoke, boundaries, diff checks passed.
- Full typecheck still reports two errors in the pre-existing untracked
  `planning-runtime-configuration.test.ts`; this change introduces no remaining
  reported type error.
- An additional recovery/Planner test run reported two Planner retirement
  failures (`planning_retirement_process_unconfirmed`). They remain unresolved;
  they are not counted as passing verification of this repair.

## Production recovery (2026-12-04, Asia/Shanghai)

- Enumerated all projects and Run pages: only desktop-platform Run
  `2cbd8f30-c999-4cc8-8834-0a1349020b4c` was active; it was already pausing.
- The old Host failed official graceful stop and SIGTERM. Rechecked exact PID
  52240, process birth/command, absence of child processes, and 19 stopped
  Sessions before terminating that specific unresponsive Host. No database or
  lock files were edited or removed.
- Built production artifacts are the installed CLI symlink target. Official
  Host start acquired the writer lock, reconciled the unstarted claim, released
  its three leases, and returned ready as instance
  `18d7724e-4ef7-4381-85cb-d5d7b437a1cc`.
- Official resume command `1c7fb4b5-edbc-427d-bb71-14ee77b3f9d4`
  resumed the original Run at revision 90, preserving completed Tasks/history.
- T013 Attempt 4: `e486a798-2c51-427b-98de-f323c2bac4f2`.
  Pi Session `9bb52d32-4f73-4d75-b8f1-11e2a8724bb6` was started;
  its recording watermark reached 96. This establishes execution, not acceptance.
- A later official `task status` confirmed T013 `passed=true` and
  `effectivePassed=true`. Its controlled commit/push completed at commit
  `9dcb3472c5658f1d128b2812b67f22fd53b95724`. T014 subsequently started
  Pi Session `63bef7d6-451b-4df8-a395-231d25cd4893`, recording watermark 96.
  The Feature/Phase as a whole is still running, not accepted or delivered.
- Global `maxCodeAttempts=6` means first execution plus five reworks. T013's
  explicit strategy also has 6; its original runtime/model configuration remains.
  The project's execution-limits policy still overrides the global policy group.

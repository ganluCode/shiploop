# F12 View handoff and stopped verifier recovery

The delivered UI is merged into F12 at 5b811e9. The old integration tests used
react-test-renderer against DOM-dependent resizable panels and still expected
the previous diagnostic-only surface. The actual View also mapped execution and
evidence deep links to overview. The F12 worktree now uses DOM interaction tests
and independent contract projections, preserves all state and fact axes, and
routes those links to the correct pages.

Production composition now connects the existing Feature catalog and metrics
services through project-authorized Main IPC and validated Preload clients.
Files use the existing file/editor/recovery IPC and a project-window controller.
Artifacts consume the current Task's public evidence references and bounded,
authorized body reader; this is not an inventory of all managed project documents.
Metrics refresh is explicit where push invalidation is unavailable.

Strict editor/layout type contracts and test fixtures were repaired. The scoped
test runner now constrains Vitest discovery to exact confirmed targets while
retaining repository configuration; a same-stem .test.tsx cannot accidentally
enter a .test.ts-only authorization. Unexpected/empty/skipped coverage still fails.

Validation: F12 pnpm build passed; affected-module regression passed 192 tests;
final composition/tooling regression passed 86 tests. Official t007 and t008
checks each passed 14 tests. The full F12 union still requires the pending
packaging Task's packaging.test.ts; its absence is not treated as a pass.

The first formal resume (0c9a6137-16f3-4a72-890c-b067ec54e1ab) was rejected with
occupancy_unresolved. Debug evidence traced it to stale_recovery_identity while
reconciling the old interrupted verifier against a newer Task execution version.
The current failed code verifier had released leases, but the restarted workspace
remained quarantined and was not selected by online failed-verifier recovery.

The recovery fix selects only the latest failed code verifier of a paused Run,
verifies the current workspace writer, stopped Session, persisted verifier
process census, artifacts, Git ancestry and stable content, then retains the
workspace and returns the Task to pending. It never converts failed checks to
passed or resets counters. Old stopped observations can be treated as superseded
by a newer stopped code-verification failure, but cannot release that writer's
resources. Uncertain verifier stop remains a blocking gap even with no Runtime
leases. Tests cover stopped/released/unknown/active/stale states and history.

T003 maxCodeAttempts was formally changed from the default 3 to 4 by command
36ce88b4-27ee-4ad2-b8bb-87067840dc27, Task revision 26 to 27. Runtime, provider,
model, fallback configuration and time limits were retained. No Batch quota or
counter reset, direct production SQL update, lock deletion or worktree removal.

Further validation exposed two additional boundaries. A released Runtime must
retain its immutable null process identity; its stopped Session result is carried
in the existing stopEvidenceRef field, while verifier process identities are
checked independently. Seven focused recovery cases and eight existing stop/
diagnostic cases passed, including a pre-existing restart fence.

The next formal request (77db2513-0e99-4876-bd31-6a2fdb854e90) passed the identity
checks but correctly retained quarantine with workspace_output_limit and
workspace_recheck_output_limit. Although the filesystem scan excluded node_modules,
Git enumerated every ignored dependency path before filtering, exhausting the
eight MiB output budget. Untracked/ignored enumeration now excludes those paths
at Git's pathspec stage. Tracked dependency files still enter the index/content
inspection; other ignored files retain their preservation and race checks.

All 23 workspace inspector tests passed, including large dependency enumeration,
tracked dependencies and ignored-file changes. A bounded read-only inspection of
the actual F12 worktree completed at HEAD 5b811e9 with codeDigest
3cae60f1e5f3a48bfb23519a5c7746085788c2142ff9607988025335860e02e1,
excludedDependencyPaths=[node_modules]. Host/CLI build smoke passed again.

Final deployed Host instance: 00475aec-6a08-4259-8e0b-e35ccb2c78d9.
The initial submission of command 0bf0a1f2-e5bb-4622-b131-05558b6e3536 returned
outcome_unknown before a receipt existed. Read-only receipt and control queries
confirmed receipt_not_found and the same paused Run, then the same command ID
was replayed. It completed resumed at Run revision 75, without a new Run.

T003 Attempt 15e29454-e9a2-4c21-8db2-7c9be51fbfcd (number 7) owns the current
leases. Session b763b3d6-284a-4cb8-b65e-b6bbbb50e230 actually started at
2026-11-17T14:10:36.296Z, executionState=running, with recordingWatermark=32.
The seven already-passed Tasks remain passed. This confirms execution recovery,
not T003/F12 acceptance; the packaging Task and final verification remain pending.

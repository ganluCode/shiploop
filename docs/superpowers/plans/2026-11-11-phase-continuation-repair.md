# Phase continuation repair

Goal: run an authorized Phase through its DAG, local Task checks, Feature checks,
bounded automatic repair and delivery, without introducing a final owner gate per Feature.

Use the existing Host scheduler, command receipts, CAS and Git delivery. Keep legacy
`featureChecks` compatible; add `featureChecksByFeature` for explicit independent scopes.
An explicit map must contain the current Feature (no silent global fallback).
Task selection excludes all Feature-only checks. Missing scope fails before Runtime launch.
Retry-final keeps existing pending/rejected/stale approvals and manual holds, but does
not require an approval when none was requested. Preserve history and budget counters.

1. Add failing tests for per-Feature scope, cross-Feature isolation and finalization
   without an invented approval; preserve explicit approval coverage.
2. Implement policy validation, scope selection and retry-final approval consistency.
3. Supply an external, trusted local-test runner with explicit paths and nonempty test
   evidence; configure P01 F02-F06 through the official project settings interface.
4. Refresh affected plan approvals through the official interface after inspecting the
   unchanged plan digests. Do not create a Batch or invoke a model.
5. Run affected tests, typecheck, boundaries and build; restart only an idle Host;
   verify F02 and Phase previews. No full repository regression in this repair.

Execution: single Agent, preserve existing work, no direct production SQL writes.

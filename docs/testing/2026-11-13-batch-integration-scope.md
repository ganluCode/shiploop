# Batch Integration Scope

A completed coding Batch automatically merges and verifies its delivered leaves.
Its input scope consists of its authorized members and their delivered ancestors.
Adding a draft successor to the Phase does not prevent that Batch from closing out,
and does not authorize execution of the successor.

Feature closeout and finalization-only completion wake the Batch finalization
runtime after dispatch settlement. A wake received during an active scan schedules
an immediate follow-up scan. The existing 30-second compensation scan, durable
command identity, Git journals, process-stop checks and failed candidates remain.
A merge conflict is retained for explicit repair authorization; it does not start
a model automatically.

Phase approval remains a separate operation. It reads the entire current Phase DAG
and rejects a candidate that omits a current Phase leaf. The historical candidate
status `ready_for_phase_approval` means that candidate's integration and checks
passed; it does not imply that the entire current Phase is eligible for approval.

Within a running Batch, queued successors still obtain their dependency baseline
through the DAG integration service before coding is admitted. This change fixes
completed-Batch integration and wakeups; it does not introduce a shared eager
integration cache for multiple successors, nor automatically adopt arbitrary
manually created repair branches.

## Desktop P01 Manual Candidate

The existing `fix/p01-composition` candidate at `c82abf2` contains the fixed F04,
F05 and F06 delivery commits plus the saved composition repair. Its conflicts
were resolved and committed. It has not been merged into main or registered as
a formal F07 delivery. F07 remains draft and must explicitly consume the repair.

## Targeted Regression

- `test/modules/execution/parallel-leaf-production.test.ts`: real temporary Git
  repositories and SQLite, offline Runtime; success, conflict repair, single leaf,
  and a draft successor added after concurrent delivery. The last case must still
  create a verified candidate, reject Phase approval, and leave the future Task
  pending. Command replay and unchanged main are checked.
- `test/modules/execution/batch-finalization-runtime.test.ts`: scan coalescing,
  shutdown, independent Batch failure and wakeups arriving during active scans.
- Existing Batch leaf and lifecycle tests cover immutable evidence and scope gates.

No production SQL mutation, model execution, automatic Phase approval or main merge
is part of this validation.

## Results

- Batch runtime, leaf and lifecycle tests: 13 passed.
- Batch CLI, Host contract and query tests: 22 passed.
- Four production Git scenarios verified across targeted runs. Normal and conflict
  repair passed in the first run. Single-leaf and draft-successor assertions first
  exposed a test query selecting another Batch's integration workspace; after
  binding the query to the returned candidateId, both passed in a targeted rerun.
- ShipLoop production build and Core/Host/CLI smoke passed. Boundary checks passed
  for 655 production files; git diff whitespace checks passed.
- Whole-workspace typecheck passed after the existing Runtime failure test fixture
  supplied explicit usage: null. Runtime classification and Batch wakeup tests
  passed together (12 tests).
- Desktop manual candidate: typecheck passed, 130 related tests across 17 files
  passed, build passed. All three delivered SHAs are ancestors of c82abf2 and no
  unresolved Git conflicts remain. This does not complete the remaining Main
  composition work or formal F07/Phase acceptance.
- Initial validation left the existing production Host running. The owner then
  requested a source commit and a graceful Host restart as a separate operation.

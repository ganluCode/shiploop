# P02-F12 final commit path scope

## Evidence

- Run `2699de29-6551-4df3-9f40-db384f09aaaf` failed at revision 84 with `invalid_allowed_paths`.
- The final Task verification passed, its controlled Task commit succeeded, and the Feature check passed before the final commit was rejected.
- The worktree had 618 tracked files and no uncommitted changes. Finalization authorized every tracked/untracked source path, unlike Task commits which already select only changed paths.
- The controlled commit service rejected more than 512 authorized paths or more than 32 KiB of serialized path names, before creating a Git operation.
- Formal recovery reported no held/quarantined leases and no pending Git operations. The historical failed Run must remain failed; recovery uses the formal finalization-only retry.

## Fix

- Feature finalization intersects inspected source evidence with the driver's staged and unstaged paths. Full-source verification still covers all delivered source, including unchanged files and hidden changes.
- Remove the independent 512-path and 32-KiB authorization-list caps. Keep duplicate/path/exclusion validation, bounded inspection, process supervision, batching, stop evidence, source/index verification and approval/CAS fences.
- Regression coverage uses a repository with more than 512 tracked files and an actual commit with more than 512 changed paths and more than 32 KiB of path names, including idempotent replay.
- Preserve `readFinalizationFence` when the existing test fixture wraps `readFacts` for Phase Batch coverage, so approval-drift tests exercise the production CAS fence.

## Deployment and recovery

- Controlled commit regression: 38 tests passed, including over 512 changed files and idempotent replay. Finalization regression passed its unchanged cases and large-repository case; approval-drift was rechecked after preserving the test wrapper's original fence.
- Typecheck and build, including Core/Host/CLI smoke, passed.
- First formal retry command `b6995050-c90f-436c-bd88-1143c18e21f0` created model-free Run `47909576-e0fd-4325-9498-e15f18a48e63`. It exposed an independent self-renewal bug: the 15-second `Finalization.renew` at `2026-11-17T15:16:01.455Z` changed the resource row revision/expiry while the authority fence hashed the entire row. The Run failed with `authorization_changed` and no model starts or new coding Attempts.
- The fence now ignores renewal bookkeeping while retaining resource identity, owner/version, state and whether the lease is currently valid. Expiry and manual holds continue to change the fence.
- A pending no-change intent also needs safe recovery: unchanged HEAD and candidate tree may settle as `no_change` only after original source evidence, index, stop, approval and CAS checks. A pending nonempty commit still reports `not_executed`; this change does not claim that a commit ran.
- Focused renewal, lost no-change receipt, original pending commit, mismatched commit, source drift and approval drift regressions passed. Final typecheck/build passed again.
- Formal retry command `39fb7531-a222-4467-bfdf-205824f5c628` created Run `ecdebfa3-d0ed-46b4-b68e-ee3ed828359e`, reusing the current valid checks and reconciling the pending intent. At `2026-11-17T15:34:32.077Z`, the Run and Batch were `succeeded`, Feature was `completed` with delivery `succeeded`, all 9 Tasks passed and the Feature check reported 149 tests. Git operation `75ebe8f6-2b3e-48b5-a298-c641cc382d33` settled `no_change` at the existing Task commit `815a7c9df860c7beefdf0b697f849ff699355d76`. Attempt/runtime counters remained 113/114; no new coding or model invocation occurred.

No direct production database edits, historical evidence changes, worktree removal or model probes are part of this fix.

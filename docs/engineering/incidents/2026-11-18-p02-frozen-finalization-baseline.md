# P02 finalization must use the frozen baseline

## Evidence

Finalization command `464642af-20ec-41bf-92d2-3d8b90f26874` for desktop-platform P02 returned `target_head_drift`. The bound source checkout had advanced to its UI design branch while the delivered leaves and authorized target SHA remained fixed. No candidate was created or approved by that command.

## Cause and correction

`batch-delivery.prove` read default checkout facts rather than facts for the authorized target SHA. The integration workspace also required source HEAD to equal its frozen base before preparation. Neither requirement represents a change to the frozen merge input.

Read facts for the frozen target SHA and verify that object exists before creating the detached integration workspace. Continue to validate repository identity, a clean source checkout, metadata locks, owner/fence receipts and unchanged source snapshots during integration. Do not retarget the integration to the current branch.

## Verification

The new real-repository regression failed before the correction (`blocked` instead of `ready`). After correction, both delivery test files passed: 7 tests, including frozen-object facts, missing/invalid objects, dirty source, metadata lock, conflict retention and source/index/ref preservation. The advanced-checkout regression verifies that the later source-only file does not enter the integrated candidate. `npm run build` and `git diff --check` passed. The production Host was gracefully stopped with external exit/lock/discovery confirmation and restarted as `0f9531a3-b051-46c5-b8ca-4d49a59aa7a6`.

P02 itself is not approved by these checks. Missing Phase integration tests and the independently reproduced Electron installation-manifest startup rejection are tracked in supplemental P02-F13 (`b6500edc-d192-4619-9dc5-5877b2c54366`), dependent on the delivered F12. Phase acceptance must test and approve the resulting fixed candidate separately.

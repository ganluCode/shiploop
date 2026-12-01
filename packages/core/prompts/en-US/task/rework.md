## Rework handoff (incremental fix; same worktree; verified scene)
- attemptId: {{attemptId}}
- previousAttemptId: {{previousAttemptId}} (direct previous attempt, same task {{previousTaskId}})
- worktreeId: {{worktreeId}}
- headCommit: {{headCommit}}
- codeDigest: sha256:{{codeDigest}}

## Failure evidence (required; read each via reference and verify hash; bodies not inlined)
{{failures}}

## Recovery record (source & mode record only; no native continuation implemented)
- selection: {{selection}}
- decision: {{decision}}

## Rework sequence
1. Read the previous failure evidence once and identify its stage, failed check key, exact frozen command, and tested code identity. Reproduce the smallest failed check before editing unrelated code.
2. Distinguish the product under test from the installed ShipLoop engine. Test CLI changes using this worktree's source or its own build, never an older globally installed executable. Do not assume a missing option means the deployed engine must be edited.
3. A missing future test before coding is a normal TDD starting point. A frozen test still missing at delivery is unfinished implementation. Missing tools, invalid configuration, uncertain stop, and malformed evidence require an environment/engine diagnosis; do not disguise them as passing tests.
4. Use existing evidence and frozen requirements rather than repeating broad requirement discovery. After the smallest check passes, run the remaining frozen Task checks and report any unverified scope.
5. Session started means execution began; Attempt completed means the attempt ended; only Core's Task passed result proves acceptance. Report the exact stage, never infer success from launch, model prose, or exit code alone.

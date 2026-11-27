# Read-only probe Artifact growth

## Evidence

Read-only workspace inspections used `confirmWorkspaceProcessIdentity`, publishing
one permanent `workspace_evidence` Artifact for each supervised Git subprocess.
An inspection can launch 22 subprocesses. Integration prerequisite fact reads also
published `integration-fact-process` per process. On November 17, the production
database contained 1,201,210 workspace evidence rows and 47,335 integration fact
process rows. Samples of workspace evidence contained only process identities.
These counts do not imply every workspace evidence object is disposable.

Upgrade rollback packages copy retained Artifact bodies. Earlier interrupted
backups left three staging directories and three SQLite snapshot directories,
amplifying the small-file and backup overhead.

## Change

The production workspace/recovery inspectors, recovery Git facts reader and DAG
delivery facts reader now use `createProbeProcessAdapter`. It accepts only the
supported read-only Git commands, disables hooks, optional locks and lazy fetch,
and durably writes active process identities under `probe-processes/` before
release. It removes an identity only after both result and stopped evidence
confirm the group is absent. Admission failures and uncertain stops retain their
evidence. The underlying output and result promises remain unchanged.

Mutating Git operations still use existing durable operation/lease/Artifact
evidence. There is no schema migration and no change to model execution limits.

## Temporary backup cleanup

`scripts/cleanup-abandoned-upgrade-backups.ts` takes the normal Host writer lock
and reads SQLite without modifying it. It defaults to preview. It selects only
strictly named old-version upgrade staging/snapshot directories older than one
hour, with no published manifest. Active execution refuses cleanup. Complete
backup packages, live Artifacts, locks, Sessions and worktrees are excluded.

```sh
shiploop host stop --json --confirm-timeout-ms 30000
node scripts/cleanup-abandoned-upgrade-backups.ts --data-root "$HOME/Library/Application Support/shiploop"
node scripts/cleanup-abandoned-upgrade-backups.ts --data-root "$HOME/Library/Application Support/shiploop" --apply
shiploop host start --json --start-timeout-ms 300000
```

The six abandoned copies were removed. Available space measured immediately
before/after was approximately 42/45 GiB. All complete backup packages and live
Artifact records/bodies were preserved. Historical live evidence compaction is
still outstanding and must use reference-aware retention rather than deletion
by kind. Old complete backups still require a separately chosen retention policy.

## Validation and limits

Focused tests cover repeated real Git inspections without persistent probe
residue, frozen baseline reads, durable identity-before-release, uncertain stops,
disagreeing stop observations, admission failure, rejected mutations and strict
temporary-backup selection. Typecheck, boundary checks and build smoke passed.

The full existing workspace inspector suite has three failures whose assertions
still expect node_modules contents to be included. That existing dependency
exclusion behavior was not changed here. The relevant stop/probe cases pass.

One production start exceeded 120 seconds and the launcher reclaimed its candidate.
The next direct official Host entry reached ready; this establishes a startup
budget overrun, not a proven Promise deadlock. Deployment must verify readiness
with an adequate startup budget and must not resume paused F12.

Final deployment used the 300-second CLI budget and reached ready at
2026-11-17T01:40:18.995Z, instance f28b45ab-5358-451b-82c2-38c28c14652f.
F12 remains paused at revision 74; there are no queued/running Runs. The final
disk reading was approximately 49 GiB free; concurrent system reclamation means
the full change cannot be attributed to this cleanup. Three probe identity files
left by the timed-out candidate were retained, not treated as confirmed stops.

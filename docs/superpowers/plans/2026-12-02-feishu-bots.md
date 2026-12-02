# Multiple Feishu Bots Implementation Plan

**Goal:** Manage multiple private Feishu bot credentials through HTTP, HostClient and CLI, and route project notifications to selected bots without resending already confirmed destinations.

**Architecture:** Keep credentials in private pi/auth.json using its existing cross-process lock and atomic writes. Public responses contain only redacted metadata. Extend the existing Feishu policy with botIds (default: legacy default bot). Migration87 adds notification_deliveries.destination_progress for fenced destination checkpoints, preserving the final-receipt invariant across retry/restart; no extra database or per-event files. Webhook delivery remains at-least-once if the remote server accepted a request but its response was lost.

**Tech Stack:** Existing TypeScript, Node, Vitest, Host HTTP/HostClient/CLI and SQLite adapters; no new dependency.

## Verification Result

Implemented all tasks below. Eight focused test files / 48 tests passed; production package build and CLI/Host smoke passed. Full-root typecheck still reports pre-existing P09 test/helper errors, not declared passed. Two existing production compilation errors (obsolete preparer type reference and missing contextual adapter types) were corrected without runtime changes. No production restart, real notifications or credential edits performed. Desktop UI remains out of scope; typed HostClient endpoints are ready for integration.

- [ ] TDD private bot registry: CRUD, revisions, URL/key validation, secret preservation/removal, atomic locked writes, legacy default compatibility, no credential disclosure.
- [ ] TDD delivery checkpoints: freeze destinations and independently confirm successful bots, retain progress on partial failure, fence stale senders, integrate normal outbox retries.
- [ ] TDD authenticated HTTP and typed HostClient methods, strict redacted responses; no secrets in command audit, configuration snapshots or logs.
- [ ] TDD CLI list/set/remove using JSON input file/stdin rather than credentials in arguments; project/global policy botIds and runtime config validation.
- [ ] Focused regression, typecheck, build, CLI/Host round trip, documentation and skills. No real messages, production credentials or Host restart in this implementation turn.

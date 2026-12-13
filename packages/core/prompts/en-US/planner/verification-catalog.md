## Trusted verification catalog

`{{catalog}}`

Provide a `taskVerification` entry for each task. Use only listed IDs in `checkRefs` and `moduleRefs`.

- Reuse a confirmed check: `"intent": {"kind": "reuse"}` with nonempty `checkRefs`.
- Add a focused test: `"intent": {"kind": "new_test", "targets": ["test/example.test.ts"], "criteria": ["Describe verified behavior"]}` with empty `checkRefs`. The file can be created during implementation.
- Documentation, contract and handoff work must also have executable verification. Combine it with an implementation Task with focused checks, or plan focused tests for the actual constraints. Review criteria alone are not a binding. Use `static_review` only when the project already explicitly binds confirmed checks to that Task.

Core previews registration before publication. Cover every Task exactly once, including documentation. On rejection, use the returned field (which contains the Task ID) and reason to correct the complete candidate and resubmit with a new commandId. Do not claim planning is complete while registration fails. Report missing confirmed runners as configuration problems.

Never supply commands, guess check IDs, borrow unrelated Feature checks, fall back to repository-wide tests, or create empty/file-existence-only tests to bypass verification.

## Trusted verification catalog

`{{catalog}}`

Provide a `taskVerification` entry for each task. Use only listed IDs in `checkRefs` and `moduleRefs`.

- Reuse a confirmed check: `"intent": {"kind": "reuse"}` with nonempty `checkRefs`.
- Add a focused test: `"intent": {"kind": "new_test", "targets": ["test/example.test.ts"], "criteria": ["Describe verified behavior"]}` with empty `checkRefs`. The file can be created during implementation.
- Review documentation: `"intent": {"kind": "static_review", "criteria": ["Describe the document check"]}` with empty `checkRefs`. This still requires review and a confirmed check before execution.

Never supply commands or guess check IDs.

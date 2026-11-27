# Wrapped provider 503 was classified as unknown

F13 Run `01c6f5b9-d616-4b66-8256-aaac54d49117` paused on its first Task. Session `bf3df75b-df29-4511-9a9d-a383aba12eba` stopped with complete recording coverage. Recording event 178 identifies `wlb API error (503)` with `gateway_draining`; events 179-180 classified it as unknown and stopped without request retries. Runtime settlement `06a2adbf-5fd4-4a1a-ba5d-d6821cdec316` preserves the failed invocation and usage.

The request bridge recognized numeric and HTTP-prefixed status strings but not the installed provider's `provider API error (status):` envelope. Accept that anchored format, prefer structured transport status, and retain arbitrary-text rejection. Existing configured retry policy applies; do not add prompt/tool replay or change models.

Offline request-boundary and retry-controller checks passed: 18 tests. The wrapped 503 regression failed before correction. Added coverage confirms wrapped 429 and authentication errors do not enter transient retries and arbitrary text containing 503 remains unknown.

Two diagnostic contract gaps encountered while investigating were also corrected: Session wire attempts now use the shared cache-aware usage validator, and recording-body queries accept Run parents as already documented by CLI/HostClient. All 14 targeted usage/recording-query tests passed, including negative cache fields, foreign Run membership, unindexed artifacts and malformed input. Build and diff whitespace checks passed. Production recovery and P02 acceptance remain separate from this offline result.

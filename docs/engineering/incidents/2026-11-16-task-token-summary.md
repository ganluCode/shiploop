# Task Token summary undercount

## Evidence

P02-F05-T006, Attempt `791fffea-26d1-4235-956d-6bf0aba64be7`, took
1,331,680 ms. The notification reported 465 input + 1,130 output tokens,
exactly the last request. Its native Pi archive contains 49 assistant usage
records: 169,983 input, 71,844 output, 5,096,704 cache read, 0 cache write;
total 5,338,531 tokens. Reasoning is already included in output.

## Fix

- Sum deduplicated native Pi request usage across the current invocation.
  Restored conversation history is excluded. Keep raw per-request events intact.
- Preserve unknown values and cache inclusion semantics; custom SDK sessions
  retain their existing unknown accounting rather than assuming additive usage.
- Persist cache counts and inclusion flags in both coding and planning Attempt
  summaries. Existing summaries remain valid; no SQL schema migration is needed.
- Retain the existing notification cache-inclusive projection and weighted cache
  rate. Format totals >= 1,000,000 as M, otherwise k, with one decimal place.
- Do not add reasoning or provider totals to already counted dimensions.

## Deployment boundary

No production data backfill, message resend or Host restart is performed by this
repair. Existing notification snapshots remain historical observations. Running
Host instances need a later controlled restart to load the new implementation.

## Verification

Offline native Pi multi-request, rejected usage, retry, settlement, cache
projection, recovery deduplication, legacy validation and card unit tests cover
the changed path. No real model request or full repository test run is required
for this focused repair.

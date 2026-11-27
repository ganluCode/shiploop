# Production Runtime Policies

Place project policies under schemaVersion: 2 / policies and submit through config create/update or explicit watch. Never edit SQLite.

Host shutdown and business recovery are separate checks. Confirmed process stop, drained collectors and durable failure evidence permit shutdown while retaining quarantine. For a stopped runtime_failed Attempt with incomplete usage scope, execution resume verifies the exact settlement artifact, process-group stop, workspace ownership and CAS before releasing matching occupancy and retrying the unpassed Task. Preserve the original Attempt, recording gaps and cumulative budget; never resume an incomplete native Session or rerun passed Tasks.

| Section | Fields | Defaults/boundaries |
| --- | --- | --- |
| piAgent | transient_retry_attempts, transient_retry_backoff_base_seconds | 10 consecutive retries, base 1s, waits 2/3/4… up to 60s; complete success resets consecutive count, cumulative faults remain |
| piAgent | fallback_on_connection_exhausted, fallback_on_server_exhausted, fallback_on_authentication | true; approved fallbacks, confirmed stop/recording and budget required; Task fallbackPolicy takes precedence |
| piExecution | maxRequests | Defaults to 256 requests; Pi provider/model configuration owns input/output limits. Legacy maxInputBytes/maxOutputTokens fields remain readable but are ignored |
| piExecution | thinkingLevel, commandTimeoutMs, codemode | Omit thinking parameters when unconfigured and use provider defaults; explicit off requests disabled thinking. Other defaults: 600000ms / true; reasoning level is separate from model tier |
| featureAutoFix | enabled, strategy, maxRepairs, maxTokenTotal, timeoutMs, maxTurns | disabled; default high and 3 repairs (max3); optional repair-specific budgets, parent/Host/model limits remain |
| deliveryPolicy | auto_push, push_remote | false / origin; formal commits need commitMode: task_and_feature and confirmed gitIdentity |
| workspaceCleanup | enabled | disabled; only verified, delivered Features with confirmed Feature push qualify; branches remain |
| feishu | enabled, notify | disabled; unspecified events enabled once notifications enabled |

Feature checks run only after all Tasks pass. Enabled auto-fix uses a separate Runtime, confirms stop and rechecks independently for up to three persisted repair attempts; it never repeats passed Tasks, replaces owner approval or runs whole-repository checks.
Push follows successful checks/approval/local commit, exact SHA to branch, never force. Reconcile unknown receipts with remote facts. Remote drift/auth failure retains local commit; do not recode to retry a push. Git isolation does not inherit arbitrary credential helpers.

Transient DNS, connection, timeout and HTTP 429/500/502/503/504 failures retry up to three times after 1, 2 and 4 seconds within the existing Git budget and authorization. Each retry reads the remote SHA before writing; an already delivered commit completes without another push. Authentication, non-fast-forward rejection, unknown failures and unconfirmed stop are not retried. Exhaustion retains the local commit and unknown delivery for formal resume without repeating accepted Tasks. Debug event `git.push.retry` records stage, category, retry count and delay without raw stderr or credentials.

Feishu events: run_started, task_started, task_completed, feature_completed, rate_limited, model_fallback, error_stopped, human_blocked. Omitted event switches default to enabled. Start cards require a committed started Session; queued/accepted/reserved do not mean started. The first Session combines Feature and Task start in one card, subsequent Sessions notify Task/Attempt start. Durable outbox failures do not roll back business state; unknown transport results can duplicate (delivery ID identifies them). Successful Runs do not create duplicate error notifications.

Enable automatic cleanup explicitly with `policies.workspaceCleanup.enabled: true` in JSON/YAML. Delivery wakeups and bounded 30-second scans after Host readiness use the same non-forcing cleaner; shutdown drains in-flight cleanup. This operational policy is independent of approved coding/delivery digests. Unknown push, changed HEAD, missing stop/release evidence, same-worktree occupancy, dirty files and protected ignored/directories retain the scene. Ignored `node_modules` is not automatically disposable. `workspace.cleanup_evaluated` events and Batch logs report the outcome/reason. Cleanup neither forces deletion nor deletes branches or changes successful Feature results.

## Lightweight Progress Logs

Use `read_required_input` for bound required-input purposes. The Runner transfers and verifies these immutable bodies before model startup; responses include integrity evidence and never authorize arbitrary paths/artifacts. If a required input remains unreadable, call `report_input_blocked`: a structured blocker prevents normal completion from proceeding to verification. Plain-text blocker statements are insufficient.

Infrastructure verification pauses and explicit Run pauses use the durable notification outbox, with Task identity, Run reason and execution stage. The existing `error_stopped` switch controls these cards. Pausing neither permanently fails a Task nor authorizes automatic resume.

After Host readiness, committed lifecycle metadata is written only to `<data-root>/logs/batches/<batchId>.log`. Polling is every two seconds, with 30-second heartbeats. Records include readable Task codes, runId, stage, completed/total Tasks, elapsed time, activity age and recording watermark. Model text, tool arguments, command output and credentials are excluded; use targeted `execution recordings` or `execution session` queries for detailed evidence.

Follow the whole Batch with:

```bash
tail -F "$HOME/Library/Application Support/shiploop/logs/batches/<batchId>.log"
```

The file spans Features, Runs and retries within the same Batch; switch batchId for a new Batch. Each line retains Feature/Task identity and adds runId. Concurrent nodes interleave in observation order. Restart the Host after upgrading to enable Batch logs; building alone does not change the running Host. Previously processed events are not backfilled.

Filter a single Run:

```bash
tail -F "$HOME/Library/Application Support/shiploop/logs/batches/<batchId>.log" | grep --line-buffered -F 'runId=<runId>'
```

No separate Run progress log is written. Existing legacy files remain untouched; upgrades continue from the previous scan cursor instead of replaying history.

`heldLeases` describes recorded occupancy; `liveness=unprobed` means no additional OS process probe was performed. Heartbeats do not prove generation or acceptance. Files rotate at 4 MiB with two retained siblings (`.1`, `.2`). Auxiliary logging failures never alter execution. A persisted scan cursor supports restart; crash-tail nodes may repeat and include their event sequence. First activation attaches to current work without scanning old transcripts.
Wide cards group project/task, status, Task usage; success green, failure red, fallback/manual orange. Current Run Task attempts contribute complexity, models, cumulative session minutes, input+output tokens including cache reads/writes (k), cache hit rate, and connection faults. Cache hit rate is cumulative cache reads divided by cumulative total input (ordinary input plus cache reads/writes), excluding output; attempt percentages are not averaged. Cache already included in input is not counted twice. Missing data or zero input yields an unknown rate. Partial and legacy cache-less totals remain explicitly partial. No transcript scan or fabricated zeroes. Locale freezes at projection for stable retries.

Effective time limits are the minimum of all layers: absent Core policies Work60s/tool30s, production Shell600s does not extend them. Host defaults to 256 requests per Session. Pi provider/model configuration owns context and output capacity; ShipLoop adds no input byte, output token, or estimated remaining-context cap. Batch has approved deadline/start counts and optional token/cost totals. An explicit repair total budget may refuse a new request but never shortens model output. Length truncation reports model_output_truncated, never a connection retry or successful completion.

Private auth.json (0600, pi directory0700; preserve other providers):
```json
{"feishu":{"type":"webhook","url":"https://open.feishu.cn/open-apis/bot/v2/hook/<id>","secret":"<optional signature secret>"}}
```
Never expose/request keys in chat. Private runtime.json supports pi_agent, execution, notifications.feishu (Host restart). Project policies override defaults within explicit deployment caps. Invocation freezes its configuration. No unauthorized live model/notification tests.

Coding tools: file read/write/exact edit, rg search, supervised Shell and directory instructions. Trusted SDK Codemode defaults on without PI_CODEMODE; batch independent searches/reads, sequence dependent commands/writes. Trusted Shell is not an OS sandbox. Core owns metadata/database/official Git.
Only Core-selected Skills load; init sync alone is not selection. Root AGENTS.md loads; query ancestor instructions before nested edits. Planner is read/search/submit only; candidates require human approval.

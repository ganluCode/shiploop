# YAML Configuration and Fallbacks

## Explicit External Inputs

Project settings may declare external prerequisite files by Task ID in `policies.verification.inputPrerequisitesByTask`, for example `{ "task-id": ["src/views/Workbench.tsx"] }`. Paths are relative to the managed workspace and must resolve to regular files without symlinks. Declarations participate in that Feature's check policy digest; changes require normal plan approval.

Declare a Task DAG dependency when an upstream Task provides a prerequisite. Preflight checks the file once the upstream Tasks pass, and checks it again before Runtime starts. Put files or tests created by the current Task in its acceptance criteria. Use confirmed verification checks to establish that a view or interface works.

Declare only inputs supplied externally before execution. Code and tests to be created by this Task or its predecessors are not external prerequisites. Missing inputs pause before Runtime starts, preserving Task history and budget facts. Supply the files and use official resume to recheck. File existence does not establish View acceptance.

JSON/YAML config create/update/watch supports shorthand in default/modelMap/purposeStrategies/agentOverrides, fallbacks and featureAutoFix.strategy:

```yaml
schemaVersion: 2
strategies:
  modelMap:
    medium:
      runtime: pi
      model: ark-agentplan/ark-code-latest
```

Only an omitted provider enables splitting at the first slash; subsequent slashes belong to the model ID. With an explicit provider, model remains an opaque ID (including org/model); do not mix formats. runtime is still required. Explicit credentialRef is preserved/validated; non-Pi credentials are not inferred. Database and direct HostClient requests retain the expanded formal format. Actual capabilities/private keys remain mandatory; shorthand never bypasses authorization or budgets.

When asked to create configuration:
1. Inspect existing shiploop.yaml/shiploop.yml/JSON. Make local edits preserving comments/unrelated fields.
2. Query current settings/capabilities; confirm low/medium/high/planner and fallback order. Leave undecided tiers absent/commented.
3. Use [the template](../templates/shiploop.yaml) in the actual repository root. Example models require catalog verification. Creating a file does not save settings or authorize calls.
4. Fill runtime. You may omit provider and use model: provider/model. Pi credentialRef defaults to credential://pi/<provider> when reading configuration files; this creates only a reference, never a key. Keep keys private. Fallbacks cannot nest or duplicate primary/fallback identities.
5. Report path/order/open decisions. Sync/watch only when explicitly authorized.

```bash
shiploop config create --scope project --project "$PROJECT_ID" --input ./shiploop.yaml --json
# For existing configuration: config get first, then config update --revision <n>.
shiploop config watch --project "$PROJECT_ID" --confirm
```

--input accepts strict JSON or YAML/YML with comments. Watch defaults to cwd/shiploop.yaml and is a foreground continuous CLI process, not a persistent Host subscription. Background use needs authorization/PID/logs.
Same contents/comments do not increment revision. Invalid files/schema keep the old database value and warn; repair the file to continue. Concurrent database revisions warn/exit without overwriting other clients. Unknown write results require the same commandId receipt, not blind new writes. Ctrl+C/SIGTERM stops watching only.

Fallbacks are ordered, approved Task strategies. No list preserves prior behavior. Quota, exhausted transient connection/server retries and auth can switch unless fallbackPolicy says stop. Core first verifies old execution stopped, recording completeness, reusable workspace, authorization and remaining budget. Tool/test/protocol/config errors are not hidden by model switching. Stop if no fallback works or stopping is uncertain. Do not promise cross-model native resume.
Each new Task starts its frozen primary; previous fallback does not change defaults. No persistent provider reset-time integration or "hi" probes.

After config apply/config watch synchronizes settings, the next Task resolves the latest default model and fallback chain. An active Task retains its claimed strategy. Do not cancel a Batch, replan, or reapprove business requirements to update default models. Historical Task/Batch copies remain audit records; execution uses the Attempt's frozen input and selectedStrategy. Explicit task_edit/user_override entries retain precedence. Use strategy-preview/reapply to restore defaults only for pending Tasks without execution history or active authorization. Never edit production SQLite directly.
Project YAML is not private pi/runtime.json or auth.json. Capabilities need Host restart; ordinary saved policies do not.
locale is global only: en-US (default) or zh-CN. Add it to a global configuration submitted with --scope global, never the project template. Settings replacement is whole-payload: preserve existing fields.
See [production policies](production-runtime.md); template auto-fix/push/notifications remain disabled until authorized.


### Effective configuration for an object

`shiploop config effective --project <projectId> [--phase <phaseId> | --feature <featureId> | --task <taskId>] [--json]`

Select one stable object ID. Core verifies ownership and ancestry. Precedence is global, project, Phase, Feature, Task; an explicit Task strategy is reported separately. Provenance includes scope, key and revision. The query describes current defaults for subsequent Task boundaries, preserves existing Attempt/Session snapshots, starts no model and does not modify global Codex/Claude configuration.

Harness fields support `pi` and the compatible `pi_agent` alias, plus `codex_cli` and `claude_code`, with `provider`, `model`, `credentialRef`, `sandbox`, `allowedCommands`, `timeout`, `retry`, `fallback`, `codemode`, and `locale`. Credentials remain opaque references. Project object overrides live in the same project settings revision; use `objectOverrides.remove` explicitly to restore parent inheritance. Invalid input or a stale CAS keeps the last valid configuration. If a submission result is unknown, query the original `commandId`; otherwise reread the current revision before retrying.

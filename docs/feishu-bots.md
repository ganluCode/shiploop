# Feishu Bot Management

Manage multiple bots globally, then select recipients independently per project. Credentials stay in private `pi/auth.json`, protected by its existing cross-process lock and atomic 0600 writes. No bot keys, webhook URLs or signing secrets are returned in status responses, configuration snapshots, command receipts or logs.

## CLI

```sh
shiploop feishu list --json
shiploop feishu set --input /absolute/private/bot.json --json
shiploop feishu set --input - --json
shiploop feishu remove --id ops --revision 2 --json
```

All commands accept `--data-root`. The private JSON input supports:

```json
{
  "id": "ops",
  "expectedRevision": 0,
  "name": "Operations",
  "enabled": true,
  "key": "<bot-key>",
  "secret": "<optional-signing-secret>"
}
```

Use `key` or a complete `webhookUrl`, never both. Full URLs must use the official Feishu/Lark HTTPS webhook endpoint, without credentials, query parameters or fragments. Creation requires revision 0. For editing or deletion first list bots and use the returned revision. An omitted secret retains its current value; null removes the signing secret. Existing name, enabled and webhook fields can be omitted during edits. Secret values are read from private JSON input, not command-line flags.

List/set responses expose only id, name, revision, enabled, hasWebhook and hasSecret. HTTP set returns a one-item `bots` array; the typed client unwraps this item. Setting credentials does not enable project notifications or send a test message.

## HTTP and HostClient

| Method | Endpoint | HostClient |
| --- | --- | --- |
| GET | `/v1/host/feishu/bots` | `listFeishuBots()` |
| POST | `/v1/host/feishu/bots/set` | `setFeishuBot(input)` |
| POST | `/v1/host/feishu/bots/remove` | `removeFeishuBot({id, expectedRevision})` |

These are private Host credential endpoints, separate from audited business commands. They require the existing local-owner Bearer credential, loopback Host checks, no Origin, no URL parameters, and a ready Host for writes. They never interpolate request data into error messages. Stale edits return `409 conflict` with `feishu_revision_conflict`. Queries are local configuration checks, not online connectivity checks. Clients must not automatically replay an uncertain mutation: list first and reconcile revisions; credentials cannot be read back to compare them.

## Routing

```yaml
schemaVersion: 2
policies:
  feishu:
    enabled: true
    botIds: [ops, dev]
    notify:
      task_completed: true
      error_stopped: true
```

The selection works in project/global policy and private runtime defaults. Project policy retains the existing effective-settings precedence. Omitted botIds uses `[default]`; an empty array sends nothing. Legacy `feishu: {type: webhook, url, secret}` is exposed as bot `default` and migrates only when credentials are edited. Unrelated provider credentials remain untouched. A disabled bot is skipped; a missing selected bot fails that destination and does not silently redirect to another bot.

Bot credentials and project selection are reread for each new notification, without restarting the Host. New endpoints and migration 87 require deploying the new Host once. Existing deliveries freeze recipient IDs at first send; later project edits affect subsequent deliveries. A failed destination resolves its current private credentials when retried, so rotation can repair it.

## Delivery and Compatibility

Migration 87 adds nullable `destination_progress` to existing notification deliveries. It contains only recipient IDs and confirmed destinations. No auxiliary database or per-notification files are created. Checkpoint writes validate claim generation, current attempt, active lease and monotonic destination progress; they do not replace final transport receipts. Existing row retention/deletion also removes progress.

Destinations send concurrently within the existing notification timeout. Each remote-confirmed success is checkpointed synchronously; subsequent attempts skip it, including after process restart. Cancellation waits for all active destination senders. Failure remains isolated from business Task/Run state and existing automatic-retry notification filtering is unchanged. If the remote accepted a request but the response or local checkpoint was lost, retries may duplicate it: this remains at-least-once, not exactly-once.

Disable a bot before removing it if pending deliveries still reference it. Removing a bot does not rewrite project selections or frozen historical destinations. Desktop applications can now build their credential editor using the typed HostClient methods; this change does not include a desktop UI.

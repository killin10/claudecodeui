# Read Roz tasks from the CLI

Use `cloudcli roz` to check your own tasks on a running server. The CLI does not start a server or open its database.

```sh
cloudcli roz task list --search release --status completed --since 2026-01-01T00:00:00Z --output table
cloudcli roz task list --max-items 10 --query 'items[].id' --output tsv
cloudcli roz task show --task-id TASK_ID
cloudcli roz task show --task-id TASK_ID --query 'sensor.recent'
cloudcli roz task runs --task-id TASK_ID --max-items 10 --output table
cloudcli roz task runs --task-id TASK_ID --max-items 1 --query 'items[0].events'
cloudcli roz task runs --task-id TASK_ID --before-run RUN_ID --max-items 10
```

For agent guidance, see `cloudcli skill path` and the [optional Skill installation](../README.md#cloudcli-agent-skill). Installing the guide grants no API permissions.

## Access

Use the same [endpoint and per-user API key configuration](session-cli.md#installation-and-authentication) as `cloudcli session`. Every valid user API key can read its owner's tasks. Missing, disabled or invalid keys return HTTP 401 (CLI exit code 4). A task belonging to another user returns 404, just like a missing task.

The read API exposes only three GET routes under `/api/roz-read/v1`: `/tasks`, `/tasks/:id` and `/tasks/:id/runs`. It does not grant browser or MCP access. It does not remove the key's existing permissions on other APIs, including Session Control. Do not share an API key as a read-only credential for the entire server.

## Results and pagination

- `list` filters visible titles with `--search`. `--since` and `--until` are inclusive update times. `updated` is Unix time in milliseconds. `--query` runs locally against the result, not on the server.
- `show` reports revision, status, run counts, `updated`, `summary`, the pending `question`, artifact IDs, versions and titles. `latestSessionId` and `latestSessionRunState` refer to the latest visible executor session. Review sessions have a separate `latestReviewSessionId`. Open `link` relative to the server origin in an authenticated browser. Titles retain paths, ordinary URLs and commit hashes. Display and search use the same text with credential values masked.
- `runs` returns the newest runs first. Use `runId` and `status` (also available as `id` and `state`), `role`, `sessionId`, `triggerKind` and `scheduledFor` to locate a run. Times are `createdAt`, `startedAt` and `finishedAt`. A run may not have started or acquired a session. Check `error` for failures. `summary` shows the latest report text. `events` contains up to ten progress, question, delivery or issue reports, newest first, with kind, body and creation time. `artifactCount` counts the run's artifacts.
- For sensor tasks, `show` includes up to 20 retained checks in `sensor.recent`, including errors and no-op checks that created no run. Each check shows its time, duration, status, reason, new event count and, when queued, its run ID. `runs` includes `sensorEventCount` and a matching `probe` while the check is retained. Exit codes are logged, not stored in the database.

Use JSON (default) or `--query` for diagnostics. Without a query, `--output table` shows a compact overview. The server masks common credentials before shortening each diagnostic text to 4,096 characters. Treat reports as private. Run inputs, sensor commands, cursors and raw event payloads are not returned.

Lists automatically follow pages. Use `--max-items` to bound output and pass the JSON `nextToken` back as `--starting-token` with the same filters. For runs this token is the `beforeRun` ID. Do not combine `--starting-token` with `--before-run`. Task list offsets can shift when tasks are updated between requests. Use `cloudcli roz --help` for output formats and exit codes.

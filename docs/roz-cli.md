# Read Roz tasks from the CLI

Use `cloudcli roz` to check your own tasks on a running server. The CLI does not start a server or open its database.

```sh
cloudcli roz task list --search release --status completed --since 2026-01-01T00:00:00Z --output table
cloudcli roz task list --max-items 10 --query 'items[].id' --output tsv
cloudcli roz task show --task-id TASK_ID
cloudcli roz task runs --task-id TASK_ID --max-items 10
cloudcli roz task runs --task-id TASK_ID --before-run RUN_ID --max-items 10
```

For agent guidance, see `cloudcli skill path` and the [optional Skill installation](../README.md#cloudcli-agent-skill). Installing the guide grants no API permissions.

## Access

Use the same [endpoint and per-user API key configuration](session-cli.md#installation-and-authentication) as `cloudcli session`. Existing keys do not automatically gain access to Roz. Without a grant a valid key receives HTTP 403 (CLI exit code 4).

1. In an authenticated browser, open Settings → API Keys. The page does not display numeric IDs. In the browser's Network panel, inspect the response to `GET /api/settings/api-keys`. Match the key by name and creation time and note its numeric `id`. Do not copy the key value or browser token.
2. Set `CLOUDCLI_ROZ_READ_KEY_IDS=12,34` in the **server** environment, substituting only the intended IDs. Do not include quotes. Restart the server to apply changes.

An empty list grants no access. Empty entries are ignored. A malformed ID disables the entire list and produces a startup warning without printing the configured value. Disabling or deleting a key takes effect on the next request.

The grant covers only three GET routes under `/api/roz-read/v1`: `/tasks`, `/tasks/:id` and `/tasks/:id/runs`. It does not grant browser or MCP access. It does not remove the key's existing permissions on other APIs, including Session Control. Do not share an API key as a read-only credential for the entire server.

## Results and pagination

- `list` filters visible titles with `--search`. `--since` and `--until` are inclusive update times. `updated` is Unix time in milliseconds. `--query` runs locally against the result, not on the server.
- `show` reports revision, status, run counts, whether input is pending, artifact IDs, versions and titles. Open `link` relative to the server origin in an authenticated browser for details. Suspect titles are withheld from both output and search. Keep secrets out of titles.
- `runs` returns newest first. Summaries describe the latest report kind and artifact count, not free-form messages, questions, errors or run inputs. `--before-run` starts after the specified run in that order.

Lists automatically follow pages. Use `--max-items` to bound output and pass the JSON `nextToken` back as `--starting-token` with the same filters. For runs this token is the `beforeRun` ID. Do not combine `--starting-token` with `--before-run`. Task list offsets can shift when tasks are updated between requests. Use `cloudcli roz --help` for output formats and exit codes.

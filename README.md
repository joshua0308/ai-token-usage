# ai-token-usage

A local dashboard that turns Codex session logs into token usage and estimated API costs. Codex is the first supported agent. The server uses Python’s standard library and serves a plain HTML, CSS, and JavaScript frontend.

## Run locally

Requires Python 3.11 or newer. Install `zstd` if you want to read compressed rollouts.

```sh
python3 server.py
```

Open [the dashboard](http://127.0.0.1:4387/). Use `--port` to change the port and `--codex-home` or `CODEX_HOME` to point to a different Codex log directory. The server reads active and archived logs. Both the server scan and browser refresh default to two seconds and can be changed in Settings.

## What’s in the app

- **Dashboard** shows daily, weekly, or monthly token usage and estimated API cost. Drag across a chart to zoom, or enable cumulative cost to see a running total.
- **Sessions** lists the last-used date, tokens, estimated cost, and recorded usage event count in sortable columns. Drag the divider to resize the list and details. The detail chart shows individual usage events or calendar periods, marks compactions with dashed lines, and includes a message and tool-call breakdown.
- **Pricing** lists the model rates used to estimate Standard API costs in USD. Totals include priced usage, and the dashboard flags tokens without a known rate.
- **Docs** explains the JSONL format, token and event types, and cost calculations. **Settings** controls the server scan and browser refresh intervals.

## Local data

The server binds to `127.0.0.1`. The dashboard can display session titles, workspace names, and prompt previews from your logs. Keep rollout files and local configuration out of Git. Settings are stored in the ignored `.settings.json` file.

## Adding an agent

Use `codex.py` as the reference adapter. An adapter needs a name, a way to discover logs, and a reader that produces the session and event records consumed by `server.py`. Keep provider-specific parsing and pricing rules in the adapter.

Pricing references are [OpenAI API pricing](https://developers.openai.com/api/docs/pricing) and the [OpenAI model catalog](https://developers.openai.com/api/docs/models).

## Known issue with cache-write reporting

Codex rollouts can report zero cache writes even when the cached input count grows. A check of local rollouts found zero in every usage record examined.

[Codex's response parser](https://github.com/openai/codex/blob/main/codex-rs/codex-api/src/sse/responses.rs)
maps the API's `input_tokens_details.cache_write_tokens` to
`cache_write_input_tokens` in the rollout. [OpenAI Codex issue #57545](https://github.com/openai/codex/issues/57545)
reports the same symptom, including a backend response that returned zero
writes while cached prefixes grew.

Treat zero as the **reported** write count. The logs cannot establish whether
the backend wrote cache entries without reporting them. The dashboard uses
the logged value and applies the default 30-minute rate to any writes it
does record.

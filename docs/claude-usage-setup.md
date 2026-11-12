# Claude usage & cost tracking — setup

Lumina's Claude Count panels (plan limits, per-session cost, cost by project/model) read three sources.
Only the first two need setup; without either, Lumina falls back to **estimating** cost from the
transcript files Claude Code already writes (`~/.claude/projects/*/*.jsonl`), shown as `estimated`.

| Source | Gives | Needs |
|---|---|---|
| statusLine script (`scripts/claude-statusline.js`) | exact session cost, duration, lines changed, context %, **5-hour / weekly plan limits** (Pro/Max) | `statusLine` in `~/.claude/settings.json` |
| OpenTelemetry metrics | exact cost and tokens per model, per day | `env` block in `~/.claude/settings.json` + Lumina running on port 3001 |
| Transcript JSONL (fallback) | estimated tokens/cost per model (priced with the table in `scanners/claude_usage.js`) | nothing |

## 1. Add to `~/.claude/settings.json`

Merge these two keys into the existing top-level object (keep everything else as it is):

```json
{
  "statusLine": {
    "type": "command",
    "command": "node \"Z:/Development/lumina/scripts/claude-statusline.js\""
  },
  "env": {
    "CLAUDE_CODE_ENABLE_TELEMETRY": "1",
    "OTEL_METRICS_EXPORTER": "otlp",
    "OTEL_EXPORTER_OTLP_PROTOCOL": "http/json",
    "OTEL_EXPORTER_OTLP_METRICS_ENDPOINT": "http://127.0.0.1:3001/otlp/v1/metrics"
  }
}
```

If `env` already exists, add the four variables to it rather than replacing it.
Restart running Claude Code sessions afterwards (settings are read at start).

### What each part does

- **`statusLine`** — after every assistant message Claude Code pipes a JSON snapshot of the session
  (session id, cwd, model, `cost.total_cost_usd`, duration, lines added/removed, context window, and for
  Pro/Max plans `rate_limits.five_hour` / `seven_day`) to this command. The script:
  - saves it to `Z:\Development\lumina\data\claude-status\<session_id>.json` (atomic write) with
    `receivedAt` and a small `lumina` block (running totals across restarts of the same session and
    per-day cost baselines, used for the today / 7d / 30d ranges),
  - keeps `data\claude-status\_latest-rate-limits.json` = newest plan-limit snapshot,
  - prints one line at the bottom of Claude Code, e.g. `Opus 5.5 · $3.84 · 5h 72% left · wk 58% left`.

  It has no dependencies, never prints errors (worst case it prints `Claude`), and adds only a few ms on
  top of Node's own start-up time. Status files older than 30 days are pruned when Lumina starts.
- **`CLAUDE_CODE_ENABLE_TELEMETRY=1`** — turns on Claude Code's OpenTelemetry export.
- **`OTEL_METRICS_EXPORTER=otlp`** — export metrics using the OTLP protocol (logs/traces stay off).
- **`OTEL_EXPORTER_OTLP_PROTOCOL=http/json`** — Lumina only decodes JSON (protobuf is ignored with a warning).
- **`OTEL_EXPORTER_OTLP_METRICS_ENDPOINT`** — where to send them: Lumina's receiver
  `POST /otlp/v1/metrics` on the main instance (port 3001, localhost only). Lumina aggregates
  `claude_code.cost.usage` and `claude_code.token.usage` by session → model → token type per day into
  `data/claude-usage.json` (kept 60 days). Nothing leaves the machine. If Lumina isn't running the
  exporter just drops the batch; the statusLine data and transcript fallback still work.

## 2. Check it works

1. Send any message in a Claude Code session — the status line should show model and cost.
2. `dir Z:\Development\lumina\data\claude-status` should list `<session_id>.json` (and
   `_latest-rate-limits.json` on Pro/Max after the first reply).
3. With Lumina running: `curl http://127.0.0.1:3001/api/usage` → `claude.fiveHour.usedPct` etc.,
   and `curl "http://127.0.0.1:3001/api/usage/claude/summary?range=today"`.
4. OTel batches arrive every ~60 s (default export interval); `data/claude-usage.json` appears after the first one.

## 3. Undo

Remove the `statusLine` key and the four `env` variables from `~/.claude/settings.json`, then restart
Claude Code. Optionally delete `Z:\Development\lumina\data\claude-status\` and
`Z:\Development\lumina\data\claude-usage.json`. Lumina falls back to transcript estimates.

## Notes

- Priority per session: OTel (exact, per model/day) → statusLine total (exact; per-model split taken from the
  transcript and scaled to the total) → transcript estimate (`estimated: true`).
- Prices (USD / million tokens) live in the `PRICES` table at the top of `scanners/claude_usage.js`
  (source https://platform.claude.com/docs/en/about-claude/pricing, retrieved 2026-11-12). Update it when
  pricing changes; unknown models are counted with cost 0.
- Plan-limit percentages come from Claude Code itself; a window whose `resets_at` has passed is reported as
  0% used with `expired: true` until the next snapshot.

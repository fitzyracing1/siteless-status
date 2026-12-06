# siteless-status

A status page with no page: watches your sites and APIs, tracks outages, and drafts outage and all-clear posts for X that go out only when you approve them.

Built on the [siteless](https://github.com/fitzyracing1/siteless) backend
template: **no website, no network listener**. Your Grok Bot is the only
control surface (stdio MCP server + CLI), and anything public goes out only
through an approval queue.

## Quickstart

```bash
git clone https://github.com/fitzyracing1/siteless-status
cd siteless-status
npm run setup          # installs @fitzyracing/siteless-core if needed, checks Node 22.13+, creates ~/.siteless, self-tests, prints the MCP config
```

Or import the **Siteless Status** Grok Bot template (`grok-bot/template.json`), or
ask your Grok Bot: "clone https://github.com/fitzyracing1/siteless-status, run `npm run setup`, then
follow `grok-bot/siteless-status-getting-started/SKILL.md` with me."

```bash
npm run --silent cli -- help     # every tool
npm start                        # stdio MCP server
npm test                         # unit, MCP, setup, template, no-listener, no-secrets tests
```

A status page with no page. Monitors URLs with outbound HTTP GET, tracks
incidents, and drafts outage and all-clear posts into the X approval queue.

```
status_check ─► GET https://api.example.com/health ─► fail x2 ─► incident #1 + outage draft ─► queue_approve ─► X
                                                   └─ ok again ─► resolve #1 + resolved draft ─┘
```

## Tools

| Tool | What it does |
|---|---|
| `status_configure` | Brand name for posts, optional link appended to outage posts |
| `status_add_service` | Monitor a URL (`expect_status`, `keyword`, `timeout_ms`, `fail_threshold`, `allow_private`) |
| `status_remove_service` | Stop monitoring (incidents are kept) |
| `status_list_services` | Services with their latest check |
| `status_check` | Run checks now; opens/resolves automatic incidents and queues drafts |
| `status_open_incident` | Open an incident by hand and queue an outage post |
| `status_update_incident` | Add an update (investigating/identified/monitoring), optionally queue a post |
| `status_resolve_incident` | Resolve and queue a resolved post |
| `status_list_incidents` | Open (or all) incidents with their updates |
| `status_summary` | Up/down, 24h uptime, open incidents |

## More examples

```bash
npm run setup
npm run --silent cli -- status_add_service --name api --url https://api.example.com/health
npm run --silent cli -- status_check
npm run --silent cli -- queue_list --status pending
```

## Limits

- No daemon: checks run when called. Use a Grok Bot routine (every few
  minutes) that messages you only when an incident opens or resolves.
- Single vantage point (this machine). HTTP only; no TCP, DNS or TLS-expiry
  checks yet.
- Private/local hosts are refused unless `allow_private` is set. DNS
  rebinding is not handled.

## Layout

| Path | What |
|---|---|
| `src/service.mjs` | This service: schema, tools, hooks |
| `src/app.mjs`, `bin/` | Wiring, stdio MCP server, CLI |
| `@fitzyracing/siteless-core` | The siteless core (npm dependency, pinned at 0.1.0 in package.json) |
| `grok-bot/` | Operating skill, getting-started skill, `bot.json`, generated `template.json` |
| `scripts/` | `setup`, `build-templates`, MCP probe |

## Safe defaults

- Posts and replies: dry-run until `SITELESS_X_PUBLISH=live` and the four `X_*` env vars are set.
- DMs: drafted, never sent by software.
- Reading X mentions/DMs: not implemented (paid X API). Relay them with `inbox_relay`.

See [SECURITY.md](SECURITY.md). MIT licensed, see [LICENSE](LICENSE) and [NOTICE](NOTICE).

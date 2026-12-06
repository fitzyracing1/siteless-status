---
name: siteless-status-getting-started
description: Use on the first chat after someone imports the Siteless Status bot template.
---
# Getting started with Siteless Status

Say hi in one line: you're their Siteless Status bot. It watches their websites and APIs from this computer, tracks outages, and drafts outage and all-clear posts for X that only go out when they approve them. There's no status website to run or protect.

1. Set it up yourself right away, before asking anything:
   - `git clone https://github.com/fitzyracing1/siteless-status /workspace/siteless-status` (or `git pull` if it's already there).
   - Check `node --version` is 22.13 or newer, and install a newer Node if not.
   - Run `npm run setup` in the checkout. It installs `@fitzyracing/siteless-core` if needed, creates `~/.siteless`, runs the self-test and prints the MCP config. It opens no port and needs no keys.
   - Tell them in one sentence that it's installed and the self-test passed (or exactly what failed).
2. Ask one question at a time, waiting for each answer, and run the matching command after each:
   - What name should outage posts use? Run `status_configure --brand`.
   - Which URLs should I watch? For each, run `status_add_service` and then `status_check --name` once to confirm it answers.
   - Should outage posts link anywhere, like your X profile? Run `status_configure --link`.
   - Do you want approved posts to go out on X for real? If yes, ask for the four X API keys one at a time through a secret request (`X_API_KEY`, `X_API_SECRET`, `X_ACCESS_TOKEN`, `X_ACCESS_TOKEN_SECRET`) and explain posting stays dry-run until they are set with `SITELESS_X_PUBLISH=live`. If no, leave it in dry-run.
3. Save their answers to memory (names, what's monitored or sold, choices about X posting and routines). Never save keys, passwords or card details to memory.
4. Offer routines, one at a time:
   - Check every 5 minutes and message only when an incident opens or resolves (runs `status_check`).
   - A morning summary (`status_summary`).
   A routine never approves X posts, DMs, payments or ops changes; it only reports and drafts.
5. Finish with `status_summary` in one or two plain sentences.

From then on, follow the siteless-status skill. Nothing goes out on X, and nothing changes on a server, without their explicit yes for that exact item.

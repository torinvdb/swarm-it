---
name: swarm-it
description: Run a task with swarm-it from this clone, as one agent or a sandboxed swarm. Use when the user asks to try swarm-it, run a swarm, or hand off work that splits into independent parts (several files, modules or research questions).
---

# swarm-it from this clone

Nothing to install. `node scripts/swarm-it.mjs` builds on first use (about 20 seconds) and runs the CLI. Node 20 or newer.

0. To show the user what a run looks like first: `node scripts/swarm-it.mjs demo`. It is a simulation (no model, nothing executed); say so.
1. Setup check: `node scripts/swarm-it.mjs doctor`. It starts nothing. Show the user any line marked fail, with its fix.
2. Model: swarm-it calls its own model. It uses `ANTHROPIC_API_KEY`, `OPENAI_API_KEY` (with `--model`), or a running Ollama or LM Studio. With none of these, add `--provider offline` to try the pipeline at no cost.
3. Routes: `node scripts/swarm-it.mjs preflight <target folder>`. Show the user the list (models, image pull, host tools) and get a yes. Only then pass `--yes`.
4. Plan: `node scripts/swarm-it.mjs plan "<task>" <target folder> --yes --json`. Check each check is a real command for that folder. Note the run id.
5. Run the approved plan: `node scripts/swarm-it.mjs run --plan <plan run id> --yes`. For long tasks use `start --plan <id> --yes`, then `wait <run>`.
6. Result: `node scripts/swarm-it.mjs handoff <run> --json` from the same folder. `met` means every required check ran and passed. `reviewed` means nothing was executed: tell the user that plainly, do not call it done.
7. Merge back, only when met: `node scripts/swarm-it.mjs apply <full run id> --branch swarm-it/<short-name>`. This commits on a new branch and never touches the user's checkout. Tell the user the branch and the files.

Run these from the folder where runs should be kept (usually the target). Runs go to `.swarm-it/` there.

If the `swarm-it` MCP server is connected (this repo's `.mcp.json`), the same flow is `swarm_preflight`, `swarm_plan`, `swarm_start` (with `grant` and `plan_id`), `swarm_status`, `swarm_result`, `swarm_apply` (full run id). Pass `target` as an absolute path to the user's project.

Rules:
- Never pass `--sandbox none` or `--network` unless the user asks. Agent commands run in Docker with no network.
- Never pass `--mcp` or `--allow-effect` unless the user asks. MCP servers from `.swarm-it.json` run on the host.
- Never pass `--yes` before the user has seen the preflight list.
- If a command fails, show the error and its fix line.

---
name: swarm-it
description: Run a task with swarm-it from this clone, as one agent or a sandboxed swarm. Use when the user asks to try swarm-it, run a swarm, or hand off work that splits into independent parts (several files, modules or research questions).
---

# swarm-it from this clone

Nothing to install. `node scripts/swarm-it.mjs` builds on first use (about 20 seconds) and runs the CLI. Node 20 or newer.

1. Setup check: `node scripts/swarm-it.mjs doctor`. Show the user any line marked fail, with its fix.
2. Model: swarm-it calls its own model. It uses `ANTHROPIC_API_KEY`, `OPENAI_API_KEY` (with `--model`), or a running Ollama or LM Studio. With none of these, add `--provider offline` to try the pipeline at no cost.
3. Plan first: `node scripts/swarm-it.mjs plan "<task>" <target folder> --json`. Check each check is a real command for that folder.
4. Run: `node scripts/swarm-it.mjs run "<task>" <target folder> --yes`. For long tasks use `start`, then `wait <run>`.
5. Result: `node scripts/swarm-it.mjs handoff --json` from the same folder. It has status, changed files, check results and open faults.
6. Merge back: `node scripts/swarm-it.mjs apply --branch swarm-it/<short-name>`. This commits on a new branch and never touches the user's checkout. Tell the user the branch and the files.

Run these from the folder where runs should be kept (usually the target). Runs go to `.swarm-it/` there.

If the `swarm-it` MCP server is connected (this repo's `.mcp.json`), the same flow is `swarm_plan`, `swarm_start`, `swarm_status`, `swarm_result`, `swarm_apply`. Pass `target` as an absolute path to the user's project.

Rules:
- Never pass `--sandbox none` or `--network` unless the user asks. Agent commands run in Docker with no network.
- Never pass `--mcp` unless the user asks. MCP servers from `.swarm-it.json` run on the host.
- If a command fails, show the error and its fix line.

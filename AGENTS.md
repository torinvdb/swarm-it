# swarm-it

A CLI and local MCP server that runs a coding or research task with one agent or a sandboxed swarm. Code, not the model, decides whether to split. Results are checked with real commands in Docker and by blind reviewers, then returned as a patch or a new branch.

## Use it from this clone

No npm install needed. Node 20+, git, and Docker for sandboxed commands.

```bash
node scripts/swarm-it.mjs doctor
node scripts/swarm-it.mjs run "add input validation to the signup handler" /path/to/project --provider offline --yes
node scripts/swarm-it.mjs apply --branch swarm-it/validation
```

The launcher builds `dist/` on first use and after source changes. Drop `--provider offline` once `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, Ollama or LM Studio is available.

Agents with skills: `.claude/skills/swarm-it/SKILL.md` has the step-by-step flow. Agents with MCP: `.mcp.json` (and `.cursor/mcp.json`) start the server from this clone.

## Work on it

| Task | Command |
| --- | --- |
| Build | `npm install && npm run build` |
| Test | `npm test` (Docker tests skip without Docker) |
| Typecheck | `npm run typecheck` |
| Diagrams | `npm run media` |

Layout: `src/` is the tool (`cli.ts`, `run.ts` pipeline, `planner.ts` swarm decision, `worker.ts` agent loop, `sandbox.ts` Docker, `review.ts` blind review, `mcp.ts` server, `extensions.ts` roles and tools). `test/` uses node:test with a scripted provider and a fake sandbox, so tests need no model.

Rules for changes:
- No runtime dependencies.
- Untrusted code never runs on the host. Agent commands go through `Sandbox.exec`.
- Plain, short sentences in docs. No em dashes.
- Every model call goes through `callModel` in `meter.ts` so budgets and events are never skipped.

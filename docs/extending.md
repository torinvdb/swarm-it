# Extending swarm-it

Four extension points. All are optional and need no code.

| What | Where | Runs where |
|---|---|---|
| Roles | `.swarm-it/roles/*.md`, `~/.config/swarm-it/roles/*.md` | Prompt only |
| Command tools | `"tools"` in `.swarm-it.json` | Sandbox |
| MCP tools | `"mcpServers"` in `.swarm-it.json`, plus `--mcp` | Host |
| Library | `import { runSwarm } from "swarm-it"` | Your process |

Check what is loaded with `swarm-it doctor`. Add `--deep` to start each MCP server and list its tools.

## Roles

A role is a Markdown file. The front matter is optional. The body is the role's instructions.

```markdown
---
description: Writes and runs tests before touching code
tools: [read, search, write, edit, run, lint]
model: claude-sonnet-5-5
---
Write a failing test first. Then change the code until it passes.
Never edit a test to make it pass.
```

| Field | Default | Meaning |
|---|---|---|
| `name` | file name | Lowercase letters, digits, `-` and `_` |
| `description` | first line of the body | Shown to the planner when it assigns roles |
| `kind` | `worker` | `worker` roles are assigned to subtasks. `reviewer` roles replace the default review lenses, in name order |
| `tools` | all | Allowlist. Built-in tools, command tools and MCP tools by name. `mcp__github__*` matches a whole server |
| `provider`, `model` | the run's | Use a different model for this role |

The planner sees each worker role's name and description and sets `"role"` per subtask. A role it makes up is ignored. Harnesses can set `"role"` on their own subtasks; an unknown role there is an error.

Project roles override user roles with the same name.

Reviewer roles keep blind review intact. They change what a reviewer looks for, not what it sees: reviewers still get only the objective, the output and the check results. `--reviewers` still sets how many run.

## Command tools

```json
{
  "tools": {
    "lint": { "description": "Run the linter", "command": "npm run lint --silent" },
    "grep_todo": {
      "description": "Find TODO comments",
      "command": "grep -rn \"TODO.*$ARG_WORD\" src",
      "args": { "word": "text the TODO must contain" }
    }
  }
}
```

An agent calls `{"tool": "grep_todo", "word": "auth"}`. The command is fixed. Arguments only arrive as environment variables (`ARG_WORD`), single-quoted, so an agent cannot change the command. Command tools run in the same sandbox as `run`: no network, read-only root, the agent's own copy at `/work`. Without a sandbox they are not offered.

## MCP tools

```json
{
  "mcpServers": {
    "github": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-github"],
      "env": { "GITHUB_PERSONAL_ACCESS_TOKEN": "..." },
      "tools": ["search_issues", "get_issue"]
    }
  }
}
```

- `tools` is required. List each tool agents may call, or `["*"]` for all. A listed tool the server does not have is an error.
- Agents call `{"tool": "mcp__github__search_issues", "args": {"q": "..."}}`.
- MCP servers run on the host, outside the sandbox. So they only start when you pass `--mcp` (or set `SWARM_IT_MCP=1`); `.swarm-it.json` cannot turn this on. Without it, swarm-it warns and runs without them.
- They start in the folder you ran swarm-it from, with only `PATH`, `HOME`, locale and temp variables plus the `env` listed for them. Your other environment variables, including API keys, are not passed on.
- Only tools the server marks read-only (`readOnlyHint`) are offered to agents. A tool that changes things needs `--allow-effect github/create_issue` (or `github/*`) as well. The flag cannot come from `.swarm-it.json`.
- Each allowed call that changes something is written to the run's `effects.jsonl` before it is sent, with a hash of its input, and again with its outcome. The same call with the same input is never sent twice, in a run or a resumed run. If a call times out after it was sent, its outcome is unknown, and `resume` refuses until you check it by hand.
- Works with servers on protocol 2026-07-28 (stateless `server/discover`) and older ones (`initialize`).

Keep secrets out of a committed `.swarm-it.json`. Put the server in a wrapper script that reads them from your environment.

## Protected paths

Workers can never change `.swarm-it.json`, anything in `.swarm-it/`, the files the checks run (for example `test/api.test.ts` when a check is `node --test test/api.test.ts`), or paths you list:

```sh
swarm-it run "..." --protect "migrations/**" --protect package-lock.json
```

`protect` can also go in `.swarm-it.json`. A worker's changes to a protected path, or outside its subtask's scope, are dropped when its patch is collected, even if a command in the sandbox made them. The run lists them as `excluded`.

## Best of N

`--attempts 3` runs three candidates for each write subtask in separate copies. Each candidate's patch is checked with the objective's command checks in the sandbox. The one that passes the most checks wins. Ties go to a finished worker, then fewer changed files, then fewer steps. The report lists every candidate and its score.

It multiplies the tokens a write subtask uses by N. Use it where checks are strong and first attempts often fail.

## Traces

```bash
swarm-it run "..." --otlp http://localhost:4318
```

Or set `OTEL_EXPORTER_OTLP_ENDPOINT`. Headers come from `OTEL_EXPORTER_OTLP_HEADERS`. swarm-it sends one trace per run over OTLP/HTTP JSON when the run ends, with no SDK:

| Span | Parent | Attributes |
|---|---|---|
| `swarm-it run` | none | `swarm_it.status`, `swarm_it.mode`, `swarm_it.width`, `swarm_it.tokens` |
| `worker <id>` | run | `swarm_it.subtask`, `swarm_it.role`, `swarm_it.status`, `swarm_it.steps` |
| `chat <model>` | worker or run | `gen_ai.operation.name`, `gen_ai.provider.name`, `gen_ai.request.model`, `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens` |

Any OTLP collector works: Jaeger, Grafana Tempo, Honeycomb, Langfuse, Phoenix. An export failure is a warning, never a failed run.

## Library

```ts
import { loadSettings, onEvent, runSwarm, type AgentTool } from "swarm-it";

const lookup: AgentTool = {
  name: "lookup_ticket",
  usage: '{"tool": "lookup_ticket", "id": "ABC-1"}  Read a ticket from the tracker.',
  needsSandbox: false,
  call: async (args) => JSON.stringify(await myTracker.get(String(args.id))),
};

onEvent((e) => console.log(e.type));
const report = await runSwarm({
  ask: "Fix the bug in ABC-1",
  target: ".",
  settings: loadSettings({ provider: "anthropic" }),
  confirm: async () => true,
  tools: [lookup],
});
console.log(report.status, report.outputs.patch);
```

`runSwarm` also takes your own `provider` (anything with `complete()`), `sandbox` and `extensions`. Tools you pass run in your process, so they are only as safe as you write them.

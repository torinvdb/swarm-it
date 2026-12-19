# Using swarm-it from an agent harness

A harness (Claude Code, Codex, Cursor, your own script) can use swarm-it for a workstream and take the result back. Two interfaces do the same thing:

| Interface | Use when |
| --- | --- |
| MCP server, `swarm-it mcp` | The harness speaks MCP. |
| CLI with `--json` | Anything that can run a command. |

Runs never change the target folder. They work on a copy and produce a patch. Only `apply` writes to your repo.

## Install for a harness

The one-line setups are in the [README](../README.md#add-to-your-agent). They start the server with `npx -y swarm-it mcp`, which fetches the package on first use. For a faster start, install it once and use `swarm-it mcp` as the command instead:

```sh
npm install -g swarm-it
swarm-it doctor
```

### Claude Code

```sh
/plugin install swarm-it --marketplace torinvdb/swarm-it    # MCP server plus a skill
claude mcp add swarm-it -- npx -y swarm-it mcp              # MCP server only
```

Or commit a `.mcp.json` at the repo root so everyone on the project gets it:

```json
{ "mcpServers": { "swarm-it": { "command": "npx", "args": ["-y", "swarm-it", "mcp"] } } }
```

### Codex

```sh
codex mcp add swarm-it -- npx -y swarm-it mcp
```

Codex waits 60 seconds for a tool call by default. `swarm_status` waits up to 50, so the default is enough. To set it, or to pass a key through, edit `~/.codex/config.toml`:

```toml
[mcp_servers.swarm-it]
command = "npx"
args = ["-y", "swarm-it", "mcp"]
env_vars = ["ANTHROPIC_API_KEY"]
tool_timeout_sec = 120
```

### Cursor

`.cursor/mcp.json` in the project, or `~/.cursor/mcp.json` for every project:

```json
{ "mcpServers": { "swarm-it": { "command": "npx", "args": ["-y", "swarm-it", "mcp"] } } }
```

### Local only

The MCP server is `swarm-it mcp`, a process your harness starts on your machine and talks to over stdin and stdout. It opens no port and calls no swarm-it service. It has no npm dependencies; it is plain Node. Runs, patches and logs stay in `.swarm-it/` in your project. The only outbound traffic is to the model provider you configure, and none at all with `ollama`, `lmstudio` or `offline`.

### Other clients

Any MCP client that starts a stdio server works. The server speaks the stateless 2026-07-28 revision (`server/discover`, per-request `_meta`) and the older `initialize` handshake (2025-03-26 to 2025-11-25). Logs go to stderr.

Model and sandbox settings come from the same places as the CLI: environment variables (`SWARM_IT_PROVIDER`, `ANTHROPIC_API_KEY`, ...) and `.swarm-it.json` in the folder the server starts in. Each `swarm_start` call can override them with `options`.

## The flow

```
swarm_plan  ->  (edit objective / subtasks)  ->  swarm_start  ->  swarm_status (wait)  ->  swarm_result  ->  swarm_apply branch
```

| Tool | Input | Returns |
| --- | --- | --- |
| `swarm_plan` | `task`, `target`, `options` | `objective` and `plan.subtasks`, in the shape `swarm_start` takes |
| `swarm_start` | `task` or `objective`, optional `subtasks`, `target`, `options` | `run` id, at once |
| `swarm_status` | `run`, `wait_seconds` (0 to 50) | `state`: running, done, cancelled, crashed. Also `status`, `stage`, `round`, `workers`, `tokens` |
| `swarm_result` | `run`, `include_patch` | Handoff bundle, below |
| `swarm_apply` | `run`, `branch`, `base`, `to`, `check` | Branch, commit and changed files |
| `swarm_cancel` | `run` | Final state. Stops the process and removes its containers |
| `swarm_runs` | | All runs with state and status |

Tools are listed in this order every time, so clients can cache the list.

### Delegate your own split

When the harness has already decided how to split the work, pass `subtasks`. The planner model is skipped. swarm-it still orders the subtasks into waves by `depends_on`, keeps two writers off the same files, and caps width by budget.

```json
{
  "task": "Add input validation to the three API handlers",
  "subtasks": [
    { "id": "users", "title": "Validate /users", "instructions": "...", "mode": "write", "scope": ["src/api/users.ts"] },
    { "id": "orders", "title": "Validate /orders", "instructions": "...", "mode": "write", "scope": ["src/api/orders.ts"] },
    { "id": "tests", "title": "Tests for all three", "instructions": "...", "mode": "write", "scope": ["test/api"], "depends_on": ["users", "orders"] }
  ]
}
```

| Field | Required | Meaning |
| --- | --- | --- |
| `title`, `instructions` | yes | What the worker does |
| `id` | no | Default `s1`, `s2`, ... |
| `mode` | no | `write` or `read` (default `read`) |
| `scope` | no | Paths the worker may write. Empty means anywhere. |
| `depends_on` | no | Ids that must finish first |

Pass an `objective` too, to fix the end state and checks yourself:

```json
{
  "goal": "Validate input in the API handlers",
  "end_state": "Bad input returns 400 in all three handlers",
  "checks": [{ "id": "c1", "description": "API tests pass", "command": "npm test -- test/api" }]
}
```

Checks with a `command` run in the sandbox. Checks without one are judged by the blind reviewers.

## Handoff bundle

`swarm_result` and `swarm-it handoff --json` return:

| Field | Meaning |
| --- | --- |
| `format` | `swarm-it.handoff/1` |
| `run`, `status`, `reason` | Outcome. `status` is `met`, `not_met`, `budget_exhausted`, `aborted`, `planned` or `failed` |
| `objective` | Goal, end state and checks used |
| `targetCommit`, `targetDirty` | HEAD of the target repo when the run started, and whether it had uncommitted changes |
| `changedFiles`, `patch`, `patchFile` | The work. `include_patch: false` or `--no-patch` leaves out the patch text |
| `answer` | Written findings, for research tasks |
| `checks` | Last round's check results |
| `openFaults` | Review faults still open when the end state was not met. Feed them to your next step |
| `ledger` | Every claim, tagged measured, estimated or guessed |
| `merge` | Commands that merge the work back |

## Merge back

`swarm_apply` with `branch` (CLI: `swarm-it apply <run> --branch <name>`):

1. Starts a temporary worktree at `targetCommit`, the commit the run started from. Override with `base`.
2. Applies the patch there with `git apply --3way` and commits it with your git config, so your signing setting applies.
3. Removes the worktree. The new branch stays. Your checkout and working tree are not touched.

Merge the branch the usual way. Because it starts where the run started, git handles any commits you made since.

```sh
swarm-it apply 20261219-180501-ab12 --branch swarm-it/validation
git merge swarm-it/validation
```

Without `branch`, apply writes to the working tree, the same as `git apply`.

## CLI only

```sh
id=$(swarm-it start "make the date tests pass" --subtasks split.json)
swarm-it wait "$id" --timeout 1800 --json
swarm-it handoff "$id" --json > handoff.json
swarm-it apply "$id" --branch "swarm-it/$id"
```

| Exit code | `wait` |
| --- | --- |
| 0 | Done, end state met |
| 1 | Done, not met, failed, cancelled or crashed |
| 124 | Still running when `--timeout` passed |

`swarm-it run --events` streams one JSON object per line on stdout, each with `run`, `at` and `type`. The last line has type `report` and the full report.

| Event | Data |
| --- | --- |
| `start` | `ask`, `target` |
| `objective` | `goal`, check ids |
| `plan` | `mode`, `width`, `subtasks`, `source` (`planner` or `harness`) |
| `round` | `round`, `mode`, `width` |
| `worker_start`, `worker_done` | `worker`, `status`, `files` |
| `model_call` | Who called, tokens |
| `exec` | Sandboxed command and exit code |
| `conflict` | A patch that did not merge |
| `checks`, `review` | Results per round |
| `round_done` | `met` |
| `finish` | `status`, `reason`, `tokens`, `seconds` |

## Instructions for the harness agent

Put this in `AGENTS.md` or `CLAUDE.md` so the agent knows when to hand work to swarm-it:

```md
## swarm-it

Use the swarm-it MCP tools for tasks that split into parts that do not depend on each other
(several independent files, modules or research questions). Do sequential work yourself.

1. swarm_plan, then check the objective's checks are real commands for this repo.
2. swarm_start with the objective and, if you already know the split, your own subtasks.
3. swarm_status with wait_seconds 50 until state is done.
4. swarm_result. If status is met, swarm_apply with branch "swarm-it/<short-name>" and tell the user the branch.
   If not met, read openFaults and decide whether to fix them yourself or start another run.
```

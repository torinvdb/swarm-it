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

The MCP server is `swarm-it mcp`, a process your harness starts on your machine and talks to over stdin and stdout. It opens no port and calls no swarm-it service. It has no npm dependencies; it is plain Node. Runs, patches and logs stay in `.swarm-it/` in your project. The only outbound traffic is to the model provider you configure (and a sandbox image pull if the image is missing), and none at all with `ollama`, `lmstudio` or `offline`.

To make that a rule rather than a setting, start it with `swarm-it mcp --local-only`: every run then refuses remote models, URL and git targets, image pulls, telemetry, host MCP servers and agent network, and the local model servers are reached without following redirects.

### Other clients

Any MCP client that starts a stdio server works. The server speaks the stateless 2026-07-28 revision (`server/discover`, per-request `_meta`) and the older `initialize` handshake (2025-03-26 to 2025-11-25). Logs go to stderr.

Model and sandbox settings come from the same places as the CLI: flags on `swarm-it mcp`, environment variables (`SWARM_IT_PROVIDER`, `ANTHROPIC_API_KEY`, ...) and `.swarm-it.json` in the folder the server starts in. Each call can override them with `options`. The authority settings (`--mcp`, `--network`, `--allow-effect`, `--otlp`) come only from flags or the environment, never from `.swarm-it.json`.

## The flow

```
swarm_preflight  ->  user approves the routes  ->  swarm_plan (grant)  ->  swarm_start (grant, plan_id)
  ->  swarm_status (wait)  ->  swarm_result  ->  swarm_apply (full run id, branch)
```

| Tool | Input | Returns |
| --- | --- | --- |
| `swarm_preflight` | `target`, `options` | `routes`, `grant` and a `summary` to show the user. Starts nothing and calls nothing |
| `swarm_plan` | `task`, `target`, `grant`, `options` | `plan_id`, `objective` and `plan.subtasks`, in the shape `swarm_start` takes |
| `swarm_start` | `grant`, and `task`, `objective` or `plan_id`; optional `subtasks`, `target`, `options` | `run` id, at once |
| `swarm_status` | `run`, `wait_seconds` (0 to 50) | `state`: running, done, cancelled, crashed. Also `status`, `stage`, `round`, `workers`, `tokens` |
| `swarm_result` | `run`, `include_patch` | Handoff bundle, below |
| `swarm_apply` | full `run` id and one of `branch`, `working_tree`, `export`; optional `base`, `to`, `check`, `reverify` | Branch, commit and changed files, or the export file |
| `swarm_cancel` | full `run` id | Final state, once the run has stopped and its containers are gone, or what still needs cleaning up |
| `swarm_runs` | | All runs with state and status |

### Approval and the grant

`swarm_preflight` lists every route a run with these options may use: model servers, local model probes, the sandbox image pull, MCP servers on the host, agent network, telemetry. Show its `summary` to the user and get a yes before going on. The `grant` is a hash of that list. `swarm_plan` and `swarm_start` refuse without it, and a run refuses to start if its routes no longer hash to it (for example because the options or `.swarm-it.json` changed). A grant approves exactly one list; it is not a session token.

### Run an approved plan

`swarm_plan` writes an approval: the objective, the subtasks, the plan, the budget and the settings that matter. `swarm_start` with `plan_id` runs exactly that, with no new planning calls, and refuses if the target's files, the budget or those settings changed since. Edit-then-run still works the old way: pass the edited `objective` and `subtasks` to `swarm_start` instead.

### Run ids

Read-only tools (`swarm_status`, `swarm_result`) take a run id, a unique prefix, or nothing for the latest run. Tools that change something (`swarm_apply`, `swarm_cancel`, `plan_id`) need the full id. An ambiguous prefix is refused everywhere.

### If the harness disconnects

Runs started with `swarm_start` are separate processes. They keep going if the MCP server or the harness exits, and their results stay in `.swarm-it/`. Use `swarm_cancel` (or `swarm-it cancel <id>`) to stop one.

Tools are listed in this order every time, so clients can cache the list.

### Delegate your own split

When the harness has already decided how to split the work, pass `subtasks`. The planner model is skipped. swarm-it still orders the subtasks into waves by `depends_on`, keeps two writers off the same files, and caps width by budget. Ids must be unique (case does not matter), use letters, digits, `-` or `_`, and every `depends_on` must name another subtask; otherwise the call is refused.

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

Checks with a `command` run in the sandbox and are required unless they say `"required": false`. A run is `met` only when every required check ran and passed. Checks without a command are judged by the blind reviewers, and a run with only those can be `reviewed` at best. Files the check commands run are protected: workers cannot change them.

## Handoff bundle

`swarm_result` and `swarm-it handoff --json` return:

| Field | Meaning |
| --- | --- |
| `format` | `swarm-it.handoff/2` |
| `run`, `status`, `reason` | Outcome. `status` is `met`, `reviewed`, `not_met`, `partial`, `blocked`, `budget_exhausted`, `cancelled`, `aborted`, `planned`, `failed` or `simulated`. See the README for what each means |
| `verification` | `level` (`verified`, `reviewed`, `unverified`, `failed`, `simulated`), the reasons, and how many required checks passed |
| `deliverable` | True only for a met, verified run. `merge` lists delivery commands only then |
| `contributions` | Each worker's outcome: `integrated`, `quarantined`, `conflict`, `empty`, `excluded`, `read` or `failed` |
| `obligations` | Subtasks still open, and why |
| `manifest` | Digest of `manifest.json`, the result tree and the patch hash |
| `objective` | Goal, end state and checks used |
| `targetCommit`, `targetDirty` | HEAD of the target repo when the run started, and whether it had uncommitted changes |
| `changedFiles`, `patch`, `patchFile` | The work. `include_patch: false` or `--no-patch` leaves out the patch text |
| `answer` | Written findings, for research tasks |
| `checks` | Last round's check results |
| `openFaults` | Review faults still open when the end state was not met. Feed them to your next step |
| `ledger` | Every claim, tagged measured, estimated or guessed |
| `merge` | Commands that deliver the work, when it is deliverable; otherwise an `--export` command to read it |

## Merge back

`swarm_apply` with `branch` (CLI: `swarm-it apply <run> --branch <name>`):

1. Refuses unless the run is `met`, its manifest and patch hashes match, and the patch was made from a clean checkout at `targetCommit`.
2. Builds the result in a temporary worktree at `targetCommit`, the commit the run started from, and compares every file with the tree the run verified.
3. Only then commits it with your git config (so your signing setting applies) and creates the branch. With `check`, it stops before the commit and creates nothing.
4. Removes the worktree. Your checkout and working tree are not touched.

Running it again with the same branch is a no-op. A branch of that name with other content is refused. Applying onto another `base`, or a run made from a dirty checkout, needs `reverify`: the approved checks run again in the sandbox on the new result first.

Merge the branch the usual way. Because it starts where the run started, git handles any commits you made since.

```sh
swarm-it apply 20261219-180501-ab12 --branch swarm-it/validation
git merge swarm-it/validation
```

`working_tree` writes the files into the folder instead. It refuses if the folder changed since the run (use `reverify`), and does nothing if the folder already has the result. `export` writes the patch to a file with a header that says how it was verified; it works for any run and delivers nothing.

## CLI only

```sh
swarm-it preflight
id=$(swarm-it start "make the date tests pass" --subtasks split.json --yes)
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
| `model_attempt`, `model_call`, `model_unknown` | Each attempt, each finished call with tokens, and calls whose outcome is unknown |
| `exec` | Sandboxed command and exit code |
| `conflict` | A patch that did not merge |
| `checks`, `review` | Results per round |
| `round_done` | `met`, `verification` |
| `checkpoint` | `round`, `wave`, commit |
| `excluded` | Paths a worker changed outside its scope or in protected files; they were dropped |
| `finish` | `status`, `reason`, `tokens`, `seconds` |

## Instructions for the harness agent

Put this in `AGENTS.md` or `CLAUDE.md` so the agent knows when to hand work to swarm-it:

```md
## swarm-it

Use the swarm-it MCP tools for tasks that split into parts that do not depend on each other
(several independent files, modules or research questions). Do sequential work yourself.

1. swarm_preflight. Show the user its summary and ask before going on.
2. swarm_plan with the grant, then check the objective's checks are real commands for this repo.
3. swarm_start with the grant and plan_id (or the edited objective and your own subtasks).
4. swarm_status with wait_seconds 50 until state is done.
5. swarm_result. If status is met, swarm_apply with the full run id and branch "swarm-it/<short-name>",
   and tell the user the branch. "reviewed" means nothing was executed: say so, do not call it done.
   Otherwise read openFaults and obligations and decide whether to fix them yourself or start another run.
```

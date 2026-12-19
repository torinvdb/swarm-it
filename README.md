<p align="center"><picture><source media="(prefers-reduced-motion: reduce)" srcset="docs/media/hero-still.svg"><img src="docs/media/hero.svg" alt="swarm-it: single or multi-agent sandboxed swarms for task execution" width="100%"></picture></p>

# swarm-it

Hand a task to a swarm of sandboxed agents from the agent you already use. swarm-it decides whether the task should be split at all, runs each part in its own copy of your repo, checks the result with real commands and blind reviewers, and gives you back a branch to merge.

Runs on your machine. No server, no account, no runtime dependencies. It works with any model: Anthropic, OpenAI, or a local Ollama or LM Studio.

See a whole run in a few seconds, with no model and no cost: `npx -y swarm-it demo`. The demo is labeled as a simulation: a scripted model, and checks that are not executed.

<p align="center"><picture><source media="(prefers-reduced-motion: reduce)" srcset="docs/media/overview-still.svg"><img src="docs/media/overview.svg" alt="Task, plan one or N agents, run them sandboxed, check with tests and blind review, get a branch ready to merge" width="100%"></picture></p>

## Clone and go

```bash
git clone https://github.com/torinvdb/swarm-it && cd swarm-it
node scripts/swarm-it.mjs doctor
```

Nothing else to install. The launcher builds on first use. Open the folder in your agent and it is ready:

| Agent | What it finds |
| --- | --- |
| Claude Code | The `swarm-it` skill in `.claude/skills/` and the MCP server in `.mcp.json` (approve it when asked) |
| Cursor | The MCP server in `.cursor/mcp.json` |
| Codex and others | `AGENTS.md`, with the commands to run |

Then ask: "use swarm-it to add input validation to the handlers in ~/code/my-app".

## Add to your agent

To use swarm-it from any folder without a clone:

| Agent | Command |
| --- | --- |
| Claude Code | `/plugin install swarm-it --marketplace torinvdb/swarm-it` |
| Claude Code, MCP only | `claude mcp add swarm-it -- npx -y swarm-it mcp` |
| Codex | `codex mcp add swarm-it -- npx -y swarm-it mcp` |
| Cursor | Add the JSON below to `.cursor/mcp.json` |
| Any other MCP client | Add the JSON below to its MCP config |

```json
{ "mcpServers": { "swarm-it": { "command": "npx", "args": ["-y", "swarm-it", "mcp"] } } }
```

The Claude Code plugin also adds a skill that tells Claude when to hand work to swarm-it. With the other commands, the agent learns this from the tool descriptions.

Or paste this into your agent and let it do the setup:

```text
Add the swarm-it MCP server to yourself. It is the npm package "swarm-it", started with `npx -y swarm-it mcp` over stdio.
Use your own command for adding an MCP server (for example `claude mcp add` or `codex mcp add`), or your MCP config file.
Then call its swarm_runs tool to confirm it works, and tell me which model provider it will use.
Docs: https://github.com/torinvdb/swarm-it#readme
```

swarm-it calls its own model, separate from your agent's. Set `ANTHROPIC_API_KEY` or `OPENAI_API_KEY`, or run Ollama or LM Studio. To try it with no model, set `SWARM_IT_PROVIDER=offline`.

Then ask your agent something like "use swarm-it to add input validation to the three API handlers". What happens next:

| Step | Tool |
| --- | --- |
| List what the run may reach (models, image pulls, host tools) and get your OK | `swarm_preflight` |
| Turn the task into an objective with checks, and a plan | `swarm_plan` |
| Run it, or run the approved plan unchanged, in the background | `swarm_start` |
| Follow it | `swarm_status` |
| Get the patch, check results and open issues | `swarm_result` |
| Commit a verified result on a new branch, without touching your checkout | `swarm_apply` |

## Use it from the terminal

```
$ swarm-it run "make the failing tests in src/date pass"

Goal:       Make every test under src/date pass without changing other modules.
End state:  npm test exits 0 and no file outside src/date is changed.
Checks:
  c1  Test suite passes
      $ npm test
Budget:     1,000,000 tokens, 30 min, up to 4 workers, 3 rounds
Mode:       one agent (rule)
Why:        Every subtask depends on the one before it. Sequential work does worse when split across agents.
Start? [Y/n]
```

## Install the CLI

Needs Node.js 20 or newer and git. Docker is needed to run commands and checks. Without Docker, agents can still read and edit files.

No runtime dependencies: the package is its own code plus Node's standard library. Everything runs on your machine. Nothing talks to a swarm-it server; the only network calls go to the model provider you pick.

| Method | Command |
| --- | --- |
| npx | `npx -y swarm-it doctor` |
| Global install | `npm install -g swarm-it` |
| Docker | see [Run in Docker](#run-in-docker) |
| From source | `git clone https://github.com/torinvdb/swarm-it && cd swarm-it && npm install && npm link` |

Then check your setup:

```
swarm-it doctor          # node, git, Docker, model provider
swarm-it doctor --deep   # also starts a sandbox and calls the provider
```

## Quick start

```
swarm-it demo
swarm-it doctor
swarm-it plan "add input validation to the signup handler and a test for it"
swarm-it run --plan <run-id-from-plan>
swarm-it apply <run-id> --branch swarm-it/validation
```

What each step costs and touches:

| Step | Model calls | What it reaches |
| --- | --- | --- |
| `demo` | none | Nothing. A built-in project in a temp folder. |
| `doctor` | none | Nothing. It looks for Docker, git and a provider without starting anything. `--deep` starts a sandbox and calls the provider once. |
| `plan` | 2: objective and planner | Your model provider. You approve the list of routes first. |
| `run --plan <id>` | workers, review, fix rounds; no new planning | Your model provider and the Docker sandbox. The plan, budget and settings must match what you approved, or it refuses. |
| `apply <id> --branch <name>` | none | Your git repo. Only a `met` run is delivered. |

`run "<task>"` does plan and run in one step and asks before it starts. swarm-it never changes your folder during a run; agents work on copies, and `apply` is the only command that writes back.

Run ids are printed by every command and listed by `swarm-it runs`. Commands that change something (`apply`, `cancel`, `resume`, `run --plan`) need the full id. Commands that only read (`inspect`, `status`, `handoff`, `viz`) also take `latest` or a unique prefix.

With `--provider offline` the whole pipeline runs with placeholder work and no model. Such runs end as `reviewed` at best, never `met`, and are never counted in stats.

## What "met" means

| Status | Meaning | Can `apply` deliver it? |
| --- | --- | --- |
| `met` | Every required check ran in the sandbox and passed, review found nothing blocking, and no subtask was left open | Yes |
| `reviewed` | Reviewers passed it, but no check could run (no Docker, or only descriptive checks) | No. `--export` to read the patch |
| `not_met` | A required check failed | No |
| `partial` | Some subtasks failed or stopped and were set aside, not merged | No |
| `blocked` | A required check could not run | No |
| `budget_exhausted`, `cancelled`, `aborted` | Stopped before a verdict | No. `resume <id>` continues a cancelled or out-of-budget run |
| `simulated` | The demo | No |

A worker that fails or hits its step limit never has its changes merged. They are kept in the run folder as `quarantined.patch`, and a fix subtask must take the work over and pass the checks before the run can be met. Every run writes `manifest.json` with hashes of the patch, the checks and the result tree; `apply` refuses a run whose files do not match it.

## Approval and what a run may reach

Before anything starts, swarm-it lists every place the run may reach: model servers, the sandbox image pull, MCP servers on the host, agent network, telemetry. `swarm-it preflight` prints the list and its grant (a hash of the list) without starting anything. A run asks you to approve the list, or takes `--yes`, or `--grant <hash>` to approve only that exact list. Background runs and the MCP server always pin the grant.

| Setting | Default | Who can turn it on |
| --- | --- | --- |
| Agent network (`--network`) | off | Flag or environment only |
| MCP servers on the host (`--mcp`) | off | Flag or environment only |
| MCP tools that change things (`--allow-effect server/tool`) | none; only tools marked read-only are offered | Flag or environment only |
| Telemetry (`--otlp`) | off | Flag or environment only |
| Only local models (`--local-only`) | off | Anyone |
| Protected paths (`--protect <glob>`) | `.swarm-it.json`, `.swarm-it/` and files the checks run | Anyone |

A `.swarm-it.json` in a cloned repo cannot turn on the first four. They are ignored there, with a warning, so opening someone else's project never grants it network, host processes or telemetry.

An MCP tool call that changes something is written to `effects.jsonl` before it is sent and again with its outcome. If the outcome is unknown (a timeout, a crash), it is never sent again, and `resume` refuses until you check it by hand.

## Modes

| Mode | What runs | Use it for |
| --- | --- | --- |
| `auto` (default) | Code picks one agent or a swarm from the plan, with blind review | Tasks with parts that may be independent |
| `single` | One agent, no planner, no reviewers; the checks still decide `met` | Small, sequential or well-tested changes |
| `verify` | One agent, no planner, one reviewer | A single change you want a second look at |

`--mode single` costs the least. Whether `auto` completes more tasks than `single` for the tokens it uses is what the [evaluation](docs/evaluation.md) measures; until it has a result with an interval, this README makes no claim either way, and the rule there is to keep the simpler mode when the result is inconclusive.

## Model providers

swarm-it picks a provider in this order: `--provider`, then `SWARM_IT_PROVIDER`, then whatever it finds.

| Provider | Setup | Default model |
| --- | --- | --- |
| `anthropic` | `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, or `ant auth login` (needs the `ant` CLI on PATH) | `claude-opus-5-5` |
| `openai` | `OPENAI_API_KEY` and `--model` | none, pass `--model` |
| `ollama` | `ollama serve` running locally | first installed model |
| `lmstudio` | LM Studio server running locally | first loaded model |
| `openai` + `--base-url` | Any OpenAI-compatible server: vLLM, llama.cpp, OpenRouter, Groq | pass `--model` |
| `offline` | Nothing. Runs the pipeline with placeholder work. | none |

Agents talk to models through plain JSON replies, not provider-specific tool calling, so any model that can follow JSON instructions works. Small local models may fail to follow the format; swarm-it retries and reports it.

Use a different model for review with `--review-provider` and `--review-model`. A reviewer from another model family is less likely to favour output that reads like its own.

When the Anthropic provider is used with Claude Opus 5.5, Opus 5, Sonnet 5.5 or Fable 5.x, swarm-it enables server-side refusal fallbacks (`fallbacks: "default"`), so a declined request is retried on a fallback model instead of failing the run.

## How a run works

<p align="center"><picture><source media="(prefers-reduced-motion: reduce)" srcset="docs/media/pipeline-still.svg"><img src="docs/media/pipeline.svg" alt="Task to objective, decide, sandboxed workers, merge, checks and blind review, with a fix round back to decide" width="100%"></picture></p>

Animated replay: [docs/demo/index.html](docs/demo/index.html), or `swarm-it viz` for your own runs ([Replays](#replays)).

| Stage | What happens |
| --- | --- |
| Copy | The target is copied into `.swarm-it/runs/<id>/base` as a fresh git repo. `.git`, `node_modules`, `.env*`, keys and other secret-looking files are left out. Symlinks are skipped. |
| Objective | The request is rewritten into a goal, an end state, 1 to 5 checks (shell commands where possible) and the budget. You confirm it before work starts. |
| Plan | A planner proposes subtasks with scopes and dependencies. Code, not the model, decides one agent or a swarm and the width. |
| Work | Each worker gets its own copy and a tool loop: list, read, search, write, edit, run, done. Commands run only in the sandbox. |
| Merge | Patches from finished workers are applied to an integration copy. Only paths in the subtask's scope and not protected leave a worker. Conflicts are recorded and dropped; work from failed workers is set aside. |
| Check | Each check command runs in a fresh sandbox against the merged result. |
| Review | Reviewers see the objective, the merged diff, check results and the workers' claims. They never see worker transcripts or reasoning. If reviewers split, an adjudicator decides. |
| Stop | Met when every required check passes, review passes and no subtask is left open. Otherwise a fix round is planned from the failures and the open subtasks, until `--rounds`, `--tokens` or `--minutes` runs out. After each wave a checkpoint is written, so a stopped run can `resume`. |
| Report | Summary, evidence ledger, `result.patch` and `answer.md` (for research tasks). |

### Swarm or not

<p align="center"><picture><source media="(prefers-reduced-motion: reduce)" srcset="docs/media/decide-still.svg"><img src="docs/media/decide.svg" alt="A chain runs as one agent, independent parts run as a swarm, overlapping writers run in separate waves" width="100%"></picture></p>

The planner only proposes subtasks. These rules decide:

| Situation | Result |
| --- | --- |
| One subtask | One agent |
| Subtasks form a chain (each needs the last) | One agent, subtasks given as a checklist |
| Dependency cycle | One agent |
| Write subtasks with overlapping scopes | Put in separate waves, never in parallel |
| Independent subtasks | Swarm. Width is the smallest of: subtasks that can run at once, `--workers`, and the tokens left / 60,000 |

History: every finished real run appends its mode, width, outcome and token use to `.swarm-it/stats.jsonl`. Once a width has 3 or more runs in this project, the plan shows the width that did best there as advice. It never changes the route: a handful of runs on different tasks is not evidence.

The rules come from published results. See [docs/research.md](docs/research.md) for sources and numbers. In short: parallel agents help on parallel work such as research across sources, hurt on sequential work, cost several times more tokens, and conflict when they write the same files.

## Commands

| Command | What it does |
| --- | --- |
| `swarm-it demo` | A full run on a built-in project. Simulated: no model, no commands, never counted. |
| `swarm-it run "<task>" [target]` | Run the task. Target is a folder (default `.`), a file, a URL, a git URL, or `none`. |
| `swarm-it plan "<task>" [target]` | Show objective and plan, then stop. Writes an approval that `run --plan <id>` executes unchanged. `--json` output can be edited and passed back with `--objective`. |
| `swarm-it run --plan <id>` | Run an approved plan with no new planning calls. Refuses if the target, budget or settings changed. |
| `swarm-it resume <id>` | Continue a cancelled or out-of-budget run from its last finished wave, with the same settings. |
| `swarm-it preflight [target]` | List what a run with these settings may reach, and its grant. Starts nothing. |
| `swarm-it doctor [--deep]` | Check the setup without starting anything. Exit code 1 if anything fails. |
| `swarm-it runs` | List runs with status and token use. |
| `swarm-it inspect [run]` | Full report for a run (default `latest`). `--format md` or `--json`. |
| `swarm-it apply <id> --branch <name>` | Commit a met run on a new branch from the commit the run started from. The checkout is not touched. Running it again is a no-op. |
| `swarm-it apply <id> --working-tree` | Write a met run's changes into the folder. Refuses if the folder changed since the run. |
| `swarm-it apply <id> --export <file>` | Write the patch to a file, labeled with its evidence. Works for any run; delivers nothing. |
| `swarm-it viz [run]` | Write `replay.html` for a run. Task text, claims and reasons are left out unless `--include-text`. |
| `swarm-it start "<task>" [target]` | Same as `run`, in the background. Prints the run id. |
| `swarm-it status [run]` / `wait [run]` / `cancel <id>` | Poll, block until done, or stop a background run. `cancel` returns once the run has stopped and its containers are gone, or says what to clean up. |
| `swarm-it handoff [run]` | Result bundle for whoever takes the work next. |
| `swarm-it mcp` | MCP server on stdio. |

`apply` also takes `--check` (build and verify the result, change nothing) and `--reverify` (the target moved since the run: apply onto the new base after the approved checks pass again in the sandbox).

The task can also come from stdin: `cat task.md | swarm-it run - --yes`.

## Use from an agent harness

See [Add to your agent](#add-to-your-agent). Harnesses can also delegate their own split, follow runs and merge back from the CLI:

| Step | MCP tool | CLI |
| --- | --- | --- |
| See and approve the routes | `swarm_preflight` | `preflight --json` |
| Plan, then edit objective or subtasks | `swarm_plan` with `grant` | `plan --json` |
| Delegate | `swarm_start` with `grant` (optional `subtasks` or `plan_id`) | `start --grant`, `--subtasks file.json`, `--plan <id>` |
| Follow | `swarm_status` with `wait_seconds` | `status`, `wait`, `run --events` |
| Take the result | `swarm_result` | `handoff --json` |
| Merge back | `swarm_apply` with the full run id and `branch` | `apply <id> --branch` |
| Stop | `swarm_cancel` | `cancel` |

Setup for each harness, the handoff format and the event list: [docs/harness.md](docs/harness.md).

## Options

| Option | Default | Meaning |
| --- | --- | --- |
| `--provider` | detected | `anthropic`, `openai`, `ollama`, `lmstudio`, `offline` |
| `--model` | per provider | Model id |
| `--base-url` | per provider | OpenAI-compatible server URL |
| `--review-provider`, `--review-model`, `--review-base-url` | same as main | Model used for blind review |
| `--tokens` | 1000000 | Token budget for the run |
| `--minutes` | 30 | Time budget |
| `--workers` | 4 | Most agents at once |
| `--rounds` | 3 | Most rounds, including fix rounds |
| `--steps` | 30 | Most tool calls per agent |
| `--reviewers` | 2 | Blind reviewers, 0 to 3 |
| `--attempts` | 1 | Candidates per write subtask, in `auto` mode. The one that passes the most checks is kept |
| `--mode` | auto | `auto`, `single` or `verify`. See [Modes](#modes) |
| `--local-only` | off | Only model servers on this machine. Refuses anything remote |
| `--protect` | | Paths agents may never change. Repeat or separate with commas |
| `--mcp` | off | Start the MCP servers in `.swarm-it.json`. They run on the host |
| `--allow-effect` | | MCP tool that may change things, as `server/tool` or `server/*`. Repeatable |
| `--otlp` | | OpenTelemetry collector URL for traces, e.g. `http://localhost:4318` |
| `--sandbox` | auto | `auto`, `docker` or `none` |
| `--image` | node:22-trixie-slim | Sandbox image. Use one with your project's toolchain. |
| `--network` | off | Give sandboxed commands network access |
| `--cpus`, `--memory` | 2, 2g | Sandbox limits per command |
| `--command-timeout` | 300 | Seconds per sandboxed command |
| `-y`, `--yes` | | Approve the routes and the objective without asking |
| `--grant` | | Approve only if the routes still hash to this |
| `--plan` | | Run an approved plan by its run id |
| `--objective` | | Use a saved objective file |
| `--subtasks` | | Use your own subtasks instead of the planner |
| `--events` | | Stream events to stdout as JSON lines; the report is the last line |
| `--format` | summary | `summary`, `md`, `json` |
| `--json` | | JSON output, including errors |
| `-q`, `--quiet` | | No progress lines on stderr |
| `--runs-dir` | .swarm-it | Where runs and stats are kept |

Defaults can be set in `.swarm-it.json` in the folder you run from, using the camelCase names. `mcp`, `network`, `allowEffects` and `otlp` are ignored there; see [Approval](#approval-and-what-a-run-may-reach).

```json
{
  "provider": "ollama",
  "model": "qwen3:32b",
  "reviewModel": "gpt-oss:20b",
  "image": "python:3.13-slim",
  "workers": 3
}
```

Environment variables: `SWARM_IT_PROVIDER`, `SWARM_IT_MODEL`, `SWARM_IT_BASE_URL`, `SWARM_IT_API_KEY`, `SWARM_IT_REVIEW_PROVIDER`, `SWARM_IT_REVIEW_MODEL`, `SWARM_IT_REVIEW_BASE_URL`, `SWARM_IT_IMAGE`, `SWARM_IT_SANDBOX`, `SWARM_IT_MODE`, `SWARM_IT_LOCAL_ONLY=1`, `SWARM_IT_MCP=1`, `SWARM_IT_ALLOW_EFFECTS` (comma list), `SWARM_IT_OTLP` (or `OTEL_EXPORTER_OTLP_ENDPOINT`). Flags beat environment, environment beats the config file.

## Extend it

| Add | How |
| --- | --- |
| Agent roles | A Markdown file per role in `.swarm-it/roles/`: instructions, a tool allowlist, an optional model. The planner assigns them. `kind: reviewer` adds a review lens |
| Your own tools | `"tools"` in `.swarm-it.json`: a fixed shell command agents can call, run in the sandbox |
| MCP tools | `"mcpServers"` in `.swarm-it.json` with the tools agents may call. Starts only with `--mcp` |
| Best of N | `--attempts 3` |
| Traces | `--otlp <url>`: one OpenTelemetry trace per run, gen_ai attributes |
| Library | `import { runSwarm } from "swarm-it"`, with your own provider, sandbox and tools |

```markdown
<!-- .swarm-it/roles/tester.md -->
---
description: Writes a failing test, then the fix
tools: [read, search, write, edit, run]
---
Write a failing test first. Change the code until it passes. Never edit a test to make it pass.
```

Details: [docs/extending.md](docs/extending.md). How this compares to openai/swarm, swarms and agency-swarm: [docs/comparison.md](docs/comparison.md).

## Sandbox

<p align="center"><picture><source media="(prefers-reduced-motion: reduce)" srcset="docs/media/sandbox-still.svg"><img src="docs/media/sandbox.svg" alt="Each command runs in a fresh container with no network and no host secrets" width="100%"></picture></p>

Every agent command and every check runs in a new container:

| Setting | Value |
| --- | --- |
| Network | `--network none` unless `--network` is passed |
| Filesystem | Root is read-only. Only the agent's copy (at `/work`) and a 512 MB `/tmp` are writable. |
| Privileges | All capabilities dropped, `no-new-privileges`, runs as your user id |
| Limits | `--cpus`, `--memory`, 512 processes, `--command-timeout` |
| Environment | Only `HOME=/tmp` and `CI=1`. No API keys or host variables. |

File tools (list, read, search, write, edit) run in the swarm-it process against the agent's copy. They refuse paths outside the copy, symlinks that resolve outside it, and the `.git` entry. Write tools also enforce the subtask's scope. After a worker finishes, swarm-it checks that the copy's `.git` link was not changed before running git on it, and runs git with hooks and fsmonitor disabled.

`--network` is all or nothing. Per-host allow lists are not supported yet.

Every command that ran is recorded in the run's `events.jsonl` with its exit code.

Read-only subtasks get their copy mounted read-only. Command tools from `.swarm-it.json` run in this same sandbox. MCP servers do not: they run on the host, which is why they need `--mcp`. They start in the folder you ran swarm-it from, with only `PATH`, `HOME`, locale and temp variables plus the `env` you list for them, so your API keys are not passed on.

## Run in Docker

The image `ghcr.io/torinvdb/swarm-it` is distroless Debian 13 (node, git, the Docker CLI and swarm-it), runs as a nonroot user, and has no shell or package manager. It is built for amd64 and arm64. Each release image is scanned, signed and ships with an SBOM; see [Verify a release](#verify-a-release).

To run sandboxed commands it needs the host Docker socket and the host path of your project, so sandbox mounts point at the right folder.

```sh
docker run --rm -it --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges \
  --user "$(id -u):$(id -g)" --group-add "$(stat -c %g /var/run/docker.sock)" \
  -v /var/run/docker.sock:/var/run/docker.sock \
  -v "$PWD:/work" -e SWARM_IT_HOST_ROOT="$PWD" \
  -e ANTHROPIC_API_KEY \
  ghcr.io/torinvdb/swarm-it run "your task"
```

`--user` makes files written to your folder yours. `--group-add` lets the nonroot user reach the Docker socket. On Docker Desktop (macOS, Windows) use `--group-add 0` and leave out `--user`. To build the image yourself: `docker build -t swarm-it .`

Mounting the Docker socket gives the container control of the host Docker daemon. If you do not want that, leave the socket out and pass `--sandbox none`: agents can still edit files, but no commands or checks run.

To reach Ollama on the host from the container, use `--provider ollama --base-url http://host.docker.internal:11434/v1` (on Linux add `--add-host host.docker.internal:host-gateway`).

## Verify a release

Every release is built by GitHub Actions from a signed tag, and only after tests, `npm audit` and an image scan pass with no fixable high or critical findings.

| Artifact | Check |
| --- | --- |
| npm package | `npm audit signatures` in a project that depends on it. The package has npm provenance. |
| npm tarball | `gh attestation verify swarm-it-<version>.tgz --repo torinvdb/swarm-it` |
| Image signature | `cosign verify ghcr.io/torinvdb/swarm-it:<version> --certificate-identity-regexp '^https://github.com/torinvdb/swarm-it/.github/workflows/release.yml@refs/tags/v' --certificate-oidc-issuer https://token.actions.githubusercontent.com` |
| Image provenance | `gh attestation verify oci://ghcr.io/torinvdb/swarm-it:<version> --repo torinvdb/swarm-it` |
| SBOMs | CycloneDX files for the package and the image are attached to each [GitHub release](https://github.com/torinvdb/swarm-it/releases). |

## Run folder

```
.swarm-it/
  stats.jsonl                 one line per finished run, used for measured width
  runs/<id>/
    report.json               everything below, in one file
    manifest.json             hashes of the snapshot, checks, patch and result tree; apply checks it
    objective.json  plan.json  approval.json (plan only)  checkpoint.json
    effects.jsonl             MCP calls that change things: intent, then outcome
    delivery.json             receipts of every apply
    events.jsonl              model calls with token counts, commands with exit codes, conflicts
    workers/<id>/transcript.jsonl  result.json  patch.diff
    reviews/round-<n>.json
    result.patch  answer.md
    base/  ws/                working copies
```

Add `.swarm-it/` to your `.gitignore`.

## Replays

`swarm-it viz [run]` writes `.swarm-it/runs/<id>/replay.html`: a top-down replay of the run with no network requests and no file names or paths. The task text, claims and reasons are left out unless you pass `--include-text`, so a replay is safe to share. With reduced motion turned on in your system, it opens on the final frame. Each worker is a light trail into its sandbox and back, check lamps go green or red, and fix rounds loop back to the decide step.

[docs/demo/index.html](docs/demo/index.html) has three sample runs, marked as samples. Drag a `report.json` onto it to replay that run. With GitHub Pages on for `docs/`, it is served at `https://torinvdb.github.io/swarm-it/demo/`.

## Evidence ledger

Every report ends with a ledger. Each line is tagged:

| Basis | Meaning | Examples |
| --- | --- | --- |
| measured | Observed by swarm-it | Check exit codes, token counts reported by the provider, patch conflicts, measured width |
| estimated | Judged or derived | Review verdicts, width chosen by rule, token counts when the provider reports none |
| guessed | Unverified | Worker self-reports |

## Errors and exit codes

Errors always say how to fix them. With `--json` they are printed to stdout:

```json
{ "error": { "code": "config", "message": "No model provider found.", "fix": "Do one of: set ANTHROPIC_API_KEY; ..." } }
```

| Exit code | Meaning |
| --- | --- |
| 0 | Objective met, or the command succeeded |
| 1 | Objective not met, budget exhausted, or a runtime error |
| 2 | Usage or configuration error |
| 124 | `wait` timed out |
| 130 | Not approved, cancelled, or stopped with Ctrl-C |

## Limits

- The default sandbox image has Node.js only. Pass `--image` with your toolchain, for example `python:3.13-slim`.
- With network off, commands such as `npm install` fail unless dependencies are already in the copied folder. `node_modules` is not copied. Use `--network` or an image with dependencies baked in.
- Reviewers judge from the diff and check output. They cannot run code themselves.
- Each model call reserves its input estimate plus its output cap before it is sent, and calls in flight are capped by `--workers`, so parallel calls cannot overshoot the budget together. A call cut off after it was sent counts its whole reservation. Part of the budget is kept back so review can always run.
- The first Ctrl-C or SIGTERM stops a run cleanly: calls and commands are aborted, containers removed, and a report written. A second one exits at once.
- `--attempts` multiplies the tokens of each write subtask by the number of attempts.

## Development

```
npm install
npm test          # builds, then runs node --test; Docker tests are skipped if Docker is not running
SWARM_IT_REQUIRE_DOCKER=1 npm test   # fail instead of skipping when Docker is missing (the CI Docker lane)
npm run media     # regenerates docs/media/*.svg (animated and still) and docs/demo/index.html
npm run bench -- --provider anthropic --yes   # paired evaluation, see docs/evaluation.md
```

The diagrams are generated by [scripts/media.ts](scripts/media.ts), not drawn by hand. They animate with SVG only, so they play in a README, and each has a still version that the README shows to people who ask for reduced motion. The replay page is plain canvas code in [assets/replay.html](assets/replay.html), with no libraries.

## License

MIT

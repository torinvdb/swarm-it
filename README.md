<p align="center"><img src="docs/media/hero.svg" alt="swarm-it" width="100%"></p>

# swarm-it

Hand a task to a swarm of sandboxed agents from the agent you already use. swarm-it decides whether the task should be split at all, runs each part in its own copy of your repo, checks the result with real commands and blind reviewers, and gives you back a branch to merge.

Runs on your machine. No server, no account, no runtime dependencies. It works with any model: Anthropic, OpenAI, or a local Ollama or LM Studio.

<p align="center"><img src="docs/media/overview.svg" alt="Task, plan one or N agents, run them sandboxed, check with tests and blind review, get a branch ready to merge" width="100%"></p>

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
| Turn the task into an objective with checks, and a plan | `swarm_plan` |
| Run it in the background | `swarm_start` |
| Follow it | `swarm_status` |
| Get the patch, check results and open issues | `swarm_result` |
| Commit it on a new branch, without touching your checkout | `swarm_apply` |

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
# Try the whole pipeline with no model and no cost
swarm-it run "survey this folder" --provider offline --yes

# Real run in the current folder
export ANTHROPIC_API_KEY=...
swarm-it run "add input validation to the signup handler and a test for it"

# Look at the result, then apply the patch to your folder
swarm-it inspect latest
swarm-it apply latest
```

swarm-it never changes your folder during a run. Agents work on copies. `apply` writes the final patch back when you ask for it.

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

<p align="center"><img src="docs/media/pipeline.svg" alt="Task to objective, decide, sandboxed workers, merge, checks and blind review, with a fix round back to decide" width="100%"></p>

Animated replay: [docs/demo/index.html](docs/demo/index.html), or `swarm-it viz` for your own runs ([Replays](#replays)).

| Stage | What happens |
| --- | --- |
| Copy | The target is copied into `.swarm-it/runs/<id>/base` as a fresh git repo. `.git`, `node_modules`, `.env*`, keys and other secret-looking files are left out. Symlinks are skipped. |
| Objective | The request is rewritten into a goal, an end state, 1 to 5 checks (shell commands where possible) and the budget. You confirm it before work starts. |
| Plan | A planner proposes subtasks with scopes and dependencies. Code, not the model, decides one agent or a swarm and the width. |
| Work | Each worker gets its own copy and a tool loop: list, read, search, write, edit, run, done. Commands run only in the sandbox. |
| Merge | Worker patches are applied to an integration copy with `git apply --3way`. Conflicts are recorded and dropped. |
| Check | Each check command runs in a fresh sandbox against the merged result. |
| Review | Reviewers see the objective, the merged diff, check results and the workers' claims. They never see worker transcripts or reasoning. If reviewers split, an adjudicator decides. |
| Stop | Met when no check fails and review passes. Otherwise a fix round is planned from the failures, until `--rounds`, `--tokens` or `--minutes` runs out. |
| Report | Summary, evidence ledger, `result.patch` and `answer.md` (for research tasks). |

### Swarm or not

<p align="center"><img src="docs/media/decide.svg" alt="A chain runs as one agent, independent parts run as a swarm, overlapping writers run in separate waves" width="100%"></p>

The planner only proposes subtasks. These rules decide:

| Situation | Result |
| --- | --- |
| One subtask | One agent |
| Subtasks form a chain (each needs the last) | One agent, subtasks given as a checklist |
| Dependency cycle | One agent |
| Write subtasks with overlapping scopes | Put in separate waves, never in parallel |
| Independent subtasks | Swarm. Width is the smallest of: subtasks that can run at once, `--workers`, tokens / 60,000, and the measured width if there is one |

Measured width: every finished run appends its mode, width, outcome and token use to `.swarm-it/stats.jsonl`. Once a width has 3 or more runs in this project, the width with the best success rate (ties go to fewer tokens) caps future runs. The report marks the width as `measured` or `rule`.

The rules come from published results. See [docs/research.md](docs/research.md) for sources and numbers. In short: parallel agents help on parallel work such as research across sources, hurt on sequential work, cost several times more tokens, and conflict when they write the same files.

## Commands

| Command | What it does |
| --- | --- |
| `swarm-it run "<task>" [target]` | Run the task. Target is a folder (default `.`), a file, a URL, a git URL, or `none`. |
| `swarm-it plan "<task>" [target]` | Show objective and plan, then stop. `--json` output can be edited and passed back with `--objective`. |
| `swarm-it doctor [--deep]` | Check the setup. Exit code 1 if anything fails. |
| `swarm-it runs` | List runs with status and token use. |
| `swarm-it inspect [run]` | Full report for a run (default `latest`). `--format md` or `--json`. |
| `swarm-it apply [run] [--to dir] [--check]` | Apply the run's patch to the working tree. `--check` only tests that it applies. |
| `swarm-it apply [run] --branch <name> [--base <ref>]` | Commit the patch on a new branch that starts at the commit the run started from. The checkout is not touched. |
| `swarm-it viz [run]` | Write `replay.html` for a run, an animated replay you open in a browser. |
| `swarm-it start "<task>" [target]` | Same as `run`, in the background. Prints the run id. |
| `swarm-it status [run]` / `wait [run]` / `cancel <run>` | Poll, block until done, or stop a background run and its containers. |
| `swarm-it handoff [run]` | Result bundle for whoever takes the work next. |
| `swarm-it mcp` | MCP server on stdio. |

The task can also come from stdin: `cat task.md | swarm-it run - --yes`.

## Use from an agent harness

See [Add to your agent](#add-to-your-agent). Harnesses can also delegate their own split, follow runs and merge back from the CLI:

| Step | MCP tool | CLI |
| --- | --- | --- |
| Plan, then edit objective or subtasks | `swarm_plan` | `plan --json` |
| Delegate | `swarm_start` (optional `subtasks`) | `start`, `--subtasks file.json` |
| Follow | `swarm_status` with `wait_seconds` | `status`, `wait`, `run --events` |
| Take the result | `swarm_result` | `handoff --json` |
| Merge back | `swarm_apply` with `branch` | `apply --branch` |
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
| `--attempts` | 1 | Candidates per write subtask. The one that passes the most checks is kept |
| `--mcp` | off | Start the MCP servers in `.swarm-it.json`. They run on the host |
| `--otlp` | | OpenTelemetry collector URL for traces, e.g. `http://localhost:4318` |
| `--sandbox` | auto | `auto`, `docker` or `none` |
| `--image` | node:22-trixie-slim | Sandbox image. Use one with your project's toolchain. |
| `--network` | off | Give sandboxed commands network access |
| `--cpus`, `--memory` | 2, 2g | Sandbox limits per command |
| `--command-timeout` | 300 | Seconds per sandboxed command |
| `-y`, `--yes` | | Skip the confirmation |
| `--objective` | | Use a saved objective file |
| `--subtasks` | | Use your own subtasks instead of the planner |
| `--events` | | Stream events to stdout as JSON lines; the report is the last line |
| `--format` | summary | `summary`, `md`, `json` |
| `--json` | | JSON output, including errors |
| `-q`, `--quiet` | | No progress lines on stderr |
| `--runs-dir` | .swarm-it | Where runs and stats are kept |

Defaults can be set in `.swarm-it.json` in the folder you run from, using the camelCase names:

```json
{
  "provider": "ollama",
  "model": "qwen3:32b",
  "reviewModel": "gpt-oss:20b",
  "image": "python:3.13-slim",
  "workers": 3
}
```

Environment variables: `SWARM_IT_PROVIDER`, `SWARM_IT_MODEL`, `SWARM_IT_BASE_URL`, `SWARM_IT_API_KEY`, `SWARM_IT_REVIEW_PROVIDER`, `SWARM_IT_REVIEW_MODEL`, `SWARM_IT_REVIEW_BASE_URL`, `SWARM_IT_IMAGE`, `SWARM_IT_SANDBOX`, `SWARM_IT_MCP=1`, `SWARM_IT_OTLP` (or `OTEL_EXPORTER_OTLP_ENDPOINT`). Flags beat environment, environment beats the config file.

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

<p align="center"><img src="docs/media/sandbox.svg" alt="Each command runs in a fresh container with no network and no host secrets" width="100%"></p>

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

Command tools from `.swarm-it.json` run in this same sandbox. MCP servers do not: they run on the host with your environment, which is why they need `--mcp`.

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
    objective.json  plan.json
    events.jsonl              model calls with token counts, commands with exit codes, conflicts
    workers/<id>/transcript.jsonl  result.json  patch.diff
    reviews/round-<n>.json
    result.patch  answer.md
    base/  ws/                working copies
```

Add `.swarm-it/` to your `.gitignore`.

## Replays

`swarm-it viz [run]` writes `.swarm-it/runs/<id>/replay.html`: a top-down replay of the run with no network requests and no file names or paths. Each worker is a light trail into its sandbox and back, check lamps go green or red, and fix rounds loop back to the decide step.

[docs/demo/index.html](docs/demo/index.html) has three sample runs. Drag a `report.json` onto it to replay that run. With GitHub Pages on for `docs/`, it is served at `https://torinvdb.github.io/swarm-it/demo/`.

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
| 130 | Stopped at the confirmation |

## Limits

- The default sandbox image has Node.js only. Pass `--image` with your toolchain, for example `python:3.13-slim`.
- With network off, commands such as `npm install` fail unless dependencies are already in the copied folder. `node_modules` is not copied. Use `--network` or an image with dependencies baked in.
- Reviewers judge from the diff and check output. They cannot run code themselves.
- Token budgets are checked between model calls, so a run can go over by up to one call.
- `--attempts` multiplies the tokens of each write subtask by the number of attempts.

## Development

```
npm install
npm test          # builds, then runs node --test; Docker tests are skipped if Docker is not running
npm run media     # regenerates docs/media/*.svg and docs/demo/index.html
```

The diagrams are generated by [scripts/media.ts](scripts/media.ts), not drawn by hand. They animate with SVG and CSS only, so they play in a README. The replay page is plain canvas code in [assets/replay.html](assets/replay.html), with no libraries.

## License

MIT

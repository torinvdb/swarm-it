# swarm-it next to openai/swarm, swarms and agency-swarm

What each project is, what users run into, and what swarm-it took or left out. Read on 2026-12-19 from each repo's main branch and its issue tracker. Concepts only: no code was copied.

| | [openai/swarm](https://github.com/openai/swarm) | [kyegomez/swarms](https://github.com/kyegomez/swarms) | [VRSEN/agency-swarm](https://github.com/VRSEN/agency-swarm) | swarm-it |
|---|---|---|---|---|
| License | MIT | Apache-2.0 | MIT | MIT |
| Language | Python | Python | Python | TypeScript, Node 20+ |
| Status | Educational. Replaced by the OpenAI Agents SDK | Active, large | Active, on the OpenAI Agents SDK | Active |
| Runtime deps | openai and a few | Many (LiteLLM, pydantic, loguru, ...) | openai-agents, pydantic, ... | None |
| Unit of work | Agent loop with handoffs | Agent plus about 15 swarm patterns | Agency of agents with a message graph | Objective, subtasks, checks |
| Who picks the shape | You | You (SwarmRouter type) | You (communication flows) | Code, from the subtasks and past runs |
| Runs code | Your functions, on the host | Tools on the host | Tools on the host | Docker sandbox, no network |
| Verifies output | No | Optional judge agents | Guardrails you write | Command checks plus blind review |

## openai/swarm

Primitives: an `Agent` (instructions, functions), handoff by returning another agent from a function, `context_variables` shared across turns, `max_turns`, streaming. About 500 lines. Its README calls it experimental and educational; the OpenAI Agents SDK replaced it.

What users asked for: a typed handoff primitive ([#84](https://github.com/openai/swarm/issues/84)), local and non-OpenAI models, keeping context across handoffs.

Taken: nothing structural. Its lesson is that handoff is a control-flow choice, and swarm-it makes that choice in code (`decide()`), not in the model.

## kyegomez/swarms

Primitives: an `Agent` with about 90 options (tools, MCP, fallback models, autosave, YAML definitions) and a `SwarmRouter` over named patterns: Sequential, Concurrent, AgentRearrange (a flow string like `a -> b, c`), MixtureOfAgents, GroupChat, HierarchicalSwarm, MajorityVoting, CouncilAsAJudge, DebateWithJudge, RoundRobin, PlannerWorkerSwarm, HeavySwarm and others, plus a GraphWorkflow.

What users run into:

- Agents that loop and never finish ([#1261](https://github.com/kyegomez/swarms/issues/1261), open).
- A thread per agent instead of async fan-out ([#2959](https://github.com/kyegomez/swarms/issues/2959)).
- Requests for OpenTelemetry tracing.
- Trouble with local models (Ollama) and Azure, and heavy installs.

Taken:

| Their idea | swarm-it version |
|---|---|
| Many patterns behind one router | One adaptive pattern. The planner proposes subtasks, code picks one agent or a swarm, waves and width. The common patterns fall out: sequential (one agent with a checklist), concurrent (one wave), planner/worker, hierarchical (fix rounds) |
| Majority vote, council as judge | Blind review: 2 lenses and an adjudicator on a split |
| Agents as YAML or Markdown | Roles as Markdown files |
| Per-agent model | `model`/`provider` on a role, `--review-model` |
| Fallback models | Server-side refusal fallbacks on Anthropic |
| Death spirals | Loop guard: the same call 3 times gets a warning, a 4th stops the agent. Step and token budgets on top |
| OpenTelemetry request | `--otlp`, gen_ai span attributes, no SDK |

Left out: debate, group chat and round robin. Agents talking to each other costs tokens and has no check that it helped. If a project wants it, a reviewer role is the cheaper version.

## VRSEN/agency-swarm

Primitives: an `Agency` of agents with roles and a directional communication graph (`ceo > dev`), a `SendMessage` tool between agents, shared instructions for all agents, typed tools (pydantic) and tools generated from OpenAPI specs, MCP tools, input and output guardrails, lifecycle hooks, thread save and load callbacks, FastAPI serving, streaming.

What users run into:

- Local and third-party model support (many issues).
- Agents repeating messages ([#204](https://github.com/VRSEN/agency-swarm/issues/204)).
- No token usage statistics ([#158](https://github.com/VRSEN/agency-swarm/issues/158)).
- Its agent generator stuck in a tool-creation loop.

Taken:

| Their idea | swarm-it version |
|---|---|
| Roles with their own instructions and tools | Roles with an instructions body and a tool allowlist |
| Custom tools | Command tools from config, run in the sandbox; `AgentTool` objects from the library |
| MCP tools | MCP servers with a required tool allowlist, off until `--mcp` |
| Guardrails | Write scopes, read-only subtasks, sandbox, checks, blind review |
| Hooks | `onEvent()` and `--events` JSON lines |
| Save and load threads | Every run folder keeps objective, plan, transcripts, patches, report |
| Serving over HTTP | Local stdio MCP server, nothing hosted |
| Token stats | Measured tokens per call in events, report and ledger |

Left out: free agent-to-agent messaging. Workers never see each other's transcripts, which keeps scopes clean and review blind.

## What swarm-it does that none of them do

- Decides whether to swarm. Width is capped by the subtasks that can run at once, `--workers` and the token budget. Past runs are shown as advice, never as a rule.
- Runs agent commands in a sandbox: Docker, no network, read-only root, all capabilities dropped.
- Keeps parallel writers on disjoint files and merges with git.
- Checks the result with commands, then with reviewers who never see how it was made. A run is `met` only when every required check ran and passed; review alone gives `reviewed`.
- Lists everything a run may reach and asks before anything starts. A project's config cannot grant itself network, host tools or telemetry.
- Logs every MCP call that changes something before it is sent, and never sends one twice.
- Delivers only verified work, and checks the patch against a hashed manifest first.
- Resumes a stopped run from its last finished wave.
- Best of N picked by checks (`--attempts`).
- Never edits your folder until you run `apply`, which can put the result on a new branch.
- Hands work to and from any harness over MCP or the CLI.
- No runtime dependencies.

## Gaps that remain

| Gap | Why not yet |
|---|---|
| Streaming tokens to the caller | Events stream per step. Token streaming adds little for background runs |
| Tools generated from OpenAPI specs | Possible as an MCP server today. Native support only if asked for |
| Memory across runs beyond stats | Runs are meant to be independent and reproducible |
| A web UI | `swarm-it viz` writes a replay page per run. A live UI would need a server |
| Evidence that swarming beats one agent here | Pending. The paired evaluation in [evaluation.md](evaluation.md) is set up and has a 12-task pilot; the 60-task study has not been run. Until it has, the docs claim nothing either way |
| Per-host network allow lists | `--network` is all or nothing |

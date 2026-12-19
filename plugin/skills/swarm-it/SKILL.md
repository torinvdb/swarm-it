---
name: swarm-it
description: Hand a task to swarm-it when it splits into parts that do not depend on each other (several files, modules or research questions), or when the user asks for a swarm or for sandboxed parallel work. Not for step-by-step work.
---

# swarm-it

swarm-it runs a task with one agent or a sandboxed swarm and returns a patch with evidence. It never changes the repo until `swarm_apply`.

1. `swarm_preflight`. Show the user its `summary` (what the run may reach) and get a yes.
2. `swarm_plan` with the task and the `grant`. Check that each check is a real command for this repo.
3. `swarm_start` with the `grant` and `plan_id`. If you already know the split, pass the objective and your own `subtasks` with a `scope` per writer instead.
4. `swarm_status` with `wait_seconds: 50` until `state` is `done`. Tell the user the stage while you wait.
5. `swarm_result`. If `status` is `met`, call `swarm_apply` with the full run id and `branch: "swarm-it/<short-name>"`, and tell the user the branch and changed files.
6. `reviewed` means nothing was executed: say so, do not call it done. Otherwise read `openFaults` and `obligations`. Fix them yourself or start another run with them as subtasks.

swarm-it calls its own model. It needs `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, a running Ollama or LM Studio, or `SWARM_IT_PROVIDER=offline` to try it. If a tool returns an error, show the user its `fix` line.

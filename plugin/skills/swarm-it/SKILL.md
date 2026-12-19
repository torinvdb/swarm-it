---
name: swarm-it
description: Hand a task to swarm-it when it splits into parts that do not depend on each other (several files, modules or research questions), or when the user asks for a swarm or for sandboxed parallel work. Not for step-by-step work.
---

# swarm-it

swarm-it runs a task with one agent or a sandboxed swarm and returns a patch with evidence. It never changes the repo until `swarm_apply`.

1. `swarm_plan` with the task. Check that each check is a real command for this repo. Edit the objective or subtasks if needed.
2. `swarm_start` with the objective. If you already know the split, pass your own `subtasks` with a `scope` per writer.
3. `swarm_status` with `wait_seconds: 50` until `state` is `done`. Tell the user the stage while you wait.
4. `swarm_result`. If `status` is `met`, call `swarm_apply` with `branch: "swarm-it/<short-name>"` and tell the user the branch and changed files.
5. If not met, read `openFaults`. Fix them yourself or start another run with them as subtasks.

swarm-it calls its own model. It needs `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, a running Ollama or LM Studio, or `SWARM_IT_PROVIDER=offline` to try it. If a tool returns an error, show the user its `fix` line.

# Evaluation

swarm-it makes no claim that a swarm finishes more tasks, or finishes them cheaper or faster, than one agent. This page says how such a claim would be earned, and the rule for acting on the result. It was written before any result exists.

## Question

On the same tasks, with the same model, budget, objective and checks, does `--mode auto` (code picks one agent or a swarm, with blind review) complete more tasks than `--mode single` (one agent, no review), and at what token cost?

## Design

| Part | Choice |
| --- | --- |
| Arms | `--mode single` and `--mode auto`. Same model, `--tokens 300000`, default `--workers`, the Docker sandbox. |
| Pairing | Every task runs once per arm on a fresh copy of its fixture. The objective and checks are fixed per task (passed with `--objective`), so both arms are judged by the same commands. |
| Tasks | 60, frozen in `bench/tasks.json` before the first study run: single-file bugs, single-file features, independent multi-file changes, cross-file refactors, dependent multi-file changes, and read-and-write-up tasks, about 10 of each. |
| Primary outcome | Status `met`: every required check ran in the sandbox and passed. |
| Secondary outcomes | Total tokens and wall time per task. |
| Analysis | Paired difference in met rate, auto minus single, with a 95% bootstrap interval (10,000 resamples, fixed seed). Token and time ratios as geometric means of per-task ratios, with the same kind of interval. Code: [src/bench.ts](../src/bench.ts). |
| Exclusions | None. A crash counts as not met. |

## Decision rule

| Result | Action |
| --- | --- |
| Fewer than 60 paired tasks | Pilot only. No claim in any doc or video. |
| The interval for met difference is above 0 | auto completes more tasks. Report the token ratio next to it; change no default without both. |
| The interval is below 0 | single completes more tasks. Make `single` the default. |
| The interval includes 0 | No difference shown. Keep the simpler arm: recommend `--mode single` for cost, and say the result was inconclusive. |

Any claim in the README, the docs or the videos must give the cohort, the comparator, the estimate with its interval, the number of tasks and the results file, in the words `claimFrom()` produces. The tests check that it refuses to word a claim with any of those missing.

## Run it

The pilot set in [bench/tasks.json](../bench/tasks.json) has 12 tasks. It checks the runner and the scoring; it supports no claim.

```sh
npm run bench -- --provider anthropic --yes
node bench/score.mjs bench/results/<file>.jsonl
```

Every task runs once per arm and calls the model each time, so the runner does nothing without `--provider` and `--yes`. `--provider offline` runs the plumbing with no model (every task ends not met, because placeholder work fixes nothing). Results files are JSON lines, one per task and arm, and are not committed (`bench/results/` is ignored).

## Status

| Set | Tasks | Run | Result |
| --- | --- | --- | --- |
| Pilot | 12 | Plumbing only, offline | No claim |
| Study | 60 | Not run | None |

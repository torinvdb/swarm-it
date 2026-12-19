# Research behind the design

Sources read in December 2026. Numbers are quoted from each source. Where a source gives no number, none is given here.

## Sources

| Source | Finding |
| --- | --- |
| Anthropic, [How we built our multi-agent research system](https://www.anthropic.com/engineering/multi-agent-research-system), June 2025 | A lead agent with parallel subagents beat a single agent by 90.2% on Anthropic's internal research eval. Multi-agent runs used about 15 times the tokens of a chat; single agents about 4 times. On BrowseComp, token usage alone explained 80% of performance variance. The post says most coding tasks and tasks where agents must share context are a poor fit. Early versions spawned 50 subagents for simple queries. |
| Cemri et al., [Why Do Multi-Agent LLM Systems Fail?](https://arxiv.org/abs/2503.13657), arXiv 2503.13657, March 2025 (v3 October 2025) | 1,600+ annotated traces across 7 frameworks. 14 failure modes in 3 groups: system design, inter-agent misalignment, task verification. Annotator agreement kappa 0.88. Among the most common: disobeying the task specification (11.8% of traces), being unaware of termination conditions (12.4%), incomplete verification (8.2%) and incorrect verification (9.1%). In a ChatDev case study, adding a check of the high-level objective raised task success by 15.6%. |
| Kim and Liu, Google Research, [Towards a science of scaling agent systems](https://research.google/blog/towards-a-science-of-scaling-agent-systems-when-and-why-agent-systems-work/), January 2026 ([arXiv 2512.08296](https://arxiv.org/abs/2512.08296)) | 180 configurations. Centralized multi-agent coordination gained 80.9% on a parallelizable finance task. Every multi-agent variant lost 39% to 70% on a sequential planning task. Independent agents amplified errors up to 17.2 times; a central coordinator held it to 4.4 times. |
| Tran and Kiela, [Single-Agent LLMs Outperform Multi-Agent Systems on Multi-Hop Reasoning Under Equal Thinking Token Budgets](https://arxiv.org/abs/2604.02460), arXiv 2604.02460, April 2026 | With reasoning tokens held equal, single agents match or beat multi-agent systems on multi-hop reasoning. Some reported multi-agent gains come from unequal budgets. |
| Fu et al., [Do More Agents Help? Evaluating Accuracy and Cost in LLM Multi-Agent Workflows](https://arxiv.org/abs/2606.05670), arXiv 2606.05670 | GPT-4.1 on ten benchmarks. A single-agent baseline scored 76.65%. One of six multi-agent systems beat it (79.70% at 1.27 times the tokens). The other five scored 67.89% to 74.94%, one of them at 4.34 times the tokens. |
| Walden Yan, Cognition, [Multi-agents: what's actually working](https://cognition.com/blog/multi-agents-working), April 2026 | Parallel writers make conflicting implicit choices. What works: read-only subagents, and a review agent that starts with no shared context from the coding agent. Figures are self-reported. |
| Chen et al., [Do LLM Evaluators Prefer Themselves for a Reason?](https://arxiv.org/abs/2504.03846), arXiv 2504.03846 | Much self-preference in strong models is legitimate, but harmful self-preference (preferring their own wrong answers) also rises with capability. |

## Design decisions

| Decision | Based on |
| --- | --- |
| Default to one agent. Fan out only on independent subtasks. | Google (sequential tasks lose 39 to 70%), Tran and Kiela, Fu et al. |
| Code decides swarm or not, not the model. | Anthropic (agents spawned 50 subagents for simple queries) |
| Width capped by budget (tokens / 60,000) and by `--workers`. | Anthropic (about 15 times the tokens; tokens explain most variance) |
| Past runs in this project are shown as advice and never change the route. | A few runs on different tasks measure nothing. Claims come only from the paired evaluation ([evaluation.md](evaluation.md)). |
| Writers with overlapping scopes never run in parallel. | Cognition (parallel writers conflict) |
| One coordinator merges, checks and reviews; workers never talk to each other. | Google (centralized coordination limits error amplification) |
| Objective with explicit end state and checks before work starts; checks rerun every round. | Cemri et al. (task specification and verification failures; objective check +15.6%) |
| Blind review with no worker reasoning; optional different review model. | Cognition (review works best without shared context), Chen et al. |
| Stop rule: end state met, or budget gone. | Cemri et al. (agents unaware of termination conditions) |
| "Met" needs every required check executed and passed; review alone is "reviewed". Failed workers' changes are set aside until a fix subtask replaces them. | Cemri et al. (incomplete and incorrect verification are among the most common failures) |
| Budget is reserved per call and shared, with a reserve for review. | Anthropic (token use dominates cost); Fu et al. (gains often come with several times the tokens) |
| Evidence ledger tags every claim as measured, estimated or guessed. | Shared contract across these tools. |

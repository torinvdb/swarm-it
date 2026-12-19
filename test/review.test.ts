import assert from "node:assert/strict";
import { test } from "node:test";
import { Meter } from "../src/meter.js";
import { ScriptedProvider } from "../src/providers/offline.js";
import { blindReview, parseReview } from "../src/review.js";
import { RunLog } from "../src/runlog.js";
import type { Objective } from "../src/types.js";
import { tempDir } from "./helpers.js";

const objective: Objective = {
  goal: "g",
  endState: "e",
  checks: [{ id: "c1", description: "d" }],
  assumptions: [],
  outOfScope: [],
  budget: { tokens: 100_000, minutes: 5, maxWorkers: 2, maxRounds: 1 },
};

test("a pass that lists a blocker counts as a fail", () => {
  const r = parseReview({ verdict: "pass", faults: [{ severity: "blocker", claim: "broken", evidence: "x", fix: "y" }] });
  assert.equal(r.verdict, "fail");
});

test("unknown severities default to major", () => {
  const r = parseReview({ verdict: "fail", faults: [{ severity: "huge", claim: "c" }] });
  assert.equal(r.faults[0].severity, "major");
});

test("split reviews go to the adjudicator, and reviewers never see worker transcripts", async () => {
  let n = 0;
  const provider = new ScriptedProvider((req) => {
    if (req.role === "adjudicator") return JSON.stringify({ verdict: "fail", faults: [{ severity: "major", claim: "missing case", evidence: "diff", fix: "add it" }] });
    n++;
    return JSON.stringify(n === 1 ? { verdict: "pass", faults: [] } : { verdict: "fail", faults: [{ severity: "major", claim: "missing case", evidence: "diff", fix: "add it" }] });
  });
  const log = new RunLog(tempDir());
  const out = await blindReview({ objective, patch: "diff --git a/x b/x", claims: [], checks: [] }, 2, provider, new Meter(100_000, 5), log, 1);
  assert.equal(out.adjudicated, true);
  assert.equal(out.verdict, "fail");
  assert.equal(out.faults.length, 1);
  for (const call of provider.calls) {
    assert.doesNotMatch(call.messages[0].content, /RESULT:|transcript/);
  }
});

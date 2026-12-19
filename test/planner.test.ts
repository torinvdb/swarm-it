import assert from "node:assert/strict";
import { test } from "node:test";
import { decide, layer, parseSubtasks, writeConflict } from "../src/planner.js";
import type { Budget, Subtask } from "../src/types.js";

const budget: Budget = { tokens: 1_000_000, minutes: 30, maxWorkers: 4, maxRounds: 3 };

function sub(id: string, mode: "read" | "write" = "read", scope: string[] = [], dependsOn: string[] = []): Subtask {
  return { id, title: id, instructions: id, mode, scope, dependsOn };
}

test("one subtask runs as one agent", () => {
  const plan = decide([sub("a")], budget);
  assert.equal(plan.mode, "single");
  assert.equal(plan.width, 1);
});

test("a dependency chain runs as one agent with a checklist", () => {
  const plan = decide([sub("a"), sub("b", "read", [], ["a"]), sub("c", "read", [], ["b"])], budget);
  assert.equal(plan.mode, "single");
  assert.equal(plan.checklist.length, 3);
  assert.match(plan.reason, /Sequential/);
});

test("independent reads fan out, capped by --workers", () => {
  const plan = decide(["a", "b", "c", "d", "e", "f"].map((id) => sub(id)), budget);
  assert.equal(plan.mode, "swarm");
  assert.equal(plan.width, 4);
  assert.equal(plan.waves.length, 1);
});

test("a small token budget caps width", () => {
  const plan = decide(["a", "b", "c"].map((id) => sub(id)), { ...budget, tokens: 130_000 });
  assert.equal(plan.width, 2);
  const tiny = decide(["a", "b", "c"].map((id) => sub(id)), { ...budget, tokens: 50_000 });
  assert.equal(tiny.mode, "single");
});

test("measured history overrides the rule", () => {
  const plan = decide(["a", "b", "c"].map((id) => sub(id)), budget, { width: 2, detail: "past runs" });
  assert.equal(plan.width, 2);
  assert.equal(plan.widthBasis, "measured");
  assert.equal(decide(["a", "b"].map((id) => sub(id)), budget, { width: 1, detail: "x" }).mode, "single");
});

test("writers with overlapping scopes go to separate waves", () => {
  const waves = layer([sub("a", "write", ["src"]), sub("b", "write", ["src/api"]), sub("c", "write", ["docs"])]);
  assert.ok(waves);
  assert.deepEqual(waves.map((w) => w.map((s) => s.id)), [["a", "c"], ["b"]]);
});

test("a writer with no scope conflicts with every writer", () => {
  assert.equal(writeConflict(sub("a", "write"), sub("b", "write", ["x"])), true);
  assert.equal(writeConflict(sub("a", "write", ["x"]), sub("b", "read")), false);
  assert.equal(writeConflict(sub("a", "write", ["src/a"]), sub("b", "write", ["src/ab"])), false);
});

test("dependencies are respected across waves", () => {
  const waves = layer([sub("a"), sub("b", "read", [], ["a"]), sub("c")]);
  assert.ok(waves);
  assert.deepEqual(waves.map((w) => w.map((s) => s.id)), [["a", "c"], ["b"]]);
});

test("cycles fall back to one agent", () => {
  const plan = decide([sub("a", "read", [], ["b"]), sub("b", "read", [], ["a"])], budget);
  assert.equal(plan.mode, "single");
  assert.match(plan.reason, /cycle/);
});

test("parseSubtasks cleans model output", () => {
  const subs = parseSubtasks({
    subtasks: [
      { id: "s1", title: "A", instructions: "do a", mode: "write", scope: ["src", 3], depends_on: ["nope", "s1"] },
      { id: "s1", title: "B", instructions: "do b", mode: "other" },
    ],
  });
  assert.deepEqual(subs[0].scope, ["src"]);
  assert.deepEqual(subs[0].dependsOn, []);
  assert.equal(subs[1].id, "s1x");
  assert.equal(subs[1].mode, "read");
});

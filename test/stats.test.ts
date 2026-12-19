import assert from "node:assert/strict";
import { test } from "node:test";
import { measuredWidth, recordStat, readStats, type RunStat } from "../src/stats.js";
import { tempDir } from "./helpers.js";

function stat(width: number, met: boolean, tokens = 100): RunStat {
  return { at: "", run: "r", mode: width > 1 ? "swarm" : "single", width, met, tokens, seconds: 1 };
}

test("no advice until a width has enough samples", () => {
  assert.equal(measuredWidth([stat(2, true), stat(2, true)]), undefined);
});

test("picks the width with the best success rate, ties to fewer tokens", () => {
  const stats = [stat(1, true, 50), stat(1, true, 50), stat(1, false, 50), stat(3, true, 300), stat(3, true, 300), stat(3, true, 300)];
  assert.equal(measuredWidth(stats)?.width, 3);
  const tie = [stat(1, true, 50), stat(1, true, 50), stat(1, true, 50), stat(3, true, 300), stat(3, true, 300), stat(3, true, 300)];
  assert.equal(measuredWidth(tie)?.width, 1);
});

test("stats round-trip through the runs folder", () => {
  const dir = tempDir();
  recordStat(dir, stat(2, true));
  recordStat(dir, stat(2, false));
  assert.equal(readStats(dir).length, 2);
});

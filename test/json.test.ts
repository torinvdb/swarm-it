import assert from "node:assert/strict";
import { test } from "node:test";
import { extractJson } from "../src/json.js";

test("extracts a bare object", () => {
  assert.deepEqual(extractJson('{"tool":"list","path":"."}'), { tool: "list", path: "." });
});

test("extracts from prose and code fences", () => {
  assert.deepEqual(extractJson('Sure.\n```json\n{"a": 1}\n```\nDone.'), { a: 1 });
  assert.deepEqual(extractJson('Here: {"a": {"b": "}"}} trailing'), { a: { b: "}" } });
});

test("handles escaped quotes inside strings", () => {
  assert.deepEqual(extractJson('{"content": "say \\"hi\\" {"}'), { content: 'say "hi" {' });
});

test("throws a SwarmError with a fix when there is no JSON", () => {
  assert.throws(() => extractJson("no json here"), (err: Error & { fix?: string }) => typeof err.fix === "string" && err.fix.length > 0);
});

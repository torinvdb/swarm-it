import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { loadSettings, resolveProvider } from "../src/config.js";
import { hostPath } from "../src/sandbox.js";
import { tempDir } from "./helpers.js";

test("flags beat environment beat config file", () => {
  const dir = tempDir();
  writeFileSync(join(dir, ".swarm-it.json"), JSON.stringify({ workers: 2, model: "from-file", image: "file-image" }));
  const s = loadSettings({ workers: 6 }, dir, { SWARM_IT_MODEL: "from-env" });
  assert.equal(s.workers, 6);
  assert.equal(s.model, "from-env");
  assert.equal(s.image, "file-image");
  assert.equal(s.tokens, 1_000_000);
});

test("bad values fail with a fix", () => {
  assert.throws(() => loadSettings({ workers: 0 }, tempDir(), {}), /--workers/);
  assert.throws(() => loadSettings({ provider: "nope" as never }, tempDir(), {}), /Unknown provider/);
  const dir = tempDir();
  writeFileSync(join(dir, ".swarm-it.json"), "{bad");
  assert.throws(() => loadSettings({}, dir, {}), /not valid JSON/);
});

test("openai provider needs a model", async () => {
  await assert.rejects(resolveProvider({ provider: "openai" }, { OPENAI_API_KEY: "x" }), /needs a model/);
});

test("detects Anthropic from the environment", async () => {
  const choice = await resolveProvider({}, { ANTHROPIC_API_KEY: "test-key" });
  assert.equal(choice.provider.name, "anthropic");
  assert.equal(choice.provider.model, "claude-opus-5-5");
});

test("host path mapping for running inside a container", () => {
  assert.equal(hostPath("/work/.swarm-it/runs/x", { SWARM_IT_HOST_ROOT: "/Users/me/proj" }), "/Users/me/proj/.swarm-it/runs/x");
  assert.equal(hostPath("/other/x", { SWARM_IT_HOST_ROOT: "/h" }), "/other/x");
  assert.equal(hostPath("/work/x", {}), "/work/x");
});

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { DEFAULTS } from "../src/config.js";
import { DockerSandbox, dockerAvailable } from "../src/sandbox.js";
import { tempDir } from "./helpers.js";

const docker = await dockerAvailable();
// The Docker CI lane sets SWARM_IT_REQUIRE_DOCKER=1, so a missing daemon fails there instead of skipping.
if (!docker.ok && process.env.SWARM_IT_REQUIRE_DOCKER === "1") throw new Error(`SWARM_IT_REQUIRE_DOCKER=1 but Docker is not available: ${docker.detail}`);
const skip = docker.ok ? false : `docker not available: ${docker.detail}`;

test("docker run arguments isolate the worker", () => {
  const sb = new DockerSandbox({ image: "img", network: false, cpus: "1", memory: "1g" });
  const args = sb.runArgs("/w", "echo hi", "n");
  for (const flag of ["--read-only", "--cap-drop", "no-new-privileges", "--pids-limit"]) assert.ok(args.includes(flag), flag);
  assert.equal(args[args.indexOf("--network") + 1], "none");
  assert.ok(!args.some((a) => /KEY|TOKEN/.test(a)), "no secrets in the environment");
});

test("commands run in the container, with no network and a read-only root", { skip }, async () => {
  const sb = new DockerSandbox({ image: DEFAULTS.image, network: false, cpus: "1", memory: "512m" });
  await sb.ensureImage();
  const dir = tempDir();
  const res = await sb.exec(dir, "touch /work/made && (touch /etc/x 2>/dev/null && echo rw || echo ro) && (getent hosts example.com >/dev/null && echo net || echo nonet)", 60);
  assert.equal(res.exitCode, 0, res.output);
  assert.match(res.output, /ro/);
  assert.match(res.output, /nonet/);
  assert.ok(existsSync(join(dir, "made")));
});

test("timeouts kill the container", { skip }, async () => {
  const sb = new DockerSandbox({ image: DEFAULTS.image, network: false, cpus: "1", memory: "512m" });
  const res = await sb.exec(tempDir(), "sleep 30", 2);
  assert.equal(res.timedOut, true);
  assert.equal(res.exitCode, 124);
});

test("full run with real sandboxed commands and checks", { skip }, async () => {
  const { runSwarm } = await import("../src/run.js");
  const { ScriptedProvider } = await import("../src/providers/offline.js");
  const { settings, writeTree } = await import("./helpers.js");
  const project = tempDir();
  writeTree(project, { "package.json": '{"name":"t","type":"module"}\n' });
  const provider = new ScriptedProvider((req) => {
    if (req.role === "objective") {
      return JSON.stringify({ goal: "add()", end_state: "node test.js exits 0", checks: [{ id: "c1", description: "test passes", command: "node test.js" }], assumptions: [], out_of_scope: [] });
    }
    if (req.role === "planner") {
      return JSON.stringify({
        subtasks: [
          { id: "lib", title: "lib", instructions: "write lib/add.js", mode: "write", scope: ["lib"], depends_on: [] },
          { id: "tst", title: "test", instructions: "write test.js", mode: "write", scope: ["test.js"], depends_on: [] },
        ],
      });
    }
    if (req.role === "worker") {
      const id = /YOUR SUBTASK \((\w+),/.exec(req.messages[0].content)?.[1];
      const n = req.messages.length;
      if (id === "lib") {
        if (n === 1) return JSON.stringify({ tool: "write", path: "lib/add.js", content: "export const add = (a, b) => a + b;\n" });
        if (n === 3) return JSON.stringify({ tool: "run", command: "node -e \"import('./lib/add.js').then(m => console.log(m.add(2, 3)))\"" });
        assert.match(req.messages[n - 1].content, /exit 0\n5/);
        return JSON.stringify({ tool: "done", summary: "add written", claims: ["add(2,3) prints 5"] });
      }
      if (n === 1) return JSON.stringify({ tool: "write", path: "test.js", content: "import { add } from './lib/add.js';\nif (add(2, 3) !== 5) process.exit(1);\nconsole.log('ok');\n" });
      return JSON.stringify({ tool: "done", summary: "test written", claims: [] });
    }
    return JSON.stringify({ verdict: "pass", faults: [] });
  });
  const report = await runSwarm({
    ask: "add an add() function with a test",
    target: project,
    settings: settings(join(project, ".swarm-it"), { sandbox: "docker" }),
    confirm: async () => true,
    provider,
    reviewProvider: provider,
  });
  assert.equal(report.rounds[0].plan.mode, "swarm");
  assert.equal(report.rounds[0].checks[0].status, "pass", report.rounds[0].checks[0].output);
  assert.equal(report.status, "met");
});

import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DEFAULTS, type Settings } from "./config.js";
import { ScriptedProvider } from "./providers/offline.js";
import type { CompletionRequest } from "./providers/types.js";
import { runSwarm, type RunReport } from "./run.js";
import type { ExecResult, Sandbox } from "./sandbox.js";

/**
 * `swarm-it demo`: the whole pipeline on a small bundled project, with a scripted model and simulated
 * checks. No account, no Docker, no network, and none of your files are read. The result is labelled a
 * simulation everywhere, never counted in stats and never deliverable.
 */
export const DEMO_FILES: Record<string, string> = {
  "package.json": '{ "name": "demo", "type": "module", "private": true }\n',
  "src/slug.js": "export function slug(s) {\n  return s.toLowerCase().replace(/ /g, \"-\");\n}\n",
  "src/math.js": "export const add = (a, b) => a - b;\n",
  "test/slug.test.js": 'import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport { slug } from "../src/slug.js";\ntest("slug drops punctuation", () => assert.equal(slug("Hello, World!"), "hello-world"));\n',
  "test/math.test.js": 'import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport { add } from "../src/math.js";\ntest("add adds", () => assert.equal(add(2, 3), 5));\n',
};

const FIXED: Record<string, string> = {
  s1: "export function slug(s) {\n  return s.toLowerCase().replace(/[^a-z0-9]+/g, \"-\").replace(/^-|-$/g, \"\");\n}\n",
  s2: "export const add = (a, b) => a + b;\n",
};

export class SimulatedSandbox implements Sandbox {
  readonly kind = "simulated";
  readonly canExec = true;
  describe(): string {
    return "simulated (nothing is executed)";
  }
  async exec(_dir: string, command: string): Promise<ExecResult> {
    return { exitCode: 0, output: `[simulated, not executed] $ ${command}`, timedOut: false };
  }
}

function demoResponder(req: CompletionRequest): string {
  const first = req.messages[0]?.content ?? "";
  switch (req.role) {
    case "objective":
      return JSON.stringify({
        goal: "Fix slug() and add() so their tests pass",
        end_state: "slug drops punctuation and add adds; both test files pass",
        checks: [
          { id: "slug", description: "slug tests pass", command: "node --test test/slug.test.js" },
          { id: "math", description: "math tests pass", command: "node --test test/math.test.js" },
        ],
        assumptions: ["Demo: scripted model output."],
        out_of_scope: ["Changing the tests"],
      });
    case "planner":
      return JSON.stringify({
        subtasks: [
          { id: "s1", title: "Fix slug", instructions: "Make slug drop punctuation.", mode: "write", scope: ["src/slug.js"], depends_on: [] },
          { id: "s2", title: "Fix add", instructions: "Make add add.", mode: "write", scope: ["src/math.js"], depends_on: [] },
        ],
      });
    case "worker": {
      const id = /YOUR SUBTASK \((\w+),/.exec(first)?.[1] ?? "s1";
      if (req.messages.length === 1) return JSON.stringify({ tool: "write", path: id === "s1" ? "src/slug.js" : "src/math.js", content: FIXED[id] ?? FIXED.s1 });
      return JSON.stringify({ tool: "done", summary: `${id}: rewrote the function.`, claims: [`${id} fixed its function`] });
    }
    default:
      return JSON.stringify({ verdict: "pass", faults: [] });
  }
}

export async function runDemo(opts: { keep?: string } = {}): Promise<RunReport> {
  const root = opts.keep ?? mkdtempSync(join(tmpdir(), "swarm-it-demo-"));
  const project = join(root, "project");
  for (const [path, text] of Object.entries(DEMO_FILES)) {
    mkdirSync(dirname(join(project, path)), { recursive: true });
    writeFileSync(join(project, path), text);
  }
  const settings: Settings = { ...DEFAULTS, provider: "offline", sandbox: "none", runsDir: join(root, ".swarm-it"), workers: 2, reviewers: 1 };
  const provider = new ScriptedProvider(demoResponder, "demo", "scripted");
  return runSwarm({
    ask: "Fix slug() and add() so their tests pass",
    target: project,
    settings,
    confirm: async () => true,
    provider,
    reviewProvider: provider,
    sandbox: new SimulatedSandbox(),
    extensions: { roles: [], reviewers: [], tools: {}, mcpServers: {} },
    simulated: true,
  });
}

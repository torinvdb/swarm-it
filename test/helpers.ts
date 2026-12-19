import { existsSync, mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DEFAULTS, type Settings } from "../src/config.js";
import * as log from "../src/log.js";
import type { CompletionRequest } from "../src/providers/types.js";
import type { ExecResult, Sandbox } from "../src/sandbox.js";

log.setQuiet(true);

export function tempDir(prefix = "swarm-it-test-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

export function writeTree(root: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

export function settings(runsDir: string, overrides: Partial<Settings> = {}): Settings {
  return { ...DEFAULTS, runsDir, sandbox: "none", ...overrides };
}

/** Understands only `test -f <path>`, evaluated against the workspace. Nothing runs on the host. */
export class FakeSandbox implements Sandbox {
  readonly kind = "docker";
  readonly canExec = true;
  readonly commands: string[] = [];
  describe(): string {
    return "fake";
  }
  async exec(dir: string, command: string): Promise<ExecResult> {
    this.commands.push(command);
    const m = /^test -f (\S+)$/.exec(command);
    const ok = m ? existsSync(join(dir, m[1])) : false;
    return { exitCode: ok ? 0 : 1, output: ok ? "" : `fail: ${command}`, timedOut: false };
  }
}

export function subtaskOf(req: CompletionRequest): string {
  return /YOUR SUBTASK \((\w+),/.exec(req.messages[0].content)?.[1] ?? "?";
}

export function swarmResponder() {
  return (req: CompletionRequest): string => {
    switch (req.role) {
      case "objective":
        return JSON.stringify({
          goal: "Add docs and code",
          end_state: "docs/a.md and src/b.ts exist",
          checks: [
            { id: "c1", description: "docs exist", command: "test -f docs/a.md" },
            { id: "c2", description: "code exists", command: "test -f src/b.ts" },
          ],
          assumptions: [],
          out_of_scope: [],
        });
      case "planner":
        if (req.messages[0].content.includes("FAILED CHECKS")) {
          return JSON.stringify({ subtasks: [{ id: "f1", title: "add code", instructions: "write src/b.ts", mode: "write", scope: ["src"], depends_on: [] }] });
        }
        return JSON.stringify({
          subtasks: [
            { id: "s1", title: "docs", instructions: "write docs/a.md", mode: "write", scope: ["docs"], depends_on: [] },
            { id: "s2", title: "code", instructions: "write src/b.ts", mode: "write", scope: ["src"], depends_on: [] },
          ],
        });
      case "worker": {
        const id = subtaskOf(req);
        if (req.messages.length > 1) return JSON.stringify({ tool: "done", summary: `${id} finished`, claims: [`${id} wrote its file`] });
        if (id === "s1") return JSON.stringify({ tool: "write", path: "docs/a.md", content: "# A\n" });
        return JSON.stringify({ tool: "write", path: "src/b.ts", content: "export const b = 2;\n" });
      }
      default:
        return JSON.stringify({ verdict: "pass", faults: [] });
    }
  };
}


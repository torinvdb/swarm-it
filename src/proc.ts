import { spawn } from "node:child_process";

export interface ProcResult {
  code: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

const MAX_CAPTURE = 256 * 1024;

/** Run a trusted host program (git, docker) with arguments, never through a shell. */
export function runProcess(
  cmd: string,
  args: string[],
  opts: { cwd?: string; timeoutMs?: number; input?: string; onTimeout?: () => void; signal?: AbortSignal; env?: NodeJS.ProcessEnv } = {},
): Promise<ProcResult> {
  return new Promise((resolvePromise) => {
    if (opts.signal?.aborted) return resolvePromise({ code: 130, stdout: "", stderr: "aborted before start", timedOut: false });
    const child = spawn(cmd, args, { cwd: opts.cwd, stdio: ["pipe", "pipe", "pipe"], ...(opts.env ? { env: opts.env } : {}) });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    const onAbort = () => {
      opts.onTimeout?.();
      child.kill("SIGKILL");
    };
    const finish = (result: ProcResult) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      resolvePromise(result);
    };
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    const timer = opts.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          opts.onTimeout?.();
          child.kill("SIGKILL");
        }, opts.timeoutMs)
      : undefined;
    child.stdout.on("data", (d: Buffer) => {
      if (stdout.length < MAX_CAPTURE) stdout += d.toString();
    });
    child.stderr.on("data", (d: Buffer) => {
      if (stderr.length < MAX_CAPTURE) stderr += d.toString();
    });
    child.on("error", (err) => finish({ code: 127, stdout, stderr: stderr + err.message, timedOut }));
    child.on("close", (code) => finish({ code: code ?? 1, stdout, stderr, timedOut }));
    if (opts.input !== undefined) child.stdin.end(opts.input);
    else child.stdin.end();
  });
}

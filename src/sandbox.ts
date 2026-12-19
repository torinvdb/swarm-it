import { randomBytes } from "node:crypto";
import { SwarmError } from "./errors.js";
import { runProcess } from "./proc.js";
import * as log from "./log.js";

export interface ExecResult {
  exitCode: number;
  output: string;
  timedOut: boolean;
}

export interface ExecOptions {
  /** Mount /work read-only and give the command a writable /scratch instead. For read subtasks. */
  readOnly?: boolean;
  /** Kills the container when the run's deadline passes or it is cancelled. */
  signal?: AbortSignal;
}

export interface Sandbox {
  readonly kind: "docker" | "none" | "simulated";
  readonly canExec: boolean;
  describe(): string;
  /** Run a shell command with `dir` mounted at /work. Never runs on the host. */
  exec(dir: string, command: string, timeoutSec: number, opts?: ExecOptions): Promise<ExecResult>;
}

export interface DockerOptions {
  image: string;
  network: boolean;
  cpus: string;
  memory: string;
  /** Pull the image when it is missing. Off for local-only runs: the image must already be there. */
  pull?: boolean;
}

export class DockerSandbox implements Sandbox {
  readonly kind = "docker";
  readonly canExec = true;
  readonly opts: DockerOptions;
  /** Run id put on every container as a label, so `cancel` can remove them. */
  runLabel?: string;

  constructor(opts: DockerOptions) {
    this.opts = opts;
  }

  describe(): string {
    return `docker image ${this.opts.image}, network ${this.opts.network ? "on" : "off"}, ${this.opts.cpus} cpu, ${this.opts.memory} memory`;
  }

  /** Arguments for `docker run`. Exported for tests and for `inspect`. */
  runArgs(dir: string, command: string, name: string, opts: ExecOptions = {}): string[] {
    const args = [
      "run",
      "--rm",
      "--name",
      name,
      ...(this.runLabel ? ["--label", `swarm-it.run=${this.runLabel}`] : []),
      "--network",
      this.opts.network ? "bridge" : "none",
      "--cpus",
      this.opts.cpus,
      "--memory",
      this.opts.memory,
      "--pids-limit",
      "512",
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges",
      "--read-only",
      "--tmpfs",
      "/tmp:rw,exec,size=512m",
      "--env",
      "HOME=/tmp",
      "--env",
      "CI=1",
      "-v",
      `${hostPath(dir)}:/work${opts.readOnly ? ":ro" : ""}`,
      ...(opts.readOnly ? ["--tmpfs", "/scratch:rw,exec,size=512m", "--env", "SCRATCH=/scratch"] : []),
      "-w",
      "/work",
    ];
    const uid = process.getuid?.();
    const gid = process.getgid?.();
    if (uid !== undefined && gid !== undefined) args.push("--user", `${uid}:${gid}`);
    args.push(this.opts.image, "sh", "-c", command);
    return args;
  }

  async exec(dir: string, command: string, timeoutSec: number, opts: ExecOptions = {}): Promise<ExecResult> {
    const name = `swarm-it-${randomBytes(4).toString("hex")}`;
    const res = await runProcess("docker", this.runArgs(dir, command, name, opts), {
      timeoutMs: timeoutSec * 1000,
      signal: opts.signal,
      onTimeout: () => void runProcess("docker", ["kill", name]),
    });
    const output = (res.stdout + (res.stderr ? `\n${res.stderr}` : "")).trim();
    return { exitCode: res.timedOut ? 124 : res.code, output, timedOut: res.timedOut };
  }

  async ensureImage(): Promise<void> {
    const found = await runProcess("docker", ["image", "inspect", this.opts.image], { timeoutMs: 15_000 });
    if (found.code === 0) return;
    if (this.opts.pull === false) {
      throw new SwarmError("sandbox", `Sandbox image ${this.opts.image} is not on this machine and pulls are off.`, `Pull it first with \`docker pull ${this.opts.image}\`, or pass --image with one you have.`);
    }
    log.step("sandbox", `pulling ${this.opts.image}`);
    const pulled = await runProcess("docker", ["pull", this.opts.image], { timeoutMs: 600_000 });
    if (pulled.code !== 0) {
      throw new SwarmError(
        "sandbox",
        `Could not pull sandbox image ${this.opts.image}: ${pulled.stderr.trim().slice(0, 300)}`,
        "Check your network, or pass --image with an image you already have.",
      );
    }
  }
}

/** No sandbox: agents can read and write files in their copy, but nothing is executed. */
export class NoSandbox implements Sandbox {
  readonly kind = "none";
  readonly canExec = false;

  describe(): string {
    return "none (file edits only, no commands run)";
  }

  async exec(): Promise<ExecResult> {
    throw new SwarmError(
      "sandbox",
      "Commands are disabled because no sandbox is available.",
      "Install Docker and start it, then run `swarm-it doctor`.",
    );
  }
}

export async function dockerAvailable(): Promise<{ ok: boolean; detail: string }> {
  const res = await runProcess("docker", ["info", "--format", "{{.ServerVersion}}"], { timeoutMs: 8000 });
  if (res.code === 0) return { ok: true, detail: `server ${res.stdout.trim()}` };
  if (res.code === 127) return { ok: false, detail: "docker not installed" };
  return { ok: false, detail: res.stderr.trim().split("\n")[0] || "daemon not reachable" };
}

export async function resolveSandbox(opts: DockerOptions & { mode: "auto" | "docker" | "none" }): Promise<Sandbox> {
  if (opts.mode === "none") return new NoSandbox();
  const docker = await dockerAvailable();
  if (!docker.ok) {
    if (opts.mode === "docker") {
      throw new SwarmError("sandbox", `Docker is not usable: ${docker.detail}.`, "Start Docker, or pass --sandbox none to run without commands.");
    }
    log.warn(`Docker not usable (${docker.detail}). Agents can edit files but no commands or checks will run.`);
    return new NoSandbox();
  }
  const sandbox = new DockerSandbox(opts);
  await sandbox.ensureImage();
  return sandbox;
}

/**
 * When swarm-it itself runs in a container and talks to the host Docker daemon,
 * bind mount sources must be host paths. SWARM_IT_HOST_ROOT maps SWARM_IT_CONTAINER_ROOT (default /work) back.
 */
export function hostPath(path: string, env = process.env): string {
  const hostRoot = env.SWARM_IT_HOST_ROOT;
  if (!hostRoot) return path;
  const containerRoot = (env.SWARM_IT_CONTAINER_ROOT ?? "/work").replace(/\/+$/, "");
  if (path === containerRoot || path.startsWith(containerRoot + "/")) {
    return hostRoot.replace(/\/+$/, "") + path.slice(containerRoot.length);
  }
  return path;
}

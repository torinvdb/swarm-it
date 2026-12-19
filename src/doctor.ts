import { accessSync, constants, existsSync, mkdirSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { CONFIG_FILE, resolveProvider, type Settings } from "./config.js";
import { asSwarmError } from "./errors.js";
import { runProcess } from "./proc.js";
import { DockerSandbox, dockerAvailable } from "./sandbox.js";
import { loadExtensions, mcpTools } from "./extensions.js";

export interface DoctorCheck {
  name: string;
  status: "ok" | "warn" | "fail";
  detail: string;
  fix?: string;
}

export async function doctor(s: Settings, opts: { deep: boolean }): Promise<DoctorCheck[]> {
  const out: DoctorCheck[] = [];

  const major = Number(process.versions.node.split(".")[0]);
  out.push(
    major >= 20
      ? { name: "node", status: "ok", detail: process.versions.node }
      : { name: "node", status: "fail", detail: process.versions.node, fix: "Install Node.js 20 or newer." },
  );

  const gitRes = await runProcess("git", ["--version"], { timeoutMs: 5000 });
  out.push(
    gitRes.code === 0
      ? { name: "git", status: "ok", detail: gitRes.stdout.trim() }
      : { name: "git", status: "fail", detail: "not found", fix: "Install git. swarm-it uses it to copy workspaces and merge patches." },
  );

  out.push({
    name: "config",
    status: "ok",
    detail: existsSync(resolve(CONFIG_FILE)) ? `${CONFIG_FILE} loaded` : `no ${CONFIG_FILE}, using defaults and environment`,
  });

  out.push(...(await extensionChecks(s, opts.deep)));

  if (s.sandbox === "none") {
    out.push({ name: "sandbox", status: "warn", detail: "disabled by --sandbox none: agents can edit files but no commands or checks run" });
  } else {
    const docker = await dockerAvailable();
    if (!docker.ok) {
      out.push({
        name: "sandbox",
        status: s.sandbox === "docker" ? "fail" : "warn",
        detail: `docker: ${docker.detail}. Without it, no commands or checks run.`,
        fix: "Install Docker Desktop or Docker Engine and start it.",
      });
    } else {
      out.push({ name: "sandbox", status: "ok", detail: `docker ${docker.detail}, network ${s.network ? "on" : "off"} for agents` });
      const image = await runProcess("docker", ["image", "inspect", s.image], { timeoutMs: 15_000 });
      out.push(
        image.code === 0
          ? { name: "sandbox image", status: "ok", detail: s.image }
          : { name: "sandbox image", status: "warn", detail: `${s.image} not pulled yet; first run pulls it`, fix: `docker pull ${s.image}` },
      );
      if (opts.deep) out.push(await sandboxProbe(s));
    }
  }

  try {
    const choice = await resolveProvider(s);
    const p = choice.provider;
    let detail = `${p.name}/${p.model} (${choice.source})`;
    if (opts.deep) detail += `: ${await p.ping()}`;
    out.push({ name: "provider", status: "ok", detail });
  } catch (err) {
    const e = asSwarmError(err);
    out.push({ name: "provider", status: "fail", detail: e.message, fix: e.fix });
  }

  if (s.reviewProvider || s.reviewModel) {
    try {
      const choice = await resolveProvider({
        provider: s.reviewProvider ?? s.provider,
        model: s.reviewModel ?? (s.reviewProvider ? undefined : s.model),
        baseUrl: s.reviewBaseUrl ?? (s.reviewProvider ? undefined : s.baseUrl),
      });
      out.push({ name: "review provider", status: "ok", detail: `${choice.provider.name}/${choice.provider.model}` });
    } catch (err) {
      const e = asSwarmError(err);
      out.push({ name: "review provider", status: "fail", detail: e.message, fix: e.fix });
    }
  }

  const runs = resolve(s.runsDir);
  try {
    mkdirSync(runs, { recursive: true });
    accessSync(runs, constants.W_OK);
    out.push({ name: "runs dir", status: "ok", detail: runs });
  } catch {
    out.push({ name: "runs dir", status: "fail", detail: `${runs} is not writable`, fix: "Pass --runs-dir with a writable folder." });
  }
  return out;
}

/** Start a real sandbox and confirm the network is off and the root filesystem is read-only. */
async function sandboxProbe(s: Settings): Promise<DoctorCheck> {
  const sandbox = new DockerSandbox({ image: s.image, network: s.network, cpus: s.cpus, memory: s.memory });
  const tmp = resolve(s.runsDir, "doctor-probe");
  mkdirSync(tmp, { recursive: true });
  try {
    await sandbox.ensureImage();
  } catch (err) {
    const e = asSwarmError(err);
    return { name: "sandbox probe", status: "fail", detail: e.message, fix: e.fix };
  }
  const script = [
    "touch /work/.probe && echo work-writable",
    "(touch /etc/probe 2>/dev/null && echo root-writable) || echo root-readonly",
    "(cat /sys/class/net/*/operstate 2>/dev/null | grep -q up && echo net-up) || echo net-down",
  ].join("; ");
  const res = await sandbox.exec(tmp, script, 60);
  rmSync(tmp, { recursive: true, force: true });
  const ok = res.output.includes("work-writable") && res.output.includes("root-readonly") && (s.network || res.output.includes("net-down"));
  return ok
    ? { name: "sandbox probe", status: "ok", detail: res.output.split("\n").join(", ") }
    : { name: "sandbox probe", status: "fail", detail: res.output.slice(0, 300) || `exit ${res.exitCode}`, fix: "Check Docker settings; see README section Sandbox." };
}

export function renderDoctor(checks: DoctorCheck[]): string {
  const width = Math.max(...checks.map((c) => c.name.length));
  return checks
    .map((c) => `${c.status.padEnd(4)}  ${c.name.padEnd(width)}  ${c.detail}${c.fix ? `\n${" ".repeat(width + 8)}fix: ${c.fix}` : ""}`)
    .join("\n");
}

/**
 * Roles, tools and MCP servers. Passive by default. With --deep, MCP servers are started and their tools
 * listed, but only when the person granted host tools with --mcp or SWARM_IT_MCP=1: a project file can
 * list servers, it cannot make doctor run them.
 */
async function extensionChecks(s: Settings, deep: boolean): Promise<DoctorCheck[]> {
  let ext;
  try {
    ext = loadExtensions(s);
  } catch (err) {
    const e = asSwarmError(err);
    return [{ name: "extensions", status: "fail", detail: e.message, fix: e.fix }];
  }
  const out: DoctorCheck[] = [];
  const names = (xs: { name: string }[]) => xs.map((x) => x.name).join(", ");
  if (ext.roles.length || ext.reviewers.length) {
    out.push({ name: "roles", status: "ok", detail: [ext.roles.length ? `workers: ${names(ext.roles)}` : "", ext.reviewers.length ? `reviewers: ${names(ext.reviewers)}` : ""].filter(Boolean).join("; ") });
  }
  const tools = Object.keys(ext.tools);
  if (tools.length) out.push({ name: "tools", status: "ok", detail: `${tools.join(", ")} (run in the sandbox)` });
  for (const [name, def] of Object.entries(ext.mcpServers)) {
    if (!deep || !s.mcp) {
      out.push({
        name: `mcp ${name}`,
        status: s.mcp ? "ok" : "warn",
        detail: `${def.command} (${s.mcp ? "starts with --mcp" : deep ? "not started: deep checks start host tools only with --mcp" : "off until you pass --mcp"})`,
        fix: s.mcp ? undefined : "Pass --mcp to run it. It runs on the host, outside the sandbox.",
      });
      continue;
    }
    try {
      const { tools: listed, clients } = await mcpTools({ [name]: def }, { allowEffects: s.allowEffects });
      for (const c of clients) c.close();
      out.push({ name: `mcp ${name}`, status: "ok", detail: `started; agents can call ${listed.map((t) => t.name.replace(`mcp__${name}__`, "")).join(", ")}` });
    } catch (err) {
      const e = asSwarmError(err);
      out.push({ name: `mcp ${name}`, status: "fail", detail: e.message, fix: e.fix });
    }
  }
  return out;
}

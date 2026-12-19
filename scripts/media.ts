// Renders the animated SVGs in docs/media. Run with `npm run media`.
// Everything is computed here: no hand-drawn assets, no external fonts or scripts.
// SVGs use SMIL and CSS animation only, so they play inside GitHub READMEs.
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const OUT = join(ROOT, "docs", "media");

export const C = {
  bg0: "#05010f",
  bg1: "#160033",
  cyan: "#00f0ff",
  magenta: "#ff2bd6",
  orange: "#ff8a00",
  green: "#39ff88",
  red: "#ff3b5c",
  gold: "#ffd400",
  dim: "#3a2a6a",
  text: "#e8f7ff",
};

const FONT = "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace";
const f = (n: number) => Number(n.toFixed(2));

function defs(extra = ""): string {
  return `<defs>
  <linearGradient id="sky" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${C.bg0}"/><stop offset="1" stop-color="${C.bg1}"/></linearGradient>
  <filter id="glow" filterUnits="userSpaceOnUse" x="-20" y="-20" width="2000" height="2000"><feGaussianBlur stdDeviation="2.5" result="b"/><feMerge><feMergeNode in="b"/><feMergeNode in="b"/><feMergeNode in="SourceGraphic"/></feMerge></filter>
  <filter id="bigglow" filterUnits="userSpaceOnUse" x="-20" y="-20" width="2000" height="2000"><feGaussianBlur stdDeviation="6" result="b"/><feMerge><feMergeNode in="b"/><feMergeNode in="SourceGraphic"/></feMerge></filter>
  ${extra}
</defs>`;
}

function svg(w: number, h: number, body: string, extraDefs = ""): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" font-family="${FONT}">
${defs(extraDefs)}
<rect width="${w}" height="${h}" fill="url(#sky)"/>
${body}
</svg>
`;
}

/** Flat background grid with a slow scan line. */
function flatGrid(w: number, h: number, step = 40): string {
  const lines: string[] = [];
  for (let x = 0; x <= w; x += step) lines.push(`<line x1="${x}" y1="0" x2="${x}" y2="${h}"/>`);
  for (let y = 0; y <= h; y += step) lines.push(`<line x1="0" y1="${y}" x2="${w}" y2="${y}"/>`);
  return `<g stroke="${C.cyan}" stroke-opacity="0.08" stroke-width="1">${lines.join("")}</g>
<rect x="0" y="-60" width="${w}" height="60" fill="${C.cyan}" opacity="0.05"><animate attributeName="y" values="-60;${h}" dur="6s" repeatCount="indefinite"/></rect>`;
}

/** Perspective floor grid that scrolls toward the viewer. */
function perspectiveFloor(w: number, h: number, horizon: number, dur = 2.4): string {
  const vx = w / 2;
  const depth = h - horizon;
  const out: string[] = [];
  const n = 14;
  const steps = 16;
  for (let i = 0; i < n; i++) {
    const values: string[] = [];
    for (let s = 0; s <= steps; s++) {
      const t = (i + s / steps) / n;
      values.push(String(f(horizon + depth * t * t)));
    }
    const v = values.join(";");
    out.push(
      `<line x1="0" x2="${w}" y1="${values[0]}" y2="${values[0]}"><animate attributeName="y1" values="${v}" dur="${dur}s" repeatCount="indefinite"/><animate attributeName="y2" values="${v}" dur="${dur}s" repeatCount="indefinite"/></line>`,
    );
  }
  for (let k = -16; k <= 16; k++) {
    const xb = vx + k * (w / 10);
    out.push(`<line x1="${vx}" y1="${horizon}" x2="${f(xb)}" y2="${h}"/>`);
  }
  return `<g stroke="${C.magenta}" stroke-width="1.6" stroke-opacity="0.75" filter="url(#glow)">${out.join("")}</g>
<rect x="0" y="${horizon}" width="${w}" height="${depth}" fill="url(#floorfade)"/>`;
}

function retroSun(cx: number, cy: number, r: number): string {
  const bands: string[] = [];
  for (let i = 0; i < 7; i++) {
    const y = cy - r * 0.62 + i * r * 0.1;
    const hgt = 1.5 + i * 1.8;
    bands.push(`<rect x="${cx - r}" y="${f(y)}" width="${2 * r}" height="${f(hgt)}" fill="${C.bg0}"/>`);
  }
  return `<g filter="url(#bigglow)"><circle cx="${cx}" cy="${cy}" r="${r}" fill="url(#sun)" clip-path="url(#sunclip)"/></g>
<g clip-path="url(#sunclip)">${bands.join("")}</g>`;
}

// ---------- hero ----------

export function hero(): string {
  const w = 1200;
  const h = 360;
  const horizon = 210;
  const extra = `<linearGradient id="sun" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${C.gold}"/><stop offset="0.55" stop-color="${C.orange}"/><stop offset="1" stop-color="${C.magenta}"/></linearGradient>
  <clipPath id="sunclip"><rect x="0" y="0" width="${w}" height="${horizon}"/></clipPath>
  <linearGradient id="floorfade" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${C.bg0}" stop-opacity="0.9"/><stop offset="0.35" stop-color="${C.bg0}" stop-opacity="0"/></linearGradient>`;

  // Stars, deterministic.
  let seed = 7;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const stars: string[] = [];
  for (let i = 0; i < 70; i++) {
    const x = f(rnd() * w);
    const y = f(rnd() * (horizon - 20));
    const d = f(1.5 + rnd() * 3);
    stars.push(`<circle cx="${x}" cy="${y}" r="${f(0.6 + rnd())}" fill="${C.text}"><animate attributeName="opacity" values="0.2;1;0.2" dur="${d}s" begin="${f(rnd() * 3)}s" repeatCount="indefinite"/></circle>`);
  }

  // Light cycles: one leaves the horizon, splits into four lanes, each draws a trail toward the viewer.
  const vx = w / 2;
  const cycles: string[] = [];
  const colors = [C.cyan, C.green, C.gold, C.magenta];
  const lanes = [-3, -1, 1, 3];
  lanes.forEach((k, i) => {
    const xb = vx + k * (w / 10) * 0.9;
    const d = `M ${vx} ${horizon + 4} L ${f(vx + (xb - vx) * 0.25)} ${f(horizon + (h - horizon) * 0.25)} L ${f(xb)} ${h + 10}`;
    const len = 400;
    const begin = f(i * 0.35);
    cycles.push(`<path d="${d}" fill="none" stroke="${colors[i]}" stroke-width="3" stroke-linecap="round" filter="url(#glow)" stroke-dasharray="${len}" stroke-dashoffset="${len}">
  <animate attributeName="stroke-dashoffset" values="${len};0;0;${-len}" keyTimes="0;0.45;0.7;1" dur="4s" begin="${begin}s" repeatCount="indefinite"/></path>
<circle r="5" fill="#fff" filter="url(#glow)"><animateMotion path="${d}" keyPoints="0;1;1" keyTimes="0;0.45;1" calcMode="linear" dur="4s" begin="${begin}s" repeatCount="indefinite"/><animate attributeName="opacity" values="1;1;0;0" keyTimes="0;0.44;0.46;1" dur="4s" begin="${begin}s" repeatCount="indefinite"/></circle>`);
  });

  const title = `<g filter="url(#bigglow)">
  <text x="${vx}" y="112" text-anchor="middle" font-size="76" font-weight="800" letter-spacing="14" fill="none" stroke="${C.cyan}" stroke-width="2.5">SWARM-IT</text>
  <text x="${vx}" y="112" text-anchor="middle" font-size="76" font-weight="800" letter-spacing="14" fill="${C.cyan}" opacity="0.18">SWARM-IT
    <animate attributeName="opacity" values="0.18;0.45;0.18;0.18;0.6;0.18" keyTimes="0;0.1;0.2;0.85;0.88;1" dur="5s" repeatCount="indefinite"/></text>
</g>
<text x="${vx}" y="150" text-anchor="middle" font-size="16" letter-spacing="4" fill="${C.text}" opacity="0.85">ONE AGENT OR A SANDBOXED SWARM. THE TASK DECIDES.</text>`;

  return svg(
    w,
    h,
    `<g>${stars.join("")}</g>
${retroSun(vx, horizon, 105)}
<line x1="0" y1="${horizon}" x2="${w}" y2="${horizon}" stroke="${C.magenta}" stroke-width="2" filter="url(#glow)"/>
${perspectiveFloor(w, h, horizon)}
${cycles.join("\n")}
${title}`,
    extra,
  );
}

// ---------- pipeline ----------

interface Box {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
  label: string;
  sub: string;
  color: string;
}

function box(b: Box, pulseBegin: number, dur: number): string {
  return `<g>
  <rect x="${b.x}" y="${b.y}" width="${b.w}" height="${b.h}" rx="6" fill="${C.bg0}" fill-opacity="0.85" stroke="${b.color}" stroke-width="2" filter="url(#glow)">
    <animate attributeName="stroke-width" values="2;4;2;2" keyTimes="0;0.04;0.1;1" dur="${dur}s" begin="${f(pulseBegin)}s" repeatCount="indefinite"/>
  </rect>
  <text x="${b.x + b.w / 2}" y="${b.y + b.h / 2 - 2}" text-anchor="middle" font-size="15" font-weight="700" letter-spacing="2" fill="${b.color}">${b.label}</text>
  <text x="${b.x + b.w / 2}" y="${b.y + b.h / 2 + 16}" text-anchor="middle" font-size="11" fill="${C.text}" opacity="0.7">${b.sub}</text>
</g>`;
}

function wire(d: string, color: string, dash = false): string {
  return `<path d="${d}" fill="none" stroke="${color}" stroke-opacity="0.45" stroke-width="2"${dash ? ' stroke-dasharray="6 6"' : ""}/>`;
}

function packet(d: string, color: string, begin: number, travel: number, dur: number, r = 5): string {
  const end = f(travel / dur);
  return `<circle r="${r}" fill="${color}" filter="url(#glow)" opacity="0">
  <animateMotion path="${d}" keyPoints="0;1;1" keyTimes="0;${end};1" calcMode="spline" keySplines="0.45 0 0.25 1;0 0 1 1" dur="${dur}s" begin="${f(begin)}s" repeatCount="indefinite"/>
  <animate attributeName="opacity" values="0;1;1;0;0" keyTimes="0;0.005;${end};${f(Math.min(end + 0.01, 0.999))};1" dur="${dur}s" begin="${f(begin)}s" repeatCount="indefinite"/>
</circle>`;
}

export function pipeline(): string {
  const w = 1200;
  const h = 470;
  const D = 10; // seconds per loop
  const midY = 215;
  const B = (id: string, x: number, y: number, label: string, sub: string, color: string, bw = 120, bh = 56): Box => ({ id, x, y: y - bh / 2, w: bw, h: bh, label, sub, color });
  const task = B("task", 30, midY, "TASK", "any ask", C.text, 100);
  const obj = B("obj", 165, midY, "OBJECTIVE", "checks + budget", C.cyan, 150);
  const plan = B("plan", 355, midY, "DECIDE", "1 or N", C.magenta, 130);
  const lanesY = [midY - 115, midY, midY + 115];
  const workers = lanesY.map((y, i) => B(`w${i}`, 560, y, `WORKER ${i + 1}`, "own worktree", C.green, 130, 50));
  const merge = B("merge", 755, midY, "MERGE", "git apply --3way", C.cyan, 135);
  const checks = B("checks", 920, midY - 70, "CHECKS", "exit 0", C.gold, 140, 50);
  const review = B("review", 920, midY + 70, "REVIEW", "blind", C.magenta, 140, 50);
  const done = B("done", 1085, midY, "DONE", "met | budget", C.green, 105);

  const R = (b: Box) => [b.x + b.w, b.y + b.h / 2] as const;
  const L = (b: Box) => [b.x, b.y + b.h / 2] as const;
  const seg = (a: readonly [number, number], b: readonly [number, number]) => {
    const mx = f((a[0] + b[0]) / 2);
    return `M ${a[0]} ${a[1]} L ${mx} ${a[1]} L ${mx} ${b[1]} L ${b[0]} ${b[1]}`;
  };

  const wires: string[] = [];
  const packets: string[] = [];
  const p1 = seg(R(task), L(obj));
  const p2 = seg(R(obj), L(plan));
  wires.push(wire(p1, C.cyan), wire(p2, C.cyan));
  packets.push(packet(p1, C.text, 0, 0.6, D), packet(p2, C.cyan, 0.7, 0.6, D));
  workers.forEach((wk, i) => {
    const a = seg(R(plan), L(wk));
    const b = seg(R(wk), L(merge));
    wires.push(wire(a, C.green), wire(b, C.green));
    packets.push(packet(a, C.green, 1.4, 0.7, D), packet(b, C.green, 3.6 + i * 0.25, 0.7, D));
  });
  const m1 = seg(R(merge), L(checks));
  const m2 = seg(R(merge), L(review));
  const d1 = seg(R(checks), L(done));
  const d2 = seg(R(review), L(done));
  wires.push(wire(m1, C.gold), wire(m2, C.magenta), wire(d1, C.gold), wire(d2, C.magenta));
  packets.push(packet(m1, C.gold, 4.8, 0.5, D), packet(m2, C.magenta, 4.8, 0.5, D), packet(d1, C.gold, 5.9, 0.5, D), packet(d2, C.magenta, 6.2, 0.5, D));

  // Fix round: from review back under everything to DECIDE.
  const backY = h - 70;
  const fix = `M ${review.x + review.w / 2} ${review.y + review.h} L ${review.x + review.w / 2} ${backY} L ${plan.x + plan.w / 2} ${backY} L ${plan.x + plan.w / 2} ${plan.y + plan.h}`;
  wires.push(wire(fix, C.red, true));
  packets.push(packet(fix, C.red, 7.0, 1.6, D, 4));

  // Sandbox frames around each worker, with work progress bars.
  const sandboxes = workers
    .map((wk) => {
      const pad = 10;
      return `<rect x="${wk.x - pad}" y="${wk.y - pad}" width="${wk.w + 2 * pad}" height="${wk.h + 2 * pad + 12}" rx="4" fill="none" stroke="${C.cyan}" stroke-opacity="0.5" stroke-dasharray="4 4"/>
<text x="${wk.x - pad + 4}" y="${wk.y + wk.h + pad + 8}" font-size="9" fill="${C.cyan}" opacity="0.8">net:none  ro-root</text>`;
    })
    .join("\n");
  const bars = workers
    .map((wk, i) => {
      const barW = wk.w - 20;
      return `<rect x="${wk.x + 10}" y="${wk.y + wk.h - 8}" width="0" height="3" fill="${C.green}">
  <animate attributeName="width" values="0;0;${barW};${barW};0" keyTimes="0;${f(2.1 / D)};${f((3.4 + i * 0.25) / D)};0.95;1" dur="${D}s" repeatCount="indefinite"/></rect>`;
    })
    .join("\n");

  const labels = `<text x="${(plan.x + plan.w / 2 + review.x + review.w / 2) / 2}" y="${backY + 22}" text-anchor="middle" font-size="12" fill="${C.red}" opacity="0.9">fix round: faults become the next plan</text>
<text x="30" y="40" font-size="20" font-weight="700" letter-spacing="3" fill="${C.cyan}" filter="url(#glow)">HOW A RUN WORKS</text>
`;

  const boxes = [task, obj, plan, ...workers, merge, checks, review, done];
  const begins: Record<string, number> = { task: 0, obj: 0.6, plan: 1.3, w0: 2.1, w1: 2.1, w2: 2.1, merge: 4.4, checks: 5.3, review: 5.3, done: 6.6 };
  return svg(w, h, `${flatGrid(w, h)}\n${wires.join("\n")}\n${sandboxes}\n${boxes.map((b) => box(b, begins[b.id], D)).join("\n")}\n${bars}\n${packets.join("\n")}\n${labels}`);
}

// ---------- swarm or not ----------

export function decide(): string {
  const w = 1200;
  const h = 420;
  const D = 6;
  const panelW = 380;
  const panels: string[] = [];

  const node = (x: number, y: number, label: string, color: string) =>
    `<rect x="${x - 26}" y="${y - 16}" width="52" height="32" rx="4" fill="${C.bg0}" stroke="${color}" stroke-width="2" filter="url(#glow)"/><text x="${x}" y="${y + 5}" text-anchor="middle" font-size="13" font-weight="700" fill="${color}">${label}</text>`;
  const trail = (d: string, color: string, begin: number, frac: number) => {
    const len = 900;
    return `<path d="${d}" fill="none" stroke="${color}" stroke-width="3" stroke-linecap="round" filter="url(#glow)" stroke-dasharray="${len}" stroke-dashoffset="${len}">
  <animate attributeName="stroke-dashoffset" values="${len};${len};0;0" keyTimes="0;${f(begin / D)};${f((begin + frac * D) / D)};1" calcMode="spline" keySplines="0 0 1 1;0.45 0 0.25 1;0 0 1 1" dur="${D}s" repeatCount="indefinite"/></path>`;
  };
  const header = (x: number, title: string, sub: string, color: string) =>
    `<text x="${x + panelW / 2}" y="60" text-anchor="middle" font-size="16" font-weight="700" letter-spacing="2" fill="${color}" filter="url(#glow)">${title}</text>
<text x="${x + panelW / 2}" y="84" text-anchor="middle" font-size="12" fill="${C.text}" opacity="0.75">${sub}</text>`;
  const verdict = (x: number, text: string, color: string) =>
    `<text x="${x + panelW / 2}" y="${h - 34}" text-anchor="middle" font-size="14" font-weight="700" fill="${color}" letter-spacing="2">${text}</text>`;

  // Panel 1: chain A -> B -> C, one cycle runs through in order.
  {
    const x0 = 10;
    const ys = 230;
    const xs = [x0 + 80, x0 + 190, x0 + 300];
    const d = `M ${x0 + 20} ${ys} L ${xs[2] + 50} ${ys}`;
    panels.push(header(x0, "CHAIN", "A needs B needs C", C.cyan));
    panels.push(`<path d="${d}" stroke="${C.cyan}" stroke-opacity="0.25" stroke-width="2"/>`);
    panels.push(trail(d, C.cyan, 0.3, 0.6));
    ["A", "B", "C"].forEach((l, i) => panels.push(node(xs[i], ys, l, C.cyan)));
    panels.push(verdict(x0, "1 AGENT", C.cyan));
  }
  // Panel 2: three independent tasks, three cycles at once.
  {
    const x0 = 410;
    panels.push(header(x0, "INDEPENDENT", "A, B, C share nothing", C.green));
    [150, 230, 310].forEach((y, i) => {
      const d = `M ${x0 + 20} 230 L ${x0 + 90} 230 L ${x0 + 90} ${y} L ${x0 + 360} ${y}`;
      panels.push(`<path d="${d}" fill="none" stroke="${C.green}" stroke-opacity="0.2" stroke-width="2"/>`);
      panels.push(trail(d, [C.green, C.gold, C.magenta][i], 0.3, 0.35));
      panels.push(node(x0 + 230, y, ["A", "B", "C"][i], C.green));
    });
    panels.push(verdict(x0, "SWARM x3", C.green));
  }
  // Panel 3: two writers on overlapping files go in separate waves.
  {
    const x0 = 810;
    panels.push(header(x0, "OVERLAPPING WRITES", "src/ and src/api", C.magenta));
    const d1 = `M ${x0 + 20} 190 L ${x0 + 360} 190`;
    const d2 = `M ${x0 + 20} 280 L ${x0 + 360} 280`;
    panels.push(`<path d="${d1}" stroke="${C.magenta}" stroke-opacity="0.2" stroke-width="2"/><path d="${d2}" stroke="${C.magenta}" stroke-opacity="0.2" stroke-width="2"/>`);
    panels.push(trail(d1, C.magenta, 0.3, 0.3));
    panels.push(trail(d2, C.gold, 2.3, 0.3));
    panels.push(node(x0 + 250, 190, "W1", C.magenta), node(x0 + 250, 280, "W2", C.gold));
    panels.push(`<text x="${x0 + 24}" y="172" font-size="11" fill="${C.text}" opacity="0.75">wave 1</text><text x="${x0 + 24}" y="262" font-size="11" fill="${C.text}" opacity="0.75">wave 2</text>`);
    panels.push(verdict(x0, "SEPARATE WAVES", C.magenta));
  }
  const dividers = [400, 800].map((x) => `<line x1="${x}" y1="40" x2="${x}" y2="${h - 20}" stroke="${C.dim}" stroke-width="1"/>`).join("");
  return svg(w, h, `${flatGrid(w, h)}\n${dividers}\n${panels.join("\n")}`);
}

// ---------- sandbox ----------

export function sandbox(): string {
  const w = 1200;
  const h = 300;
  const D = 5;
  const cx = 600;
  const parts: string[] = [];
  parts.push(`<text x="40" y="44" font-size="20" font-weight="700" letter-spacing="3" fill="${C.cyan}" filter="url(#glow)">ONE CONTAINER PER COMMAND</text>`);
  // container box
  parts.push(`<rect x="${cx - 170}" y="80" width="340" height="170" rx="8" fill="${C.bg0}" stroke="${C.cyan}" stroke-width="2" filter="url(#glow)"/>
<text x="${cx}" y="108" text-anchor="middle" font-size="13" fill="${C.cyan}" letter-spacing="2">docker run --network none</text>
<text x="${cx}" y="140" text-anchor="middle" font-size="13" fill="${C.green}">/work   worktree   rw</text>
<text x="${cx}" y="164" text-anchor="middle" font-size="13" fill="${C.text}" opacity="0.8">/       read-only</text>
<text x="${cx}" y="188" text-anchor="middle" font-size="13" fill="${C.text}" opacity="0.8">caps    all dropped</text>
<text x="${cx}" y="212" text-anchor="middle" font-size="13" fill="${C.text}" opacity="0.8">env     HOME=/tmp CI=1</text>
<text x="${cx}" y="236" text-anchor="middle" font-size="13" fill="${C.text}" opacity="0.8">limits  cpus mem pids timeout</text>`);
  // blocked probes from inside to the outside world, left (network) and right (secrets)
  const probe = (x1: number, x2: number, y: number, label: string, begin: number) => {
    const dir = x2 > x1 ? 1 : -1;
    const wallX = dir > 0 ? cx + 170 : cx - 170;
    return `<line x1="${x2}" y1="${y}" x2="${wallX}" y2="${y}" stroke="${C.red}" stroke-opacity="0.25" stroke-dasharray="5 5"/>
<text x="${x2}" y="${y - 24}" text-anchor="middle" font-size="12" fill="${C.red}">${label}</text>
<circle r="5" fill="${C.red}" filter="url(#glow)" cy="${y}">
  <animate attributeName="cx" values="${x1};${wallX};${wallX}" keyTimes="0;0.25;1" dur="${D}s" begin="${begin}s" repeatCount="indefinite"/>
  <animate attributeName="opacity" values="1;1;0;0" keyTimes="0;0.25;0.32;1" dur="${D}s" begin="${begin}s" repeatCount="indefinite"/>
  <animate attributeName="r" values="5;5;14;14" keyTimes="0;0.25;0.32;1" dur="${D}s" begin="${begin}s" repeatCount="indefinite"/>
</circle>
<circle cx="${x2}" cy="${y}" r="16" fill="none" stroke="${C.red}" stroke-width="2"/><line x1="${x2 - 10}" y1="${y + 10}" x2="${x2 + 10}" y2="${y - 10}" stroke="${C.red}" stroke-width="2"/>`;
  };
  parts.push(probe(cx - 100, 230, 150, "network", 0.4));
  parts.push(probe(cx + 100, 970, 200, "host env", 1.6));
  return svg(w, h, `${flatGrid(w, h)}\n${parts.join("\n")}`);
}

function main(): void {
  mkdirSync(OUT, { recursive: true });
  const files: Record<string, string> = { "hero.svg": hero(), "pipeline.svg": pipeline(), "decide.svg": decide(), "sandbox.svg": sandbox() };
  for (const [name, content] of Object.entries(files)) writeFileSync(join(OUT, name), content);
  // The replay page ships in the package (assets/) and is published with the docs (docs/demo/).
  mkdirSync(join(ROOT, "docs", "demo"), { recursive: true });
  copyFileSync(join(ROOT, "assets", "replay.html"), join(ROOT, "docs", "demo", "index.html"));
  process.stdout.write(`wrote ${Object.keys(files).join(", ")} and docs/demo/index.html\n`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();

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

/** Flat background grid. Kept faint so text on top stays readable. */
function flatGrid(w: number, h: number, step = 40): string {
  const lines: string[] = [];
  for (let x = 0; x <= w; x += step) lines.push(`<line x1="${x}" y1="0" x2="${x}" y2="${h}"/>`);
  for (let y = 0; y <= h; y += step) lines.push(`<line x1="0" y1="${y}" x2="${w}" y2="${y}"/>`);
  return `<g stroke="${C.cyan}" stroke-opacity="0.05" stroke-width="1">${lines.join("")}</g>`;
}

/** Text on an opaque rounded plate, so it reads on any background. Monospace width is about 0.6em. */
function plate(x: number, y: number, text: string, size: number, color: string, opts: { anchor?: "start" | "middle"; weight?: number; spacing?: number; border?: string } = {}): string {
  const anchor = opts.anchor ?? "middle";
  const spacing = opts.spacing ?? 0;
  const tw = text.length * (size * 0.6 + spacing);
  const padX = size * 0.6;
  const padY = size * 0.45;
  const left = anchor === "middle" ? x - tw / 2 - padX : x - padX;
  return `<rect x="${f(left)}" y="${f(y - size * 0.8 - padY)}" width="${f(tw + 2 * padX)}" height="${f(size + 2 * padY)}" rx="${f(size * 0.4)}" fill="${C.bg0}"${opts.border ? ` stroke="${opts.border}" stroke-opacity="0.6"` : ""}/>
<text x="${x}" y="${y}" text-anchor="${anchor}" font-size="${size}" font-weight="${opts.weight ?? 600}" letter-spacing="${spacing}" fill="${color}">${text}</text>`;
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
  const horizon = 236;
  const extra = `<linearGradient id="sun" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${C.gold}"/><stop offset="0.55" stop-color="${C.orange}"/><stop offset="1" stop-color="${C.magenta}"/></linearGradient>
  <clipPath id="sunclip"><rect x="0" y="0" width="${w}" height="${horizon}"/></clipPath>
  <linearGradient id="floorfade" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${C.bg0}" stop-opacity="0.9"/><stop offset="0.35" stop-color="${C.bg0}" stop-opacity="0"/></linearGradient>`;

  // Stars, deterministic, kept away from the title.
  let seed = 7;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const stars: string[] = [];
  for (let i = 0; i < 60; i++) {
    const x = f(rnd() * w);
    const y = f(rnd() * (horizon - 20));
    const d = f(1.5 + rnd() * 3);
    const r = f(0.6 + rnd());
    const begin = f(rnd() * 3);
    if (Math.abs(x - w / 2) < 330 && y < 160) continue;
    stars.push(`<circle cx="${x}" cy="${y}" r="${r}" fill="${C.text}"><animate attributeName="opacity" values="0.2;1;0.2" dur="${d}s" begin="${begin}s" repeatCount="indefinite"/></circle>`);
  }

  // Light cycles leave the horizon on four lanes.
  const vx = w / 2;
  const cycles: string[] = [];
  const colors = [C.cyan, C.green, C.gold, C.magenta];
  [-3, -1, 1, 3].forEach((k, i) => {
    const xb = vx + k * (w / 10) * 0.9;
    const d = `M ${vx} ${horizon + 4} L ${f(vx + (xb - vx) * 0.25)} ${f(horizon + (h - horizon) * 0.25)} L ${f(xb)} ${h + 10}`;
    const len = 400;
    const begin = f(i * 0.35);
    cycles.push(`<path d="${d}" fill="none" stroke="${colors[i]}" stroke-width="3" stroke-linecap="round" filter="url(#glow)" stroke-dasharray="${len}" stroke-dashoffset="${len}">
  <animate attributeName="stroke-dashoffset" values="${len};0;0;${-len}" keyTimes="0;0.45;0.7;1" dur="4s" begin="${begin}s" repeatCount="indefinite"/></path>`);
  });

  // Title: a blurred copy behind for the glow, a crisp copy on top for reading.
  const title = `<text x="${vx}" y="96" text-anchor="middle" font-size="78" font-weight="800" letter-spacing="12" fill="${C.cyan}" filter="url(#bigglow)" opacity="0.55">SWARM-IT</text>
<text x="${vx}" y="96" text-anchor="middle" font-size="78" font-weight="800" letter-spacing="12" fill="${C.text}">SWARM-IT</text>
${plate(vx, 146, "Single or multi-agent sandboxed swarms for efficient task execution.", 20, C.text, { weight: 500, border: C.cyan })}`;

  return svg(
    w,
    h,
    `<g>${stars.join("")}</g>
${retroSun(vx, horizon, 62)}
<line x1="0" y1="${horizon}" x2="${w}" y2="${horizon}" stroke="${C.magenta}" stroke-width="2" filter="url(#glow)"/>
${perspectiveFloor(w, h, horizon)}
${cycles.join("\n")}
${title}`,
    extra,
  );
}

// ---------- overview ----------

/** One row for the top of the README: what goes in, what happens, what comes out. */
export function overview(): string {
  const w = 1200;
  const h = 170;
  const D = 6;
  const y = 85;
  const steps: [string, string, string][] = [
    ["TASK", "your ask", C.text],
    ["PLAN", "1 or N agents", C.magenta],
    ["RUN", "sandboxed", C.green],
    ["CHECK", "tests + review", C.gold],
    ["BRANCH", "ready to merge", C.cyan],
  ];
  const bw = 180;
  const gap = (w - 40 - steps.length * bw) / (steps.length - 1);
  const xs = steps.map((_, i) => 20 + i * (bw + gap));
  const parts: string[] = [];
  for (let i = 0; i < steps.length - 1; i++) {
    const x1 = xs[i] + bw;
    const x2 = xs[i + 1];
    const d = `M ${f(x1)} ${y} L ${f(x2)} ${y}`;
    parts.push(wire(d, C.cyan));
    parts.push(`<path d="M ${f(x2 - 10)} ${y - 7} L ${f(x2)} ${y} L ${f(x2 - 10)} ${y + 7}" fill="none" stroke="${C.cyan}" stroke-opacity="0.8" stroke-width="2.5"/>`);
    parts.push(packet(d, steps[i + 1][2], i * 1.0, 0.7, D));
  }
  steps.forEach(([label, sub, color], i) => parts.push(box({ id: label, x: xs[i], y: y - 36, w: bw, h: 72, label, sub, color }, i * 1.0 + 0.7, D)));
  // RUN shows its agents as three small lanes.
  const run = xs[2];
  parts.push(
    [0, 1, 2]
      .map((k) => `<rect x="${f(run + 40 + k * 36)}" y="${y + 40}" width="28" height="6" rx="3" fill="${C.green}" opacity="0.25"><animate attributeName="opacity" values="0.25;1;0.25" dur="1.2s" begin="${f(k * 0.2)}s" repeatCount="indefinite"/></rect>`)
      .join(""),
  );
  return svg(w, h, `${flatGrid(w, h)}\n${parts.join("\n")}`);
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

/** A stage. Opaque fill, white sub-label, colour only on the border and title. */
function box(b: Box, pulseBegin: number, dur: number): string {
  return `<g>
  <rect x="${b.x}" y="${b.y}" width="${b.w}" height="${b.h}" rx="8" fill="${C.bg0}" stroke="${b.color}" stroke-width="2.5">
    <animate attributeName="stroke-width" values="2.5;5;2.5;2.5" keyTimes="0;0.04;0.1;1" dur="${dur}s" begin="${f(pulseBegin)}s" repeatCount="indefinite"/>
  </rect>
  <text x="${b.x + b.w / 2}" y="${b.y + (b.sub ? b.h / 2 - 3 : b.h / 2 + 7)}" text-anchor="middle" font-size="20" font-weight="700" letter-spacing="1" fill="${b.color}">${b.label}</text>
  ${b.sub ? `<text x="${b.x + b.w / 2}" y="${b.y + b.h / 2 + 20}" text-anchor="middle" font-size="15" fill="${C.text}">${b.sub}</text>` : ""}
</g>`;
}

function wire(d: string, color: string, dash = false): string {
  return `<path d="${d}" fill="none" stroke="${color}" stroke-opacity="0.55" stroke-width="2.5"${dash ? ' stroke-dasharray="8 7"' : ""}/>`;
}

function packet(d: string, color: string, begin: number, travel: number, dur: number, r = 6): string {
  const end = f(travel / dur);
  return `<circle r="${r}" fill="${color}" filter="url(#glow)" opacity="0">
  <animateMotion path="${d}" keyPoints="0;1;1" keyTimes="0;${end};1" calcMode="spline" keySplines="0.45 0 0.25 1;0 0 1 1" dur="${dur}s" begin="${f(begin)}s" repeatCount="indefinite"/>
  <animate attributeName="opacity" values="0;1;1;0;0" keyTimes="0;0.005;${end};${f(Math.min(end + 0.01, 0.999))};1" dur="${dur}s" begin="${f(begin)}s" repeatCount="indefinite"/>
</circle>`;
}

export function pipeline(): string {
  const w = 1200;
  const h = 440;
  const D = 9; // seconds per loop
  const midY = 200;
  const B = (id: string, x: number, y: number, label: string, sub: string, color: string, bw: number, bh = 70): Box => ({ id, x, y: y - bh / 2, w: bw, h: bh, label, sub, color });
  const task = B("task", 20, midY, "TASK", "", C.text, 110, 60);
  const plan = B("plan", 175, midY, "PLAN", "checks, 1 or N", C.magenta, 170);
  const lanesY = [midY - 105, midY, midY + 105];
  const workers = lanesY.map((y, i) => B(`w${i}`, 430, y, `AGENT ${i + 1}`, "own copy", C.green, 150, 62));
  const merge = B("merge", 660, midY, "MERGE", "git", C.cyan, 130);
  const checks = B("checks", 850, midY - 65, "CHECKS", "tests run", C.gold, 160, 62);
  const review = B("review", 850, midY + 65, "REVIEW", "blind", C.magenta, 160, 62);
  const done = B("done", 1070, midY, "DONE", "", C.green, 110, 60);

  const R = (b: Box) => [b.x + b.w, b.y + b.h / 2] as const;
  const L = (b: Box) => [b.x, b.y + b.h / 2] as const;
  const seg = (a: readonly [number, number], b: readonly [number, number]) => {
    const mx = f((a[0] + b[0]) / 2);
    return `M ${a[0]} ${a[1]} L ${mx} ${a[1]} L ${mx} ${b[1]} L ${b[0]} ${b[1]}`;
  };

  const wires: string[] = [];
  const packets: string[] = [];
  const p1 = seg(R(task), L(plan));
  wires.push(wire(p1, C.text));
  packets.push(packet(p1, C.text, 0, 0.6, D));
  workers.forEach((wk, i) => {
    const a = seg(R(plan), L(wk));
    const b = seg(R(wk), L(merge));
    wires.push(wire(a, C.green), wire(b, C.green));
    packets.push(packet(a, C.green, 1.0, 0.7, D), packet(b, C.green, 3.0 + i * 0.25, 0.7, D));
  });
  const m1 = seg(R(merge), L(checks));
  const m2 = seg(R(merge), L(review));
  const d1 = seg(R(checks), L(done));
  const d2 = seg(R(review), L(done));
  wires.push(wire(m1, C.gold), wire(m2, C.magenta), wire(d1, C.gold), wire(d2, C.magenta));
  packets.push(packet(m1, C.gold, 4.2, 0.5, D), packet(m2, C.magenta, 4.2, 0.5, D), packet(d1, C.gold, 5.3, 0.5, D), packet(d2, C.magenta, 5.5, 0.5, D));

  // Fix round: from review back to PLAN.
  const backY = h - 52;
  const fix = `M ${review.x + review.w / 2} ${review.y + review.h} L ${review.x + review.w / 2} ${backY} L ${plan.x + plan.w / 2} ${backY} L ${plan.x + plan.w / 2} ${plan.y + plan.h}`;
  wires.push(wire(fix, C.red, true));
  packets.push(packet(fix, C.red, 6.2, 1.6, D, 5));

  // One sandbox frame around all agents.
  const top = workers[0];
  const bottom = workers[2];
  const frame = `<rect x="${top.x - 18}" y="${top.y - 18}" width="${top.w + 36}" height="${bottom.y + bottom.h - top.y + 36}" rx="10" fill="none" stroke="${C.cyan}" stroke-opacity="0.7" stroke-width="2" stroke-dasharray="6 5"/>
${plate(top.x + top.w / 2, top.y - 26, "sandbox: no network", 15, C.cyan, { border: C.cyan })}`;

  const bars = workers
    .map((wk, i) => {
      const barW = wk.w - 24;
      return `<rect x="${wk.x + 12}" y="${wk.y + wk.h - 9}" width="0" height="3" rx="1.5" fill="${C.green}">
  <animate attributeName="width" values="0;0;${barW};${barW};0" keyTimes="0;${f(1.7 / D)};${f((2.9 + i * 0.25) / D)};0.95;1" dur="${D}s" repeatCount="indefinite"/></rect>`;
    })
    .join("\n");

  const labels = plate((plan.x + plan.w / 2 + review.x + review.w / 2) / 2, backY + 6, "not met: fix round", 16, C.red, { border: C.red });

  const boxes = [task, plan, ...workers, merge, checks, review, done];
  const begins: Record<string, number> = { task: 0, plan: 0.6, w0: 1.7, w1: 1.7, w2: 1.7, merge: 3.8, checks: 4.7, review: 4.7, done: 5.9 };
  return svg(w, h, `${flatGrid(w, h)}\n${wires.join("\n")}\n${frame}\n${boxes.map((b) => box(b, begins[b.id], D)).join("\n")}\n${bars}\n${packets.join("\n")}\n${labels}`);
}

// ---------- swarm or not ----------

export function decide(): string {
  const w = 1200;
  const h = 380;
  const D = 6;
  const panelW = 400;
  const panels: string[] = [];

  const node = (x: number, y: number, label: string, color: string) =>
    `<rect x="${x - 30}" y="${y - 20}" width="60" height="40" rx="6" fill="${C.bg0}" stroke="${color}" stroke-width="2.5"/><text x="${x}" y="${y + 7}" text-anchor="middle" font-size="18" font-weight="700" fill="${color}">${label}</text>`;
  const trail = (d: string, color: string, begin: number, frac: number) => {
    const len = 900;
    return `<path d="${d}" fill="none" stroke="${color}" stroke-width="3" stroke-linecap="round" filter="url(#glow)" stroke-dasharray="${len}" stroke-dashoffset="${len}">
  <animate attributeName="stroke-dashoffset" values="${len};${len};0;0" keyTimes="0;${f(begin / D)};${f((begin + frac * D) / D)};1" calcMode="spline" keySplines="0 0 1 1;0.45 0 0.25 1;0 0 1 1" dur="${D}s" repeatCount="indefinite"/></path>`;
  };
  const header = (x: number, title: string, color: string) =>
    `<text x="${x + panelW / 2}" y="56" text-anchor="middle" font-size="21" font-weight="700" letter-spacing="1" fill="${color}">${title}</text>`;
  const verdict = (x: number, text: string, color: string) => plate(x + panelW / 2, h - 34, text, 19, color, { weight: 700, border: color });

  // Panel 1: a chain runs as one agent.
  {
    const x0 = 0;
    const ys = 190;
    const xs = [x0 + 90, x0 + 200, x0 + 310];
    const d = `M ${x0 + 30} ${ys} L ${xs[2] + 60} ${ys}`;
    panels.push(header(x0, "A then B then C", C.cyan));
    panels.push(`<path d="${d}" stroke="${C.cyan}" stroke-opacity="0.3" stroke-width="2"/>`);
    panels.push(trail(d, C.cyan, 0.3, 0.6));
    ["A", "B", "C"].forEach((l, i) => panels.push(node(xs[i], ys, l, C.cyan)));
    panels.push(verdict(x0, "1 agent", C.cyan));
  }
  // Panel 2: independent parts run at once.
  {
    const x0 = 400;
    panels.push(header(x0, "A, B, C independent", C.green));
    [120, 190, 260].forEach((y, i) => {
      const d = `M ${x0 + 30} 190 L ${x0 + 100} 190 L ${x0 + 100} ${y} L ${x0 + 370} ${y}`;
      panels.push(`<path d="${d}" fill="none" stroke="${C.green}" stroke-opacity="0.25" stroke-width="2"/>`);
      panels.push(trail(d, [C.green, C.gold, C.magenta][i], 0.3, 0.35));
      panels.push(node(x0 + 240, y, ["A", "B", "C"][i], C.green));
    });
    panels.push(verdict(x0, "swarm of 3", C.green));
  }
  // Panel 3: writers on the same files take turns.
  {
    const x0 = 800;
    panels.push(header(x0, "Same files", C.magenta));
    const d1 = `M ${x0 + 30} 150 L ${x0 + 370} 150`;
    const d2 = `M ${x0 + 30} 235 L ${x0 + 370} 235`;
    panels.push(`<path d="${d1}" stroke="${C.magenta}" stroke-opacity="0.25" stroke-width="2"/><path d="${d2}" stroke="${C.magenta}" stroke-opacity="0.25" stroke-width="2"/>`);
    panels.push(trail(d1, C.magenta, 0.3, 0.3));
    panels.push(trail(d2, C.gold, 2.3, 0.3));
    panels.push(node(x0 + 250, 150, "1", C.magenta), node(x0 + 250, 235, "2", C.gold));
    panels.push(plate(x0 + 100, 155, "first", 16, C.text), plate(x0 + 100, 240, "then", 16, C.text));
    panels.push(verdict(x0, "take turns", C.magenta));
  }
  const dividers = [400, 800].map((x) => `<line x1="${x}" y1="30" x2="${x}" y2="${h - 20}" stroke="${C.dim}" stroke-width="1.5"/>`).join("");
  return svg(w, h, `${flatGrid(w, h)}\n${dividers}\n${panels.join("\n")}`);
}

// ---------- sandbox ----------

export function sandbox(): string {
  const w = 1200;
  const h = 300;
  const D = 5;
  const cx = 600;
  const parts: string[] = [];
  const rows: [string, string, string][] = [
    ["/work", "your copy, writable", C.green],
    ["/", "read-only", C.text],
    ["network", "none", C.text],
    ["secrets", "none", C.text],
  ];
  parts.push(`<rect x="${cx - 200}" y="40" width="400" height="220" rx="10" fill="${C.bg0}" stroke="${C.cyan}" stroke-width="2.5"/>
<text x="${cx}" y="80" text-anchor="middle" font-size="21" font-weight="700" fill="${C.cyan}">one container per command</text>
${rows.map(([k, v, c], i) => `<text x="${cx - 160}" y="${126 + i * 36}" font-size="18" font-weight="700" fill="${c}">${k}</text><text x="${cx - 30}" y="${126 + i * 36}" font-size="18" fill="${c}">${v}</text>`).join("\n")}`);
  // Probes from inside hit the wall and stop.
  const probe = (x1: number, x2: number, y: number, label: string, begin: number) => {
    const wallX = x2 > x1 ? cx + 200 : cx - 200;
    return `<line x1="${x2}" y1="${y}" x2="${wallX}" y2="${y}" stroke="${C.red}" stroke-opacity="0.35" stroke-dasharray="6 6" stroke-width="2"/>
${plate(x2, y - 34, label, 17, C.red, { border: C.red })}
<circle r="6" fill="${C.red}" filter="url(#glow)" cy="${y}">
  <animate attributeName="cx" values="${x1};${wallX};${wallX}" keyTimes="0;0.25;1" dur="${D}s" begin="${begin}s" repeatCount="indefinite"/>
  <animate attributeName="opacity" values="1;1;0;0" keyTimes="0;0.25;0.32;1" dur="${D}s" begin="${begin}s" repeatCount="indefinite"/>
  <animate attributeName="r" values="6;6;16;16" keyTimes="0;0.25;0.32;1" dur="${D}s" begin="${begin}s" repeatCount="indefinite"/>
</circle>
<circle cx="${x2}" cy="${y}" r="18" fill="${C.bg0}" stroke="${C.red}" stroke-width="2.5"/><line x1="${x2 - 11}" y1="${y + 11}" x2="${x2 + 11}" y2="${y - 11}" stroke="${C.red}" stroke-width="2.5"/>`;
  };
  parts.push(probe(cx - 120, 200, 160, "internet", 0.4));
  parts.push(probe(cx + 120, 1000, 160, "your keys", 1.6));
  return svg(w, h, `${flatGrid(w, h)}\n${parts.join("\n")}`);
}

/** What each diagram says, for screen readers and for anyone who has images off. */
export const LABELS: Record<string, string> = {
  hero: "swarm-it: single or multi-agent sandboxed swarms for task execution.",
  overview: "Task, then plan (one agent or several), then run in a sandbox, then check with tests and blind review, then a branch ready to merge.",
  pipeline: "A run: the task becomes an objective with checks, code decides one agent or a swarm, workers run in sandboxes, their changes merge, checks run and blind reviewers judge, and failures go back for a fix round.",
  decide: "Swarm or not: a dependency chain runs as one agent, independent parts run as a swarm, writers that touch the same files run in separate waves.",
  sandbox: "The sandbox: each agent command runs in a fresh container with no network, a read-only root and no host secrets; only the patch comes out.",
};

const MAKERS: Record<string, () => string> = { hero, overview, pipeline, decide, sandbox };

/** Give a diagram a title and role so assistive tech reads it as one image with a description. */
export function labelled(name: string): string {
  const id = `${name}-title`;
  return MAKERS[name]().replace(/^<svg /, `<svg role="img" aria-labelledby="${id}" `).replace(/(<svg[^>]*>)/, `$1\n<title id="${id}">${LABELS[name]}</title>`);
}

/**
 * A still version for people who ask for reduced motion: every animation is removed and each animated
 * attribute is set to a value from the middle of its cycle, where the diagram is fully drawn. Moving
 * packets are dropped.
 */
export function still(svgText: string): string {
  const noPackets = svgText.replace(/<circle[^>]*>(?:(?!<\/circle>)[\s\S])*?<animateMotion[\s\S]*?<\/circle>/g, "");
  let out = "";
  let lastOpen = -1;
  const re = /<animate(?:Motion)?\b[^>]*\/>|<[A-Za-z][^<>]*>/g;
  let pos = 0;
  for (const m of noPackets.matchAll(re)) {
    out += noPackets.slice(pos, m.index);
    pos = m.index! + m[0].length;
    const tag = m[0];
    if (tag.startsWith("<animate")) {
      const attr = /attributeName="([^"]+)"/.exec(tag)?.[1];
      const values = /values="([^"]+)"/.exec(tag)?.[1]?.split(";");
      if (attr && values && lastOpen >= 0) {
        const value = values[Math.floor(values.length / 2)].trim();
        const openEnd = out.indexOf(">", lastOpen);
        let open = out.slice(lastOpen, openEnd);
        const has = new RegExp(`\\s${attr}="[^"]*"`);
        open = has.test(open) ? open.replace(has, ` ${attr}="${value}"`) : `${open} ${attr}="${value}"`;
        out = out.slice(0, lastOpen) + open + out.slice(openEnd);
      }
      continue;
    }
    if (!tag.endsWith("/>") && !tag.startsWith("</")) lastOpen = out.length;
    out += tag;
  }
  return out + noPackets.slice(pos);
}

function main(): void {
  mkdirSync(OUT, { recursive: true });
  const files: Record<string, string> = {};
  for (const name of Object.keys(MAKERS)) {
    const full = labelled(name);
    files[`${name}.svg`] = full;
    files[`${name}-still.svg`] = still(full);
  }
  for (const [name, content] of Object.entries(files)) writeFileSync(join(OUT, name), content);
  // The replay page ships in the package (assets/) and is published with the docs (docs/demo/).
  mkdirSync(join(ROOT, "docs", "demo"), { recursive: true });
  copyFileSync(join(ROOT, "assets", "replay.html"), join(ROOT, "docs", "demo", "index.html"));
  process.stdout.write(`wrote ${Object.keys(files).join(", ")} and docs/demo/index.html\n`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();

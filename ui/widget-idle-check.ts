/**
 * Do the instruments stop when nothing is happening?
 *
 * Open http://localhost:5273/widget-idle-check.html, keep the tab in front, and
 * read the console.
 *
 * HOST, TOP PROCESSES and UPLINK each ran a frame loop for as long as they were
 * mounted, which kept an idle window drawing at 60fps. Nothing on screen says
 * so, so this counts: animation frames, canvas draws and SVG writes while
 * nothing changes. All three must be **zero**, not low.
 *
 * The other half is that a canvas which no longer redraws by itself must still
 * notice everything that makes it wrong, so each of those is checked too.
 */
import "./src/styles/signal-room.css";
import { createElement } from "react";
import { createRoot } from "react-dom/client";

import { HostStatus } from "./src/components/widgets/HostStatus";
import { TopProcesses } from "./src/components/widgets/TopProcesses";
import { Uplink } from "./src/components/widgets/Uplink";

declare global {
  interface Window {
    __frames: number;
  }
}

let failures = 0;
const check = (what: string, ok: boolean, detail: string) => {
  if (ok) console.log(`%c PASS %c ${what} — ${detail}`, "background:#2b7;color:#000", "");
  else {
    failures += 1;
    console.error(`FAIL  ${what} — ${detail}`);
  }
};

const answers: Record<string, unknown> = {
  metrics_processes: [
    { pid: 1, name: "node", cpuPercent: 210, memoryPercent: 4 },
    { pid: 2, name: "node", cpuPercent: 60, memoryPercent: 30 },
    { pid: 3, name: "postgres", cpuPercent: 20, memoryPercent: 12 },
  ],
  host_uplink: { city: "Singapore", country: "SG", lat: 1.35, long: 103.82 },
};
const realFetch = window.fetch.bind(window);
window.fetch = async (input, init) => {
  const cmd = String(input).split("/api/invoke/")[1];
  return cmd ? new Response(JSON.stringify(answers[cmd] ?? null)) : realFetch(input, init);
};

// Every draw of either canvas starts by clearing it.
const draws = new Map<HTMLCanvasElement, number>();
const clear = CanvasRenderingContext2D.prototype.clearRect;
CanvasRenderingContext2D.prototype.clearRect = function (...args) {
  const c = this.canvas as HTMLCanvasElement;
  draws.set(c, (draws.get(c) ?? 0) + 1);
  return clear.apply(this, args);
};
let svg = 0;
new MutationObserver((records) => {
  svg += records.filter((r) => (r.target as Element).closest("svg")).length;
}).observe(document.body, { subtree: true, attributes: true });

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const TARGET = {};
const SETTLED = 1500; // past every transition, the globe's included

function mount() {
  const box = document.createElement("div");
  box.style.cssText = "width:244px;display:flex;flex-direction:column";
  document.body.append(box);
  const root = createRoot(box);
  const show = (cpu: number[], now: number) =>
    root.render([
      createElement(HostStatus, {
        key: "host",
        sample: {
          cpuPercent: now,
          memoryUsedBytes: 12e9,
          memoryTotalBytes: 32e9,
          hostname: "devbox",
          uptimeSeconds: 9000,
          netRxBps: 1000,
          netTxBps: 1000,
        },
        cpuHistory: cpu,
        ramHistory: cpu.map(() => 40),
        netPeak: 4000,
      }),
      createElement(TopProcesses, {
        key: "processes",
        target: TARGET,
        hostname: "devbox",
        cpuPercent: now,
        memoryPercent: 40,
        cores: 8,
      }),
      createElement(Uplink, { key: "uplink", target: TARGET }),
    ]);
  const canvases = () => {
    const [chart, ring] = box.querySelectorAll("canvas");
    if (!chart || !ring) throw new Error("a widget rendered no canvas");
    return { chart, ring };
  };
  return { box, show, canvases, end: () => (root.unmount(), box.remove()) };
}

/** What happened while `during` ran and for `ms` after it. */
async function watch(ms: number, during: () => void = () => {}) {
  const { chart, ring } = ui.canvases();
  const before = [window.__frames, draws.get(chart) ?? 0, draws.get(ring) ?? 0, svg] as const;
  during();
  await sleep(ms);
  const n = {
    frames: window.__frames - before[0],
    chart: (draws.get(chart) ?? 0) - before[1],
    ring: (draws.get(ring) ?? 0) - before[2],
    svg: svg - before[3],
  };
  return { ...n, still: n.frames + n.chart + n.ring + n.svg === 0, text: JSON.stringify(n) };
}

const A = Array.from({ length: 30 }, (_, i) => 20 + (i % 7) * 5);
const B = [...A.slice(1), 90];
const C = [...B.slice(1), 10];

const ui = mount();
ui.show(A, 30);
await sleep(SETTLED);
if (document.hidden) console.error("This tab is hidden, so no frames run and nothing below means anything.");

const idle = await watch(1000);
check("nothing runs while nothing changes", idle.still, `in 1s: ${idle.text}`);

const same = await watch(600, () => ui.show([...A], 30));
check("an identical sample draws nothing", same.still, same.text);

const sample = await watch(SETTLED, () => ui.show(B, 90));
check("a new sample eases both canvases", sample.chart > 1 && sample.ring > 1, sample.text);
const after = await watch(1000);
check("and the transition ends by itself", after.still, `in 1s: ${after.text}`);

// The eased picture has to land *on* the reading, not near it. A canvas that was
// never anywhere else is the reference.
const pictures = () => {
  const { chart, ring } = ui.canvases();
  return [chart.toDataURL(), ring.toDataURL()] as const;
};
async function matchesFresh(what: string, cpu: number[], now: number) {
  const fresh = mount();
  fresh.show(cpu, now);
  await sleep(SETTLED);
  const { chart, ring } = fresh.canvases();
  const [c, r] = pictures();
  check(what, c === chart.toDataURL() && r === ring.toDataURL(), "compared with a fresh mount");
  fresh.end();
  await sleep(200); // motion spends a frame on the unmount
}
await matchesFresh("it settles exactly on the sample", B, 90);

const cpuRing = pictures()[1];
const press = (label: string) =>
  [...ui.box.querySelectorAll("button")].find((b) => b.textContent === label)?.click();
const toggled = await watch(SETTLED, () => press("mem"));
check("the metric toggle redraws the ring", toggled.ring > 0 && pictures()[1] !== cpuRing, toggled.text);
press("cpu");
await sleep(SETTLED);

const root = document.documentElement;
const themed = await watch(300, () => {
  root.style.setProperty("--text", "#00ff00");
  window.dispatchEvent(new Event("rmux-theme"));
});
check("a theme change repaints both, once", themed.chart === 1 && themed.ring === 1, themed.text);
root.style.removeProperty("--text");
window.dispatchEvent(new Event("rmux-theme"));

const resized = await watch(300, () => (ui.box.style.width = "320px"));
const wide = ui.canvases();
check(
  "a resize repaints at the new size",
  resized.chart > 0 && wide.chart.width === 640 && wide.ring.width === 640,
  `${resized.text} → ${wide.chart.width}px, ${wide.ring.width}px`,
);
ui.box.style.width = "244px";
await sleep(300);

// Only the page's own view of visibility can be faked from in here.
const setHidden = (hidden: boolean) => {
  Object.defineProperty(document, "hidden", { configurable: true, value: hidden });
  Object.defineProperty(document, "visibilityState", { configurable: true, value: hidden ? "hidden" : "visible" });
  document.dispatchEvent(new Event("visibilitychange"));
};
setHidden(true);
const hidden = await watch(600, () => ui.show(C, 10));
check("new data behind another window draws nothing", hidden.chart + hidden.ring + hidden.frames === 0, hidden.text);
const shown = await watch(600, () => setHidden(false));
check("coming back draws it at once", shown.chart === 1 && shown.ring === 1, shown.text);
await matchesFresh("and it is the newest sample", C, 10);

const media = window.matchMedia.bind(window);
window.matchMedia = (q) => (q.includes("reduced-motion") ? ({ matches: true } as MediaQueryList) : media(q));
const reduced = await watch(600, () => ui.show(B, 90));
check("reduced motion jumps straight there", reduced.chart === 1 && reduced.ring === 1 && reduced.frames === 0, reduced.text);

console.log(
  failures === 0 ? "%c ALL PASS %c the instruments are still when nothing changes" : `%c ${failures} FAILED %c`,
  failures === 0 ? "background:#2b7;color:#000" : "background:#e63b2e;color:#fff",
  "",
);

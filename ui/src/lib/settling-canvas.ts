/**
 * A canvas that draws when something changed, and is otherwise completely still.
 *
 * The host chart and the process ring each ran `requestAnimationFrame` for as
 * long as they were mounted, repainting ~30 times a second to ease toward
 * samples that arrive every couple of seconds — so an idle window never went
 * idle. Here a change in `key` buys one short transition and then no frame is
 * scheduled at all until the next change.
 *
 * Nothing redraws by itself any more, so everything that can make the pixels
 * wrong has to ask: new data (`key`), size, theme, a web font landing after the
 * first paint, and the window coming back.
 */

import { useEffect, useRef, type RefObject } from "react";

/** Long enough to read as movement, a small part of the 2s between samples. */
const SETTLE_MS = 300;
/** ~30fps. Nothing here moves fast enough to need more. */
const FRAME_MS = 30;

/**
 * Draw one frame. `w` and `h` are in backing pixels, 2× the CSS box.
 *
 * `step` is the share of the *remaining* distance to cover in this frame, so a
 * caller eases with `shown += (target - shown) * step` and keeps no start value
 * or clock. 0 repaints what is shown; the last frame is always 1, which lands
 * exactly on the target.
 */
export type DrawFrame = (g: CanvasRenderingContext2D, w: number, h: number, step: number) => void;

/** @param key  Everything the drawing depends on. Equal keys draw nothing. */
export function useSettlingCanvas(
  canvas: RefObject<HTMLCanvasElement | null>,
  key: string,
  draw: DrawFrame,
): void {
  const latest = useRef(draw);
  latest.current = draw;
  const settle = useRef<() => void>(() => {});

  useEffect(() => {
    const el = canvas.current;
    if (!el) return;

    let raf = 0;
    let started = 0;
    let last = 0;
    let covered = 0;

    const paint = (step: number) => {
      const w = el.clientWidth * 2;
      const h = el.clientHeight * 2;
      const g = el.getContext("2d");
      // No size means not laid out. The observer calls back when it has one.
      if (!g || w === 0 || h === 0) return;
      if (el.width !== w || el.height !== h) {
        el.width = w;
        el.height = h;
      }
      latest.current(g, w, h, step);
    };

    const finish = () => {
      cancelAnimationFrame(raf);
      raf = 0;
      paint(1);
    };

    const frame = (now: number) => {
      const t = (now - started) / SETTLE_MS;
      if (t >= 1) return finish();
      raf = requestAnimationFrame(frame);
      if (now - last < FRAME_MS) return;
      last = now;
      const eased = 1 - (1 - Math.max(0, t)) ** 3;
      paint((eased - covered) / (1 - covered));
      covered = eased;
    };

    settle.current = () => {
      // Hidden: `onVisibility` draws the newest state when there is someone to
      // see it, rather than replaying a transition they missed.
      if (document.hidden) return;
      if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return finish();
      // Restarted from wherever the last one got to, never queued behind it.
      started = performance.now();
      covered = 0;
      if (!raf) raf = requestAnimationFrame(frame);
    };

    /** Same state, new pixels. Mid-transition it must not skip to the end. */
    const repaint = () => paint(raf ? 0 : 1);
    const onVisibility = () => {
      if (!document.hidden) finish();
    };

    const size = new ResizeObserver(repaint);
    size.observe(el);
    window.addEventListener("rmux-theme", repaint);
    document.fonts.addEventListener("loadingdone", repaint);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      cancelAnimationFrame(raf);
      size.disconnect();
      window.removeEventListener("rmux-theme", repaint);
      document.fonts.removeEventListener("loadingdone", repaint);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [canvas]);

  // After the effect above, so the first key finds a live `settle`.
  useEffect(() => settle.current(), [key]);
}

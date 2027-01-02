/**
 * `node --experimental-strip-types ui/terminal-output-check.ts`
 *
 * A burst bigger than xterm's own write limit arrives whole
 * (`src/lib/terminal-output.ts`). Run against the real xterm, which needs no DOM
 * until it is opened: a stand-in would only prove the limit we believe it has.
 * The first check is that the limit is still there, without which the rest
 * would pass for no reason.
 */
import xterm from "@xterm/xterm";
import { outputWriter } from "./src/lib/terminal-output.ts";

let failures = 0;
function check(what: string, ok: boolean) {
  console.log(`${ok ? "PASS" : "FAIL"}  ${what}`);
  if (!ok) failures += 1;
}

const CHUNK = 64 * 1024;
const MB = 1024 * 1024;
const COUNT = (72 * MB) / CHUNK;
const fresh = () => new xterm.Terminal({ cols: 80, rows: 24, scrollback: 1000 });

/** One line that says which chunk it is, padded with NULs, which a terminal
 *  skips quickly — the check is about order and loss, not parsing speed. */
function chunk(i: number): Uint8Array {
  const bytes = new Uint8Array(CHUNK);
  bytes.set(new TextEncoder().encode(`chunk ${i}\r\n`));
  return bytes;
}

{
  const term = fresh();
  let threw = false;
  try {
    for (let i = 0; i < COUNT; i += 1) term.write(chunk(i));
  } catch {
    threw = true;
  }
  check("xterm on its own still discards a 72 MB burst", threw);
  term.dispose();
}

{
  const term = fresh();
  let pending = 0;
  let most = 0;
  const write = outputWriter({
    write(data, done) {
      pending += data.length;
      most = Math.max(most, pending);
      term.write(data, () => {
        pending -= data.length;
        done?.();
      });
    },
  });
  const order: number[] = [];
  await new Promise<void>((resolve) => {
    for (let i = 0; i < COUNT; i += 1) {
      write(chunk(i), () => {
        order.push(i);
        if (i === COUNT - 1) resolve();
      });
    }
  });
  check("every chunk of the same burst is parsed", order.length === COUNT);
  check("in the order it arrived", order.every((v, i) => v === i));
  check("with little of it inside xterm at a time", most <= 8 * MB + CHUNK);

  const buffer = term.buffer.active;
  const last = buffer.baseY + buffer.cursorY - 1;
  let intact = true;
  for (let k = 0; k < 1000; k += 1) {
    if (buffer.getLine(last - k)?.translateToString(true) !== `chunk ${COUNT - 1 - k}`) intact = false;
  }
  check("the last 1000 lines on screen and in scrollback are unbroken", intact);

  let after = false;
  await new Promise<void>((resolve) => write(chunk(COUNT), () => ((after = true), resolve())));
  check("output after the burst still goes through", after);
  term.dispose();
}

{
  const calls: number[] = [];
  const write = outputWriter({ write: (data) => void calls.push(data.length) });
  write(new Uint8Array(3));
  check("ordinary output goes straight to xterm", calls.length === 1 && calls[0] === 3);
}

console.log(failures ? `\n${failures} FAILED` : "\nall passed");
if (failures) (globalThis as { process?: { exitCode?: number } }).process!.exitCode = 1;

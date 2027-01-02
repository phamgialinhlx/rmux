import type { Terminal as Xterm } from "@xterm/xterm";

/**
 * Hand output to xterm no faster than it can parse it.
 *
 * xterm queues what it has not parsed yet, and **past 50 MB it throws the next
 * write away** ("write data discarded, use flow control"). Output arrives in
 * batches (`crates/rmux-app/src/output_batch.rs`), which is fast enough to get
 * there: `cat` of a 150 MB file did. The throw also lands inside Tauri's
 * `Channel`, which then never counts that message as delivered — so every later
 * one waits behind it and the pane stays frozen until it is reattached.
 *
 * So only `AHEAD` bytes are ever unparsed inside xterm; the rest waits here, in
 * order. Ordinary output never gets near that and goes straight through.
 */
const AHEAD = 8 * 1024 * 1024;

type Queued = { bytes: Uint8Array; parsed: (() => void) | undefined };

/** @param parsed runs once these bytes have been parsed — `Terminal.write`'s own callback. */
export type WriteOutput = (bytes: Uint8Array, parsed?: () => void) => void;

export function outputWriter(xterm: Pick<Xterm, "write">): WriteOutput {
  let unparsed = 0;
  let waiting: Queued[] = [];
  /** First entry of `waiting` still to go; shifting a long array per chunk is quadratic. */
  let next = 0;

  const send = ({ bytes, parsed }: Queued) => {
    unparsed += bytes.length;
    xterm.write(bytes, () => {
      unparsed -= bytes.length;
      parsed?.();
      drain();
    });
  };

  const drain = () => {
    while (next < waiting.length && unparsed < AHEAD) {
      const entry = waiting[next]!;
      // Let go of the bytes now, not when the whole queue has drained.
      waiting[next++] = { bytes: EMPTY, parsed: undefined };
      send(entry);
    }
    if (next === waiting.length) {
      waiting = [];
      next = 0;
    }
  };

  return (bytes, parsed) => {
    const entry = { bytes, parsed };
    if (next < waiting.length || unparsed >= AHEAD) waiting.push(entry);
    else send(entry);
  };
}

const EMPTY = new Uint8Array(0);

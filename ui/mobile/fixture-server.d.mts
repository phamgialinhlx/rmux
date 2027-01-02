import type { Plugin } from "vite";
/** The dev-only fake rmux-web; see `fixture-server.mjs`. */
export function rmuxFixture(extra?: FixtureAnswers): Plugin;
export type FixtureAnswers = Record<
  string,
  (args: any, broadcast: (event: string, payload: unknown) => void) => unknown
>;
export const SESSIONS: readonly { id: string; kind: string; name: string; status: string | null }[];

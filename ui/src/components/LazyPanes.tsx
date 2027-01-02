import { Suspense, lazy } from "react";

import { PanelLoader } from "./PanelLoader";

/**
 * The files and git panes, with the editor behind them loaded on first use.
 *
 * Both are built on Monaco, which is two thirds of the app's JavaScript. Loaded
 * with the app it sits in memory for everyone, including a window that only ever
 * shows terminals. So import these panes from **here**: one static import of
 * `FilesPane`, `GitPane`, `CodeEditor` or `lib/monaco` from anything in the
 * startup path brings all of it back. `ui/startup-imports-check.mjs` refuses one.
 */
const Files = lazy(() => import("./FilesPane").then((m) => ({ default: m.FilesPane })));
const Git = lazy(() => import("./GitPane").then((m) => ({ default: m.GitPane })));

export function FilesPane({ projectId }: { projectId: string }) {
  return (
    <Suspense fallback={<PanelLoader phase="OPENING FILES" />}>
      <Files projectId={projectId} />
    </Suspense>
  );
}

export function GitPane({ projectId }: { projectId: string }) {
  return (
    <Suspense fallback={<PanelLoader phase="OPENING GIT" />}>
      <Git projectId={projectId} />
    </Suspense>
  );
}

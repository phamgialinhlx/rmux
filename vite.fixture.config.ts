import { defineConfig, mergeConfig } from "vite";

import base from "./vite.config";
import { desktopAnswers } from "./ui/mobile/fixture-desktop.mjs";
import { rmuxFixture } from "./ui/mobile/fixture-server.mjs";

/*
 * The desktop UI in a plain browser, against the fake rmux-web the mobile bundle
 * already uses (`ui/mobile/fixture-server.mjs`) — for design work only. No host,
 * no Claude, and nothing sent anywhere. Never used by a build.
 *
 * Not 5273: that origin holds the real dev app's localStorage, and the fixture's
 * seeded workspace must not end up in it. Settings is a separate window in the
 * app; here it is http://localhost:5276/?window=settings.
 */
export default mergeConfig(
  base,
  defineConfig({
    plugins: [rmuxFixture(desktopAnswers())],
    server: { port: 5276, strictPort: true },
  }),
);

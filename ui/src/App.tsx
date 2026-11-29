import { useEffect } from "react";

import { Workbench } from "./screens/Workbench";
import { SshPrompt } from "./components/SshPrompt";
import { SshKeyOffer } from "./components/SshKeyOffer";
import { hasBackend } from "./lib/api";
import { startControlBridge } from "./lib/control";
import { startNotifications } from "./lib/notify";

/**
 * **There is no login gate.**
 *
 * rmux is a working IDE with no account at all: terminals, files and Claude are a
 * direct SSH connection from this machine to the target. The app opens straight
 * into the workbench.
 */
export function App() {
  // rmux's backend face. Started here rather than lazily, because a client is
  // free to connect before the operator has touched anything — and it must find
  // the session list already mirrored rather than empty.
  useEffect(() => startControlBridge(), []);

  // Nothing acted on the status the rail already tracked, so a session that
  // finished while the operator was elsewhere sat idle until someone looked.
  useEffect(() => startNotifications(), []);

  return (
    <>
      <Workbench />
      {/* Mounted above everything: ssh can ask for a credential at any moment,
          including while working locally. */}
      {hasBackend() && <SshPrompt />}
      {hasBackend() && <SshKeyOffer />}
    </>
  );
}

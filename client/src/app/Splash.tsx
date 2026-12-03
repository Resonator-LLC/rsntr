// What shows before the session is known, and when the server cannot be
// reached.

import { WaveMark } from "../shared/icons";
import { inResonatorApp, serversLink } from "./appShell";
import type { SessionStore } from "./session";

export function Splash({ session }: { session: SessionStore }) {
  const unreachable = session.phase.value === "unreachable";
  return (
    <main class="app-splash">
      <WaveMark />
      {unreachable ? (
        <>
          <p class="notice notice-error" role="alert">
            The server could not be reached.
          </p>
          <button class="btn btn-primary" type="button" onClick={() => void session.start()}>
            Try again
          </button>
          {inResonatorApp() ? (
            <a class="btn" href={serversLink()}>
              Use another server
            </a>
          ) : null}
        </>
      ) : (
        <p role="status">Loading...</p>
      )}
    </main>
  );
}

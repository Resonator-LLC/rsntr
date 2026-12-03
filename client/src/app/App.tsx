// The application root: the splash, the sign-in screen, or the shell,
// by the phase of the session. It also binds what belongs to the whole
// window: the unsaved-work question, "?" and coming back to the front.

import { useEffect } from "preact/hooks";

import { AuthScreen } from "./auth/AuthScreen";
import { typingIn } from "./chrome/ShortcutsDialog";
import type { AppServices } from "./services";
import { Shell } from "./Shell";
import { Splash } from "./Splash";

export function App({ services }: { services: AppServices }) {
  const { session, shell } = services;
  const phase = session.phase.value;

  useEffect(() => {
    // Browsers show their own text; a handler that asks is all there is.
    const onBeforeUnload = (event: BeforeUnloadEvent): void => {
      if (session.hasUnsavedWork()) {
        event.preventDefault();
        event.returnValue = "";
      }
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    // "?" lists the keyboard shortcuts, unless it is typed into something.
    const onKey = (event: KeyboardEvent): void => {
      if (
        event.key === "?" &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey &&
        !event.defaultPrevented &&
        !typingIn(event.target) &&
        session.phase.value === "signedIn"
      ) {
        event.preventDefault();
        shell.shortcutsOpen.value = true;
      }
    };
    window.addEventListener("keydown", onKey);
    // Back from the background: reconnect now, not after the backoff.
    const onVisible = (): void => {
      if (document.visibilityState === "visible") {
        session.resumed();
      }
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("pageshow", onVisible);
    return () => {
      window.removeEventListener("beforeunload", onBeforeUnload);
      window.removeEventListener("keydown", onKey);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("pageshow", onVisible);
    };
  }, [session, shell]);

  if (phase === "signedIn") {
    // A new session starts the shell and its place afresh.
    return <Shell key={session.epoch.value} services={services} />;
  }
  if (phase === "signedOut") {
    return <AuthScreen store={session} />;
  }
  return <Splash session={session} />;
}

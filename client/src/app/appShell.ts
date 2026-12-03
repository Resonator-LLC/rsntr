// The Resonator apps (apps/ios, apps/android, apps/desktop) show either a
// node of their own or a server's web client (client mode). They name
// themselves in the user agent (`ResonatorApp/<version>`) and open
// `resonator:app/servers` links themselves: their screen where one
// chooses where Resonator runs.

const APP_USER_AGENT = /\bResonatorApp\/\S/;

/** The link to the app's choice of server, with `server` filled in. */
export function serversLink(server?: string): string {
  const base = "resonator:app/servers";
  return server === undefined ? base : `${base}?server=${encodeURIComponent(server)}`;
}

/** Whether this page is shown by a Resonator app. */
export function inResonatorApp(userAgent: string = globalThis.navigator?.userAgent ?? ""): boolean {
  return APP_USER_AGENT.test(userAgent);
}

/** Whether the page was opened to register (`?auth=register`, from the app). */
export function wantsRegister(href: string): boolean {
  try {
    return new URL(href).searchParams.get("auth") === "register";
  } catch {
    return false;
  }
}

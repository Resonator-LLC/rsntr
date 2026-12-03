// Whether this browser can take Web Push, and the iPhone case: there it
// works only for a web app that was added to the Home Screen (iOS 16.4 or
// later), so Safari in a tab has no `PushManager` at all.

export type PushSupport =
  /** Push can be switched on here. */
  | "ok"
  /** An iPhone or iPad browser tab: add the app to the Home Screen first. */
  | "install"
  /** Nothing to offer. */
  | "none";

export interface BrowserFacts {
  readonly userAgent: string;
  /** `navigator.maxTouchPoints`; an iPad says it is a Mac but has touch. */
  readonly maxTouchPoints: number;
  /** `navigator.standalone` (iOS) or `display-mode: standalone`. */
  readonly standalone: boolean;
  readonly hasServiceWorker: boolean;
  readonly hasPushManager: boolean;
  readonly hasNotification: boolean;
  /** Shown by a Resonator app (a WebView: no Web Push). */
  readonly inApp: boolean;
}

export function isIos(facts: Pick<BrowserFacts, "userAgent" | "maxTouchPoints">): boolean {
  return /\b(iPhone|iPad|iPod)\b/.test(facts.userAgent) || (/\bMacintosh\b/.test(facts.userAgent) && facts.maxTouchPoints > 1);
}

export function pushSupport(facts: BrowserFacts): PushSupport {
  if (facts.inApp) {
    return "none";
  }
  if (facts.hasServiceWorker && facts.hasPushManager && facts.hasNotification) {
    return "ok";
  }
  // Every browser on iOS is WebKit and can add to the Home Screen.
  if (isIos(facts) && !facts.standalone) {
    return "install";
  }
  return "none";
}

/** The facts of the browser this page runs in. */
export function browserFacts(inApp: boolean): BrowserFacts {
  const nav = typeof navigator === "undefined" ? undefined : navigator;
  const win = typeof window === "undefined" ? undefined : window;
  let standalone = (nav as { standalone?: boolean } | undefined)?.standalone === true;
  try {
    standalone = standalone || win?.matchMedia?.("(display-mode: standalone)").matches === true;
  } catch {
    // No matchMedia.
  }
  return {
    userAgent: nav?.userAgent ?? "",
    maxTouchPoints: nav?.maxTouchPoints ?? 0,
    standalone,
    hasServiceWorker: nav !== undefined && "serviceWorker" in nav,
    hasPushManager: win !== undefined && "PushManager" in win,
    hasNotification: win !== undefined && "Notification" in win,
    inApp,
  };
}

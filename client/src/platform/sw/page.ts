// The page's side of the service worker: registering it, and answering
// its messages (open a place after a tap on a notification; say whether
// the person is looking at a wave).
//
// Where it is registered:
// - Only in a built client. The Vite dev server has no `sw.js`.
// - Not in the Resonator apps (iOS, Android, desktop) and not on a device
//   node. A device has no Web Push, and its files come from the node on
//   the same machine, so a cache gains nothing and could keep an old
//   client after an app update. WKWebView has no service workers for the
//   node's loopback origin anyway. A worker left from before is removed.
// - A registration that fails is ignored: the client works without one.

import { OPEN_MESSAGE, WATCHING_MESSAGE } from "./handlers";

export const SERVICE_WORKER_URL = "/sw.js";

export interface RegisterFacts {
  /** A built client (`import.meta.env.PROD`). */
  readonly built: boolean;
  /** The browser has service workers here (a secure context). */
  readonly supported: boolean;
  /** Shown by a Resonator app. */
  readonly inApp: boolean;
  /** The server is a device node. */
  readonly device: boolean;
}

export type RegisterDecision = "register" | "remove" | "nothing";

export function registerDecision(facts: RegisterFacts): RegisterDecision {
  if (!facts.supported) {
    return "nothing";
  }
  if (facts.inApp || facts.device) {
    return "remove";
  }
  return facts.built ? "register" : "nothing";
}

/** The part of `navigator.serviceWorker` used here. */
export interface WorkerContainer {
  register(url: string, options?: RegistrationOptions): Promise<unknown>;
  getRegistrations(): Promise<readonly { unregister(): Promise<boolean> }[]>;
  addEventListener(type: "message", listener: (event: MessageEvent) => void): void;
  removeEventListener(type: "message", listener: (event: MessageEvent) => void): void;
}

/** `navigator.serviceWorker`, or null where there is none. */
export function browserWorkers(): WorkerContainer | null {
  return typeof navigator !== "undefined" && "serviceWorker" in navigator
    ? (navigator.serviceWorker as unknown as WorkerContainer)
    : null;
}

/** Registers or removes the worker; never rejects. */
export async function applyRegistration(container: WorkerContainer | null, facts: Omit<RegisterFacts, "supported">): Promise<RegisterDecision> {
  const decision = registerDecision({ ...facts, supported: container !== null });
  try {
    if (decision === "register") {
      // `updateViaCache: "none"`: the browser never takes `sw.js` or what
      // it imports from its HTTP cache when it looks for a new worker.
      await container?.register(SERVICE_WORKER_URL, { scope: "/", updateViaCache: "none" });
    } else if (decision === "remove") {
      for (const registration of (await container?.getRegistrations()) ?? []) {
        await registration.unregister();
      }
    }
  } catch {
    // Harmless: no worker, the client works as before.
  }
  return decision;
}

export interface WorkerMessages {
  /** Goes to a place named by a fragment (`#...`), in this page. */
  openFragment(fragment: string): void;
  /** Leaves for another path of this server. */
  openPath(url: string): void;
  /** Whether the person looks at this wave right now. */
  watching(waveId: string): boolean;
  /** The origin of the page. */
  readonly origin: string;
}

/** Answers one message of the worker. Returns whether it was one. */
export function handleWorkerMessage(event: Pick<MessageEvent, "data" | "ports">, to: WorkerMessages): boolean {
  const data = event.data as { type?: unknown; url?: unknown; waveId?: unknown } | null;
  if (typeof data !== "object" || data === null) {
    return false;
  }
  if (data.type === OPEN_MESSAGE && typeof data.url === "string") {
    let url: URL;
    try {
      url = new URL(data.url, to.origin);
    } catch {
      return true;
    }
    if (url.origin !== to.origin) {
      return true;
    }
    if (url.pathname === "/" && url.search === "") {
      to.openFragment(url.hash);
    } else {
      to.openPath(url.pathname + url.search + url.hash);
    }
    return true;
  }
  if (data.type === WATCHING_MESSAGE && typeof data.waveId === "string") {
    event.ports[0]?.postMessage(to.watching(data.waveId));
    return true;
  }
  return false;
}

/** Listens to the worker's messages; returns how to stop. */
export function listenToWorker(container: WorkerContainer | null, to: WorkerMessages): () => void {
  if (container === null) {
    return () => {};
  }
  const listener = (event: MessageEvent): void => {
    handleWorkerMessage(event, to);
  };
  container.addEventListener("message", listener);
  return () => container.removeEventListener("message", listener);
}

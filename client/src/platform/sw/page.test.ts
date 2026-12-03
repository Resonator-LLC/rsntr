import { describe, expect, it } from "vitest";

import { OPEN_MESSAGE, WATCHING_MESSAGE } from "./handlers";
import {
  SERVICE_WORKER_URL,
  type WorkerContainer,
  type WorkerMessages,
  applyRegistration,
  handleWorkerMessage,
  listenToWorker,
  registerDecision,
} from "./page";

function container(options: { failing?: boolean; existing?: number } = {}) {
  const calls: string[] = [];
  const listeners = new Set<(event: MessageEvent) => void>();
  const fake: WorkerContainer = {
    register: async (url, registration) => {
      calls.push(`register ${url} ${registration?.scope} ${registration?.updateViaCache}`);
      if (options.failing === true) {
        throw new Error("SecurityError");
      }
    },
    getRegistrations: async () =>
      Array.from({ length: options.existing ?? 0 }, (_, i) => ({
        unregister: async () => {
          calls.push(`unregister ${i}`);
          return true;
        },
      })),
    addEventListener: (_type, listener) => listeners.add(listener),
    removeEventListener: (_type, listener) => listeners.delete(listener),
  };
  return { fake, calls, listeners };
}

describe("registerDecision", () => {
  const facts = { built: true, supported: true, inApp: false, device: false };

  it("registers in a built client on a server, in a browser", () => {
    expect(registerDecision(facts)).toBe("register");
  });

  it("does nothing on the dev server or without service workers", () => {
    expect(registerDecision({ ...facts, built: false })).toBe("nothing");
    expect(registerDecision({ ...facts, supported: false })).toBe("nothing");
    expect(registerDecision({ ...facts, supported: false, device: true })).toBe("nothing");
  });

  it("removes a worker in the apps and on a device node", () => {
    expect(registerDecision({ ...facts, inApp: true })).toBe("remove");
    expect(registerDecision({ ...facts, device: true })).toBe("remove");
    expect(registerDecision({ ...facts, built: false, device: true })).toBe("remove");
  });
});

describe("applyRegistration", () => {
  it("registers the worker at the root, never from the HTTP cache", async () => {
    const { fake, calls } = container();
    expect(await applyRegistration(fake, { built: true, inApp: false, device: false })).toBe("register");
    expect(calls).toEqual([`register ${SERVICE_WORKER_URL} / none`]);
  });

  it("is harmless when the registration fails or there is no container", async () => {
    const { fake, calls } = container({ failing: true });
    await expect(applyRegistration(fake, { built: true, inApp: false, device: false })).resolves.toBe("register");
    expect(calls).toHaveLength(1);
    await expect(applyRegistration(null, { built: true, inApp: false, device: false })).resolves.toBe("nothing");
  });

  it("removes what was registered before on a device", async () => {
    const { fake, calls } = container({ existing: 2 });
    expect(await applyRegistration(fake, { built: true, inApp: false, device: true })).toBe("remove");
    expect(calls).toEqual(["unregister 0", "unregister 1"]);
  });
});

describe("messages of the worker", () => {
  function target(watched: string | null = null) {
    const done: string[] = [];
    const to: WorkerMessages = {
      origin: "https://example.com",
      openFragment: (fragment) => done.push(`fragment ${fragment}`),
      openPath: (url) => done.push(`path ${url}`),
      watching: (waveId) => waveId === watched,
    };
    return { to, done };
  }

  it("opens a place of the app by its fragment", () => {
    const { to, done } = target();
    expect(handleWorkerMessage({ data: { type: OPEN_MESSAGE, url: "/#example.com/w+abc/~/conv+root/b+x1" }, ports: [] }, to)).toBe(true);
    expect(handleWorkerMessage({ data: { type: OPEN_MESSAGE, url: "/" }, ports: [] }, to)).toBe(true);
    expect(done).toEqual(["fragment #example.com/w+abc/~/conv+root/b+x1", "fragment "]);
  });

  it("leaves for another path of the server, never for another origin", () => {
    const { to, done } = target();
    handleWorkerMessage({ data: { type: OPEN_MESSAGE, url: "/planator/#wave=x" }, ports: [] }, to);
    handleWorkerMessage({ data: { type: OPEN_MESSAGE, url: "https://evil.example/" }, ports: [] }, to);
    handleWorkerMessage({ data: { type: OPEN_MESSAGE, url: "//evil.example/" }, ports: [] }, to);
    expect(done).toEqual(["path /planator/#wave=x"]);
  });

  it("says whether the person looks at a wave", () => {
    const { to } = target("example.com/w+abc");
    const answers: unknown[] = [];
    const port = { postMessage: (value: unknown) => answers.push(value) } as unknown as MessagePort;
    handleWorkerMessage({ data: { type: WATCHING_MESSAGE, waveId: "example.com/w+abc" }, ports: [port] }, to);
    handleWorkerMessage({ data: { type: WATCHING_MESSAGE, waveId: "example.com/w+other" }, ports: [port] }, to);
    expect(answers).toEqual([true, false]);
  });

  it("ignores anything else", () => {
    const { to, done } = target();
    expect(handleWorkerMessage({ data: null, ports: [] }, to)).toBe(false);
    expect(handleWorkerMessage({ data: { type: "other" }, ports: [] }, to)).toBe(false);
    expect(handleWorkerMessage({ data: "text", ports: [] }, to)).toBe(false);
    expect(done).toEqual([]);
  });

  it("listens until stopped", () => {
    const { fake, listeners } = container();
    const { to, done } = target();
    const stop = listenToWorker(fake, to);
    for (const listener of listeners) {
      listener({ data: { type: OPEN_MESSAGE, url: "/#settings" }, ports: [] } as unknown as MessageEvent);
    }
    expect(done).toEqual(["fragment #settings"]);
    stop();
    expect(listeners.size).toBe(0);
    expect(listenToWorker(null, to)).toBeTypeOf("function");
  });
});

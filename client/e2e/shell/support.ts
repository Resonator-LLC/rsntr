// Starts the Vite dev server on an ephemeral port of 127.0.0.1 for the
// shell harness (e2e/shell/harness/), proxying the API to a test server.

import { createServer, type ViteDevServer } from "vite";

export interface ShellHarness {
  /** The page of the harness: the app with the Probe projection. */
  readonly url: string;
  close(): Promise<void>;
}

/** `backendUrl`: the resonator server (`TestServers.backendUrl`). */
export async function startShellHarness(backendUrl: string): Promise<ShellHarness> {
  // vite.config.ts reads the backend from the environment when loaded.
  const before = process.env.RESONATOR_BACKEND;
  process.env.RESONATOR_BACKEND = backendUrl;
  let server: ViteDevServer;
  try {
    server = await createServer({
      configFile: new URL("../../vite.config.ts", import.meta.url).pathname,
      root: new URL("../..", import.meta.url).pathname,
      server: { host: "127.0.0.1", port: 0, strictPort: false, hmr: false },
      // Sockets cut off when a test ends are not news.
      logLevel: "silent",
    });
  } finally {
    if (before === undefined) {
      delete process.env.RESONATOR_BACKEND;
    } else {
      process.env.RESONATOR_BACKEND = before;
    }
  }
  await server.listen();
  const address = server.httpServer?.address();
  if (address === null || address === undefined || typeof address === "string") {
    throw new Error("vite did not listen");
  }
  return {
    url: `http://127.0.0.1:${address.port}/e2e/shell/harness/index.html`,
    close: () => server.close(),
  };
}

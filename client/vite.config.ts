import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative, resolve } from "node:path";

import preact from "@preact/preset-vite";
import { type Plugin, build } from "vite";
import { defineConfig } from "vitest/config";

// The wave server the dev server and the preview proxy to.
const backend = process.env.RESONATOR_BACKEND ?? "http://127.0.0.1:9898";

// Every path of the server the client talks to; `/` itself is the client.
// The service worker never answers any of them (`src/platform/sw/logic.ts`,
// tested against this list).
export const API_PATHS = [
  "/auth",
  "/session",
  "/fetch",
  "/search",
  "/profile",
  "/directory",
  "/iniavatars",
  "/locale",
  "/attachment",
  "/thumbnail",
  "/attachmentsInfo",
  "/waveref",
  "/w+",
  "/healthz",
  "/contacts",
  "/person",
  "/waves/host-status",
  "/waves/continue",
  "/waves/delete",
  "/waves/move",
  "/waves/public",
  "/p/",
  "/robots.txt",
  "/sitemap.xml",
  "/llms.txt",
  "/reactions",
  "/ledger",
  "/push",
  "/calendar",
  "/files",
  "/dav",
  "/inbox",
  "/version",
];

const proxy: Record<string, object> = {
  "/socket": { target: backend, ws: true, changeOrigin: false },
};
for (const path of API_PATHS) {
  proxy[path] = { target: backend, changeOrigin: false };
}

// Extra host names the dev server answers to (e.g. a tailnet name),
// comma-separated; Vite blocks unknown Host headers otherwise.
const allowedHosts = process.env.RESONATOR_DEV_HOSTS?.split(",").filter((h) => h !== "") ?? [];

/** Every file under `dir`, as paths relative to `root` with forward slashes. */
function filesUnder(dir: string, root: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      found.push(...filesUnder(path, root));
    } else {
      found.push(relative(root, path).split("\\").join("/"));
    }
  }
  return found;
}

/**
 * Builds the page at the planner's old address (`planator/index.html`,
 * `src/legacy/`) into `dist/planator/index.html` and its script into
 * `dist/assets/planator-<hash>.js`. The node serves the page at
 * `/planator/`; it sends old links on to the client. A build of its own,
 * not a second page of the client's build: the two would share a chunk,
 * and this page would load most of the client's library to read one
 * fragment.
 */
async function buildLegacyPage(root: string, outDir: string): Promise<void> {
  await build({
    configFile: false,
    root,
    publicDir: false,
    logLevel: "warn",
    build: {
      outDir,
      emptyOutDir: false,
      target: "es2022",
      // As for the client: the server's CSP allows nothing inline.
      assetsInlineLimit: 0,
      modulePreload: { polyfill: false },
      rollupOptions: { input: { planator: resolve(root, "planator/index.html") } },
    },
  });
}

/**
 * After the client, two more builds, one after the other so that the
 * second sees the files of the first: the page at the planner's old
 * address (`buildLegacyPage`), then the service worker.
 *
 * Builds the service worker (`src/platform/sw/sw.ts`) into `dist/sw.js`
 * after the client: one classic script at the root, so its scope is the
 * whole client and it needs no module support. Its name has no hash; the
 * server sends it with `no-cache`. It is given the list of the build's
 * files to keep and a name for the build, so its bytes change whenever
 * the build does and browsers install the new one.
 */
function serviceWorker(): Plugin {
  let root = "";
  let outDir = "";
  let failed = false;
  return {
    name: "resonator:service-worker",
    apply: "build",
    configResolved(config) {
      root = config.root;
      outDir = resolve(config.root, config.build.outDir);
    },
    buildEnd(error) {
      failed = error !== undefined;
    },
    async closeBundle() {
      if (failed) {
        return;
      }
      await buildLegacyPage(root, outDir);
      const assets = filesUnder(join(outDir, "assets"), outDir)
        // The worker keeps the client's files. The script of the old
        // planner address is not one of them.
        .filter((file) => !file.endsWith(".map") && !file.startsWith("assets/planator-"))
        .sort();
      const hash = createHash("sha256");
      hash.update(readFileSync(join(outDir, "index.html")));
      hash.update(assets.join("\n"));
      await build({
        configFile: false,
        root,
        publicDir: false,
        logLevel: "warn",
        define: {
          __SW_VERSION__: JSON.stringify(hash.digest("hex").slice(0, 16)),
          __SW_PRECACHE__: JSON.stringify(["/", ...assets.map((file) => `/${file}`)]),
        },
        build: {
          outDir,
          emptyOutDir: false,
          target: "es2022",
          lib: {
            entry: "src/platform/sw/sw.ts",
            formats: ["iife"],
            name: "resonatorServiceWorker",
            fileName: () => "sw.js",
          },
        },
      });
    },
  };
}

export default defineConfig({
  plugins: [preact(), serviceWorker()],
  server: { host: "0.0.0.0", proxy, allowedHosts },
  preview: { host: "0.0.0.0", proxy },
  build: {
    target: "es2022",
    // The server's CSP is `default-src 'self'`: no inlined scripts or data: URLs.
    assetsInlineLimit: 0,
    modulePreload: { polyfill: false },
  },
  test: {
    include: ["src/**/*.test.ts", "src/**/*.test.tsx"],
    testTimeout: 120_000,
  },
});

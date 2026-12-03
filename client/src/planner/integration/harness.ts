// Runs the real `resonator` binary for the planner's integration tests, in
// the two ways the planner must work:
//
// - a server: accounts are registered and signed in with a password
// - a node in device mode (`--mode device`), as on a phone: one account with
//   no password and no registration, signed in with the loopback token the
//   node writes to `device.url`
//
// One process per call, on a free port of 127.0.0.1, with its data in a
// temporary directory, killed and removed by `stop()`.
//
// The binary is `target/debug/resonator` (`cargo build -p resonator`), or
// `target/release/resonator`, or `RESONATOR_BIN`. Without it the tests are
// skipped, or fail when `RESONATOR_INTEGRATION=require`.
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { WaveClient } from "../../client";
import { withCookieJar } from "../../net";

export const DOMAIN = "example.com";

const built = (profile: string) =>
  fileURLToPath(new URL(`../../../../target/${profile}/resonator`, import.meta.url));

export const BINARY =
  process.env.RESONATOR_BIN ??
  [built("debug"), built("release")].find(existsSync) ??
  built("debug");

export const BINARY_PRESENT = existsSync(BINARY);

if (!BINARY_PRESENT) {
  const message =
    `resonator binary not found at ${BINARY}: the planner's integration tests are skipped. ` +
    "Build it with `cargo build -p resonator` in the repository root.";
  if (process.env.RESONATOR_INTEGRATION === "require") throw new Error(message);
  console.warn(message);
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

export async function until(what: string, check: () => boolean | Promise<boolean>, ms = 10_000) {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

export class TestNode {
  private readonly clients: WaveClient[] = [];

  private constructor(
    readonly baseUrl: string,
    readonly mode: "server" | "device",
    private readonly child: ChildProcess,
    private readonly dir: string,
  ) {}

  static async start(mode: "server" | "device"): Promise<TestNode> {
    const dir = mkdtempSync(join(process.env.RESONATOR_TEST_TMP ?? tmpdir(), "resonator-planner-"));
    const port = await freePort();
    const env: NodeJS.ProcessEnv = {};
    // the tests must not pick up settings of the environment they run in
    for (const [key, value] of Object.entries(process.env))
      if (!key.startsWith("RESONATOR_")) env[key] = value;
    const child = spawn(
      BINARY,
      [
        "--domain",
        DOMAIN,
        "--listen",
        `127.0.0.1:${port}`,
        "--database-path",
        join(dir, "resonator.db"),
        "--register-max-per-hour",
        "0",
        "--login-max-failures",
        "0",
        ...(mode === "device" ? ["--mode", "device"] : []),
        "serve",
      ],
      { cwd: dir, env, stdio: ["ignore", "ignore", "pipe"] },
    );
    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-4000);
    });
    const node = new TestNode(`http://127.0.0.1:${port}`, mode, child, dir);
    try {
      await until(
        "the node to start",
        async () => {
          if (child.exitCode !== null)
            throw new Error(`resonator exited with ${child.exitCode}: ${stderr}`);
          try {
            return (await fetch(`${node.baseUrl}/healthz`)).ok;
          } catch {
            return false;
          }
        },
        20_000,
      );
    } catch (error) {
      await node.stop();
      throw error;
    }
    return node;
  }

  private client(jar: typeof fetch): WaveClient {
    const client = new WaveClient({
      baseUrl: this.baseUrl,
      fetch: jar,
      backoff: { initialMs: 50, maxMs: 500 },
    });
    this.clients.push(client);
    return client;
  }

  // A signed-in, connected client with a cookie jar of its own: one device
  // of `name`. On a server the account is registered on its first use. A
  // device node has one account whatever the name; every call is one more
  // session of it, signed in with the loopback token.
  async user(name: string): Promise<WaveClient> {
    const jar = withCookieJar(fetch);
    const client = this.client(jar);
    if (this.mode === "device") {
      // the node's own sign-in URL; it answers with the session cookie and
      // a redirect, which is not followed
      const url = readFileSync(join(this.dir, "device.url"), "utf8").trim();
      const response = await jar(url, { redirect: "manual" });
      if (response.status !== 303) throw new Error(`device sign-in answered ${response.status}`);
      const session = await client.start();
      if (session.address === null) throw new Error("the device token did not sign in");
    } else {
      const address = `${name}@${DOMAIN}`;
      await client.register(address, `password-${name}`).catch(() => {});
      await client.signIn(address, `password-${name}`);
    }
    await client.whenConnected();
    return client;
  }

  async stop(): Promise<void> {
    for (const client of this.clients) client.dispose();
    if (this.child.exitCode === null) {
      const exited = new Promise<void>((resolve) => this.child.once("exit", () => resolve()));
      this.child.kill("SIGTERM");
      const timer = setTimeout(() => this.child.kill("SIGKILL"), 5000);
      await exited;
      clearTimeout(timer);
    }
    rmSync(this.dir, { recursive: true, force: true });
  }
}

// The two secret addresses of an account, as Settings shows them: the
// calendar address (docs/reminders.md) and the inbox address
// (docs/inbox-address.md). Both have the same three routes:
// `GET`, `POST` and `DELETE /<kind>/address`.
//
// The server tells the address once, in the answer to `POST`, and keeps
// only a hash. So the store holds it for as long as the page shows it and
// no longer. It is never logged and never kept in storage.

import { type Signal, signal } from "@preact/signals";

import { type Requester, RequestError, answerObject, expectOk } from "../../platform/request";

export type AddressKind = "calendar" | "inbox";

/** Whether the account has an address, and since when. */
export interface AddressState {
  readonly exists: boolean;
  /** Milliseconds since 1970; null without an address. */
  readonly createdAt: number | null;
}

/** A new address: its path on the server, told once. */
export interface MadeAddress {
  readonly path: string;
  readonly createdAt: number;
}

export class AddressApi {
  constructor(
    private readonly request: Requester,
    readonly kind: AddressKind,
  ) {}

  /** `GET /<kind>/address`; null while the server has it off (404). */
  async state(): Promise<AddressState | null> {
    const answer = await this.request(`/${this.kind}/address`);
    if (answer.status === 404) {
      return null;
    }
    const body = answerObject(expectOk(answer));
    const createdAt = body["created_at"];
    return body["exists"] === true
      ? { exists: true, createdAt: typeof createdAt === "number" ? createdAt : null }
      : { exists: false, createdAt: null };
  }

  /** `POST /<kind>/address`: makes the address, or a new one in place of the old. */
  async make(): Promise<MadeAddress> {
    const answer = expectOk(await this.request(`/${this.kind}/address`, { method: "POST" }));
    const body = answerObject(answer);
    const path = body["path"];
    const createdAt = body["created_at"];
    // A path of this server, under the kind's own folder: nothing else is shown as an address.
    if (typeof path !== "string" || !path.startsWith(`/${this.kind}/`) || path.includes("\\")) {
      throw new RequestError(answer.status, "The server sent no address.");
    }
    return { path, createdAt: typeof createdAt === "number" ? createdAt : 0 };
  }

  /** `DELETE /<kind>/address`. An address that is gone already is fine. */
  async drop(): Promise<void> {
    const answer = await this.request(`/${this.kind}/address`, { method: "DELETE" });
    if (answer.status !== 404) {
      expectOk(answer);
    }
  }
}

export const ADDRESS_TEXT = {
  readFailed: "Could not read the address. Try again.",
  makeFailed: "Could not make the address. Try again.",
  dropFailed: "Could not drop the address. Try again.",
} as const;

export class AddressStore {
  /** `undefined`: not read yet. `null`: the server has this kind off. */
  readonly state: Signal<AddressState | null | undefined> = signal<AddressState | null | undefined>(undefined);
  /** The whole address just made, while the page shows it; null otherwise. */
  readonly fresh: Signal<string | null> = signal<string | null>(null);
  readonly busy: Signal<boolean> = signal(false);
  readonly problem: Signal<string | null> = signal<string | null>(null);
  private disposed = false;

  /** `origin` is where the client runs: the address is made from it and the server's path. */
  constructor(
    private readonly api: AddressApi,
    private readonly origin: () => string,
  ) {}

  get kind(): AddressKind {
    return this.api.kind;
  }

  /** Reads whether there is an address. */
  async load(): Promise<void> {
    await this.run(ADDRESS_TEXT.readFailed, async () => {
      const state = await this.api.state();
      if (!this.disposed) {
        this.state.value = state;
      }
    });
  }

  /** Makes the address, or a new one: the old one stops working at once. */
  async make(): Promise<void> {
    await this.run(ADDRESS_TEXT.makeFailed, async () => {
      const made = await this.api.make();
      if (this.disposed) {
        return;
      }
      this.state.value = { exists: true, createdAt: made.createdAt > 0 ? made.createdAt : null };
      this.fresh.value = new URL(made.path, this.origin()).href;
    });
  }

  /** Drops the address. */
  async drop(): Promise<void> {
    await this.run(ADDRESS_TEXT.dropFailed, async () => {
      await this.api.drop();
      if (this.disposed) {
        return;
      }
      this.fresh.value = null;
      this.state.value = { exists: false, createdAt: null };
    });
  }

  /** Stops showing the address just made. It cannot be shown again. */
  forget = (): void => {
    this.fresh.value = null;
  };

  /** The page is gone: the address is not kept. */
  dispose(): void {
    this.disposed = true;
    this.fresh.value = null;
  }

  private async run(failed: string, work: () => Promise<void>): Promise<void> {
    if (this.busy.peek()) {
      return;
    }
    this.busy.value = true;
    this.problem.value = null;
    try {
      await work();
    } catch (error) {
      if (!this.disposed) {
        // The server's own words for a refusal; never the address.
        this.problem.value = error instanceof RequestError && error.status === 403 ? "The server refused. Sign in again and retry." : failed;
      }
    } finally {
      this.busy.value = false;
    }
  }
}

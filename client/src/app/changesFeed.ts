// The changes feed: one long poll of `/search/changes` for the whole
// application, whichever projection or settings is shown.
//
// The server answers when the search index of the account changed, and
// lists the notices of finished messages (docs/notifications.md). The wave
// list searches again on a change, the planner reads its items again, and
// the notices go to the notifier.

import { type ReadonlySignal, type Signal, signal } from "@preact/signals";

import type { Unsubscribe } from "../util/events";
import { type FinishedNotice, parseNotices } from "./notifier";

/** Asks the server; `signal` ends the request early. */
export type ChangesRequest = (path: string, signal: AbortSignal) => Promise<{ ok: boolean; status: number; text: string }>;

/** The request of a browser page served by the wave server. */
export function browserChangesRequest(): ChangesRequest {
  return async (path, abort) => {
    const response = await fetch(path, { credentials: "same-origin", signal: abort });
    return { ok: response.ok, status: response.status, text: response.ok ? await response.text() : "" };
  };
}

export interface ChangesFeedOptions {
  /** Null: there is no feed (tests); nothing is ever told. */
  readonly request: ChangesRequest | null;
  /** Receives the notices an answer lists. */
  readonly onNotices?: (notices: FinishedNotice[]) => void;
  /** Waits between failed tries; the default is a timer. */
  readonly sleep?: (ms: number) => Promise<void>;
}

export class ChangesFeed {
  private readonly generationSignal: Signal<number> = signal(0);
  private readonly listeners = new Set<() => void>();
  private run = 0;
  private controller: AbortController | null = null;

  constructor(private readonly options: ChangesFeedOptions) {}

  /** Counts the changes heard since the page was loaded. */
  get generation(): ReadonlySignal<number> {
    return this.generationSignal;
  }

  /** Whether the poll runs. */
  get running(): boolean {
    return this.controller !== null;
  }

  /** Calls back after each change of the account's waves. */
  onChange = (listener: () => void): Unsubscribe => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  /** Starts the poll (signed in). Does nothing while it runs. */
  start(): void {
    if (this.controller !== null || this.options.request === null) {
      return;
    }
    void this.loop(++this.run, this.options.request);
  }

  /** Stops the poll (signed out). */
  stop(): void {
    this.run++;
    this.controller?.abort();
    this.controller = null;
  }

  private tell(): void {
    this.generationSignal.value++;
    for (const listener of [...this.listeners]) {
      try {
        listener();
      } catch (error) {
        console.error("changes: a listener failed", error);
      }
    }
  }

  private async loop(run: number, request: ChangesRequest): Promise<void> {
    const sleep = this.options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    let since: string | null = null;
    let failures = 0;
    while (run === this.run) {
      const controller = new AbortController();
      this.controller = controller;
      try {
        const query: string = since === null ? "" : `?since=${encodeURIComponent(since)}&timeout=30`;
        const response = await request(`/search/changes${query}`, controller.signal);
        if (run !== this.run) {
          return;
        }
        if (!response.ok) {
          throw new Error(`status ${response.status}`);
        }
        const body = JSON.parse(response.text) as { generation?: unknown; changed?: unknown; finished?: unknown };
        const generation: string | null = typeof body.generation === "string" ? body.generation : since;
        const notices = parseNotices(body.finished);
        if (notices.length > 0) {
          this.options.onNotices?.(notices);
        }
        if (since !== null && generation !== since) {
          this.tell();
        }
        if (generation === since && body.changed !== false) {
          throw new Error("no generation");
        }
        since = generation;
        failures = 0;
      } catch {
        if (run !== this.run) {
          return;
        }
        failures++;
        // Back off; the lists' own polls keep them fresh meanwhile.
        await sleep(Math.min(60_000, 2000 * 2 ** failures));
      }
    }
  }
}

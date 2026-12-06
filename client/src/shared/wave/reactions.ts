// Emoji reactions to messages. They are kept in a wavelet of their own
// beside the conversation (`react+<x>` for `conv+<x>`), one document per
// person (`by+<address>`) with an `<r b="<blip id>" e="<emoji>"/>` for each
// reaction, so that a reaction changes nothing of the conversation. The
// server writes that wavelet (`POST /reactions`); here it is only read.
// See docs/reactions.md.
//
// A reaction the user sets shows at once and is sent in the background:
// kept while the server cannot be reached, dropped with a notice when the
// server refuses it. Like unsent edits, what is not sent yet does not
// outlive the page.

import { type Signal, signal } from "@preact/signals";

import type { OpenWave } from "../../client";
import type { WaveletData } from "../../model/data";
import { DocView } from "../../model/doc";
import { WaveletId } from "../../model/id";
import type { OpBasedWavelet } from "../../model/wavelet";

export const REACT_WAVELET_PREFIX = "react+";
const CONVERSATION_PREFIX = "conv+";
const PERSON_DOC_PREFIX = "by+";

/** The reactions wavelet of a conversation; null for what is not one. */
export function reactWaveletId(conversation: WaveletId): WaveletId | null {
  if (!conversation.id.startsWith(CONVERSATION_PREFIX)) {
    return null;
  }
  return WaveletId.of(conversation.domain, REACT_WAVELET_PREFIX + conversation.id.slice(CONVERSATION_PREFIX.length));
}

export interface Reaction {
  readonly emoji: string;
  /** The addresses of those who reacted with it, sorted. */
  readonly by: readonly string[];
}

/** The reactions in a reactions wavelet by blip id, the emoji in the order of the data. */
export function readReactions(data: WaveletData): Map<string, Reaction[]> {
  const found = new Map<string, Map<string, Set<string>>>();
  const docs = data.documents().filter((doc) => doc.id.startsWith(PERSON_DOC_PREFIX));
  docs.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  for (const doc of docs) {
    const address = doc.id.slice(PERSON_DOC_PREFIX.length);
    const view = new DocView(doc.content);
    for (const element of view.childElements(view.root())) {
      const blip = view.attribute(element, "b");
      const emoji = view.attribute(element, "e");
      if (!view.hasTag(element, "r") || blip === null || emoji === null) {
        continue;
      }
      let ofBlip = found.get(blip);
      if (ofBlip === undefined) {
        found.set(blip, (ofBlip = new Map()));
      }
      let by = ofBlip.get(emoji);
      if (by === undefined) {
        ofBlip.set(emoji, (by = new Set()));
      }
      by.add(address);
    }
  }
  const out = new Map<string, Reaction[]>();
  for (const [blip, ofBlip] of found) {
    out.set(
      blip,
      [...ofBlip].map(([emoji, by]) => ({ emoji, by: [...by].sort() })),
    );
  }
  return out;
}

/** Where the reactions of a conversation are read from. */
export interface ReactionSource {
  /** Whether the reactions wavelet is there. */
  exists(): boolean;
  read(): Map<string, Reaction[]>;
  /** Calls back when either may have changed; returns the unsubscribe. */
  watch(changed: () => void): () => void;
}

/** The reactions wavelet of a conversation of an open wave. */
export function waveReactionSource(wave: OpenWave, conversation: WaveletId): ReactionSource {
  const id = reactWaveletId(conversation);
  const wavelet = (): OpBasedWavelet | null => (id === null ? null : wave.view.wavelet(id));
  return {
    exists: () => wavelet() !== null,
    read: () => {
      const current = wavelet();
      return current === null ? new Map() : readReactions(current.data());
    },
    watch: (changed) => {
      let off: (() => void) | null = null;
      const attach = (): void => {
        off?.();
        off = wavelet()?.events.on("documentChanged", changed) ?? null;
        changed();
      };
      attach();
      const offAdded = wave.view.events.on("waveletAdded", ({ waveletId }) => {
        if (id !== null && waveletId.equals(id)) {
          attach();
        }
      });
      return () => {
        offAdded();
        off?.();
      };
    },
  };
}

/** A reaction as shown: with what the user did and the server does not have yet. */
export interface ShownReaction extends Reaction {
  /** The user reacted with it. */
  readonly mine: boolean;
  /** The user's change of it is not on the server yet. */
  readonly pending: boolean;
}

/** The answer to one sending of a reaction: an HTTP status. Rejects when the server was not reached. */
export type SendReaction = (blipId: string, emoji: string, on: boolean) => Promise<number>;

export interface ReactionStoreOptions {
  readonly source: ReactionSource;
  /** The address of the user; null: read only. */
  readonly viewer: string | null;
  /** Null: the server takes no reactions. */
  readonly send: SendReaction | null;
  /** Whether this server hosts the wave: it then makes the reactions wavelet when asked. */
  readonly hosted: boolean;
  /** Tells the user of a reaction that was not taken. */
  readonly onRefused?: (message: string) => void;
}

interface Wanted {
  readonly blipId: string;
  readonly emoji: string;
  /** What the user wants: reacted or not. */
  on: boolean;
  /** What the server last took from this user; null: nothing sent yet. */
  taken: boolean | null;
}

/** The first wait before sending again; doubled up to the longest. */
const RETRY_MS = 2000;
const RETRY_MAX_MS = 30_000;
/** How long a taken reaction waits to show in the wavelet before the wish is dropped. */
const SETTLE_MS = 10_000;
const NO_REACTIONS: readonly ShownReaction[] = [];

const key = (blipId: string, emoji: string): string => `${blipId}\n${emoji}`;

/** The reactions of one conversation, live, with the user's unsent changes. */
export class ReactionStore {
  /** By blip id; blips without reactions are not in it. */
  readonly byBlip: Signal<ReadonlyMap<string, readonly ShownReaction[]>> = signal(new Map());
  /** Whether the user can react here. */
  readonly canReact = signal(false);

  private server = new Map<string, Reaction[]>();
  /** The user's wishes the server does not show yet, oldest first. */
  private readonly wanted = new Map<string, Wanted>();
  private sending = false;
  private retryMs = RETRY_MS;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly settleTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** The server said the wave cannot have reactions here. */
  private unavailable = false;
  private disposed = false;
  private readonly unwatch: () => void;
  private readonly onOnline = (): void => this.retryNow();

  constructor(private readonly options: ReactionStoreOptions) {
    this.unwatch = options.source.watch(() => this.refresh());
    if (typeof window !== "undefined") {
      window.addEventListener("online", this.onOnline);
    }
  }

  dispose(): void {
    this.disposed = true;
    this.unwatch();
    if (typeof window !== "undefined") {
      window.removeEventListener("online", this.onOnline);
    }
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer);
    }
    for (const timer of this.settleTimers.values()) {
      clearTimeout(timer);
    }
  }

  of(blipId: string): readonly ShownReaction[] {
    return this.byBlip.value.get(blipId) ?? NO_REACTIONS;
  }

  /** Sets the user's reaction if it is not set, removes it if it is. */
  toggle(blipId: string, emoji: string): void {
    const viewer = this.options.viewer;
    if (viewer === null || !this.canReact.peek()) {
      return;
    }
    const k = key(blipId, emoji);
    const wish = this.wanted.get(k);
    const now = wish !== undefined ? wish.on : this.onServer(blipId, emoji);
    if (wish !== undefined) {
      wish.on = !now;
    } else {
      this.wanted.set(k, { blipId, emoji, on: !now, taken: null });
    }
    this.refresh();
    this.pump();
  }

  /** Sends what waits now (the connection is back). */
  retryNow(): void {
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    this.pump();
  }

  private onServer(blipId: string, emoji: string): boolean {
    const viewer = this.options.viewer;
    return (
      viewer !== null && (this.server.get(blipId)?.some((r) => r.emoji === emoji && r.by.includes(viewer)) ?? false)
    );
  }

  private refresh(): void {
    if (this.disposed) {
      return;
    }
    const { source, viewer, send, hosted } = this.options;
    this.server = source.read();
    // A wish the server shows is done; one never sent that it shows too was undone by the user.
    for (const [k, wish] of this.wanted) {
      if (wish.on === this.onServer(wish.blipId, wish.emoji) && !(this.sending && this.inFlight === wish)) {
        this.forget(k);
      }
    }
    this.canReact.value = send !== null && viewer !== null && !this.unavailable && (hosted || source.exists());
    const shown = new Map<string, ShownReaction[]>();
    for (const [blip, list] of this.server) {
      shown.set(
        blip,
        list.map((r) => ({ ...r, mine: viewer !== null && r.by.includes(viewer), pending: false })),
      );
    }
    if (viewer !== null) {
      for (const wish of this.wanted.values()) {
        let list = shown.get(wish.blipId);
        if (list === undefined) {
          shown.set(wish.blipId, (list = []));
        }
        const at = list.findIndex((r) => r.emoji === wish.emoji);
        const by = (at >= 0 ? list[at]!.by : []).filter((address) => address !== viewer);
        if (wish.on) {
          by.push(viewer);
          by.sort();
        }
        const next: ShownReaction = { emoji: wish.emoji, by, mine: wish.on, pending: true };
        if (by.length === 0) {
          if (at >= 0) {
            list.splice(at, 1);
          }
        } else if (at >= 0) {
          list[at] = next;
        } else {
          list.push(next);
        }
        if (list.length === 0) {
          shown.delete(wish.blipId);
        }
      }
    }
    this.byBlip.value = shown;
  }

  private inFlight: Wanted | null = null;

  private forget(k: string): void {
    this.wanted.delete(k);
    const timer = this.settleTimers.get(k);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.settleTimers.delete(k);
    }
  }

  private refuse(message: string): void {
    this.options.onRefused?.(message);
  }

  /** Sends the wishes one at a time, oldest first. */
  private pump(): void {
    const send = this.options.send;
    if (this.disposed || this.sending || this.retryTimer !== null || send === null) {
      return;
    }
    let next: [string, Wanted] | null = null;
    for (const entry of this.wanted) {
      const wish = entry[1];
      if (wish.taken === wish.on) {
        continue;
      }
      // Set and removed again before it was sent: nothing to send.
      if (wish.taken === null && wish.on === this.onServer(wish.blipId, wish.emoji)) {
        this.forget(entry[0]);
        continue;
      }
      next = entry;
      break;
    }
    if (next === null) {
      this.refresh();
      return;
    }
    const [k, wish] = next;
    const on = wish.on;
    this.sending = true;
    this.inFlight = wish;
    const done = (after: () => void): void => {
      this.sending = false;
      this.inFlight = null;
      if (this.disposed) {
        return;
      }
      after();
      this.refresh();
      this.pump();
    };
    send(wish.blipId, wish.emoji, on).then(
      (status) =>
        done(() => {
          if (status >= 200 && status < 300) {
            this.retryMs = RETRY_MS;
            wish.taken = on;
            // The wavelet shows it a moment later; if it never does (the
            // message was deleted meanwhile), the wish goes after a while.
            const old = this.settleTimers.get(k);
            if (old !== undefined) {
              clearTimeout(old);
            }
            this.settleTimers.set(
              k,
              setTimeout(() => {
                this.settleTimers.delete(k);
                if (this.wanted.get(k) === wish && wish.taken === wish.on) {
                  this.wanted.delete(k);
                  this.refresh();
                }
              }, SETTLE_MS),
            );
          } else if (status === 409) {
            this.unavailable = true;
            for (const each of [...this.wanted.keys()]) {
              this.forget(each);
            }
            this.refuse("Reactions are not available in this wave yet.");
          } else if (status >= 400 && status < 500 && status !== 408 && status !== 429) {
            this.forget(k);
            this.refuse(
              status === 404
                ? "The reaction was not saved: the message is no longer there."
                : status === 403
                  ? "The reaction was not saved: you cannot react in this wave."
                  : "The reaction was not saved.",
            );
          } else {
            this.later();
          }
        }),
      () => done(() => this.later()),
    );
  }

  /** Tries again after a wait that grows. */
  private later(): void {
    if (this.retryTimer !== null) {
      return;
    }
    const wait = this.retryMs;
    this.retryMs = Math.min(this.retryMs * 2, RETRY_MAX_MS);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.pump();
    }, wait);
  }
}

// What is shown of a wave a message links to: its digest, as the search
// gives it. The server answers only for waves the user may read, so a
// link to any other wave has no preview.

import { type ReadonlySignal, type Signal, signal } from "@preact/signals";

import type { Digest } from "../../wire/search";

/** A digest; null: no preview (no access, no such wave, no answer); undefined: asked, not answered yet. */
export type WavePreview = Digest | null | undefined;

/** Asks the server for the digest of one wave; null if the user cannot read it. */
export type DigestLookup = (waveId: string) => Promise<Digest | null>;

/** How long an answer is shown before the wave is asked for again. */
const FRESH_MS = 60_000;

interface Entry {
  readonly preview: Signal<WavePreview>;
  asked: number;
  pending: boolean;
}

export class WavePreviews {
  private readonly entries = new Map<string, Entry>();

  constructor(
    private readonly lookup: DigestLookup,
    private readonly now: () => number = Date.now,
  ) {}

  /** The preview of a wave (a serialised wave id); asks the server if the answer it has is old. */
  get(waveId: string): ReadonlySignal<WavePreview> {
    let entry = this.entries.get(waveId);
    if (entry === undefined) {
      entry = { preview: signal<WavePreview>(undefined), asked: 0, pending: false };
      this.entries.set(waveId, entry);
    }
    if (!entry.pending && (entry.asked === 0 || this.now() - entry.asked >= FRESH_MS)) {
      this.ask(waveId, entry);
    }
    return entry.preview;
  }

  private ask(waveId: string, entry: Entry): void {
    entry.pending = true;
    entry.asked = this.now();
    this.lookup(waveId).then(
      (digest) => {
        entry.pending = false;
        entry.preview.value = digest;
      },
      () => {
        // Offline or a server error: what was shown stays; nothing is shown otherwise.
        entry.pending = false;
        if (entry.preview.peek() === undefined) {
          entry.preview.value = null;
        }
      },
    );
  }
}

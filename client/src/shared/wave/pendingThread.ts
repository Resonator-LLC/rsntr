// The message held for Copy or Move, until it is pasted or the user
// cancels. One for the whole application: it is held in one wave and
// pasted in another. It names the message; its content is read when it is
// pasted.

import { type Signal, signal } from "@preact/signals";

import type { WaveletId } from "../../model/id";

export interface PendingThread {
  /** The serialised id of the wave the message is in. */
  readonly waveId: string;
  /** The conversation of that wave. */
  readonly waveletId: WaveletId;
  readonly blipId: string;
  readonly mode: "copy" | "move";
  /** How many replies go with the message. */
  readonly replies: number;
}

export const pendingThread: Signal<PendingThread | null> = signal(null);

/** "Copying a message and 3 replies". */
export function describePending(pending: PendingThread): string {
  const verb = pending.mode === "copy" ? "Copying" : "Moving";
  if (pending.replies === 0) {
    return `${verb} a message`;
  }
  return `${verb} a message and ${pending.replies} ${pending.replies === 1 ? "reply" : "replies"}`;
}

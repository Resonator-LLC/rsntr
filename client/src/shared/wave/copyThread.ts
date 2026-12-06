// Copying a message with the replies under it, into another wave or to
// another place of the same one; moving is a copy followed by deleting the
// original.
//
// The copy is written as ordinary operations of the user: new blips with
// new ids, so the user becomes their author and they start unread. The
// subtree is read whole before anything is written, so a copy may go into
// its own subtree.
//
// What a blip's document holds besides text:
// - `<reply id=..>` anchors of inline replies: taken out, and put back for
//   the threads of the copy (thread ids are new).
// - `<image attachment=..>`: an attachment belongs to one wave for good, so
//   for another wave the file is uploaded again under a new id
//   (`CopyOptions.copyAttachment`). One that cannot be copied keeps its old
//   id and is reported.
// - `<gadget>` (wave apps): copied as it is; it keeps naming the app
//   wavelet of the wave it came from.
// Conversations anchored at a blip (private replies) are not carried.

import type { ConversationTarget, OpenWave } from "../../client";
import type { Conversation, ConversationBlip } from "../../model/conversation";
import * as blips from "../../model/conversation/blips";
import { Attributes, type DocInitialization, DocOpBuilder } from "../../model/docop";

const IMAGE_TAG = "image";
const ATTACHMENT_ATTR = "attachment";

/** Where a copy goes: under a blip as a new reply thread, or to the end of the root thread. */
export type Place = { readonly replyTo: string } | { readonly atEnd: true };

/** One side of a copy: an open wave and the conversation of it. */
export interface Side {
  readonly wave: OpenWave;
  readonly target: ConversationTarget;
}

export interface CopyOptions {
  /**
   * Makes the file of an attachment of the source wave an attachment of
   * the target wave and resolves to its new id. Without it, or when it
   * rejects, the image keeps its id and counts as not copied.
   */
  readonly copyAttachment?: (attachmentId: string) => Promise<string>;
}

export interface CopyResult {
  /** The id of the copy of the message. */
  readonly blipId: string;
  /** How many messages were written. */
  readonly blips: number;
  /** How many attachments could not be copied into the target wave. */
  readonly attachmentsLeft: number;
}

/** A refusal with a text for the user. */
export class CopyError extends Error {}

interface ThreadCopy {
  /** The place of the thread's anchor among the blip's anchors, in document order; null: not inline. */
  readonly anchor: { readonly order: number; readonly location: number } | null;
  readonly blips: readonly BlipCopy[];
}

interface BlipCopy {
  readonly id: string;
  content: DocInitialization;
  readonly attachments: readonly string[];
  readonly threads: readonly ThreadCopy[];
}

interface Stripped {
  readonly content: DocInitialization;
  /** The first anchor of each thread id: its place among the anchors kept, and its location in `content`. */
  readonly anchors: Map<string, { order: number; location: number }>;
  readonly attachments: string[];
}

/**
 * A blip document without the anchors of inline replies (and what is in
 * them), with where they were and the attachments the document shows.
 */
export function withoutReplyAnchors(content: DocInitialization): Stripped {
  const builder = new DocOpBuilder();
  const anchors = new Map<string, { order: number; location: number }>();
  const attachments: string[] = [];
  // For each open element, whether it is an anchor being dropped.
  const open: boolean[] = [];
  let location = 0;
  for (const component of content.asOp().components) {
    if (component.type === "elementStart") {
      const anchor = component.tag === blips.THREAD_INLINE_ANCHOR_TAGNAME;
      const inside = open.includes(true);
      open.push(anchor);
      if (anchor) {
        const threadId = component.attributes.get(blips.THREAD_INLINE_ANCHOR_ID_ATTR);
        if (!inside && threadId !== null && !anchors.has(threadId)) {
          anchors.set(threadId, { order: anchors.size, location });
        }
        continue;
      }
      if (inside) {
        continue;
      }
      const attachment = component.tag === IMAGE_TAG ? component.attributes.get(ATTACHMENT_ATTR) : null;
      if (attachment !== null && attachment !== "" && !attachments.includes(attachment)) {
        attachments.push(attachment);
      }
    } else if (component.type === "elementEnd") {
      if (open.pop() === true) {
        continue;
      }
    }
    // Anything inside an anchor goes with it.
    if (open.includes(true)) {
      continue;
    }
    builder.component(component);
    if (component.type === "characters") {
      location += component.characters.length;
    } else if (component.type === "elementStart" || component.type === "elementEnd") {
      location += 1;
    }
  }
  return { content: builder.buildInitialization(), anchors, attachments };
}

/** The document with the attachment ids of its images replaced as the map says. */
export function withAttachments(content: DocInitialization, ids: ReadonlyMap<string, string>): DocInitialization {
  const builder = new DocOpBuilder();
  for (const component of content.asOp().components) {
    const old =
      component.type === "elementStart" && component.tag === IMAGE_TAG
        ? component.attributes.get(ATTACHMENT_ATTR)
        : null;
    const replacement = old === null ? undefined : ids.get(old);
    if (component.type === "elementStart" && replacement !== undefined) {
      builder.elementStart(
        component.tag,
        Attributes.fromPairs(
          component.attributes.entries.map(
            ({ name, value }) => [name, name === ATTACHMENT_ATTR ? replacement : value] as const,
          ),
        ),
      );
    } else {
      builder.component(component);
    }
  }
  return builder.buildInitialization();
}

function readBlip(conversation: Conversation, blip: ConversationBlip): BlipCopy | null {
  const document = conversation.blipContent(blip.id);
  if (document === null) {
    return null;
  }
  const stripped = withoutReplyAnchors(document.asOperation());
  const threads: ThreadCopy[] = [];
  const seen = new Set<string>();
  for (const thread of blip.replyThreads) {
    if (seen.has(thread.id)) {
      continue;
    }
    seen.add(thread.id);
    const copies = thread.blips
      .map((reply) => readBlip(conversation, reply))
      .filter((reply): reply is BlipCopy => reply !== null);
    if (copies.length > 0) {
      threads.push({ anchor: stripped.anchors.get(thread.id) ?? null, blips: copies });
    }
  }
  return { id: blip.id, content: stripped.content, attachments: stripped.attachments, threads };
}

function each(blip: BlipCopy, visit: (blip: BlipCopy) => void): void {
  visit(blip);
  for (const thread of blip.threads) {
    for (const reply of thread.blips) {
      each(reply, visit);
    }
  }
}

function sameConversation(a: Side, b: Side): boolean {
  return a.wave === b.wave && a.wave.conversationWaveletId(a.target).equals(b.wave.conversationWaveletId(b.target));
}

/** How many messages a message stands for: itself and the replies under it. 0 if it is not there. */
export function countThread(source: Side, blipId: string): number {
  const conversation = source.wave.conversation(source.target);
  const blip = conversation?.blip(blipId) ?? null;
  const copy = conversation === null || blip === null ? null : readBlip(conversation, blip);
  let count = 0;
  if (copy !== null) {
    each(copy, () => count++);
  }
  return count;
}

/**
 * Copies a message with its replies. The target's operations are all made
 * in one go after the attachments were copied; they are sent like any
 * other (`dest.wave.whenSaved()`).
 */
export async function copyThread(
  source: Side,
  blipId: string,
  dest: Side,
  place: Place,
  options: CopyOptions = {},
): Promise<CopyResult> {
  const conversation = source.wave.conversation(source.target);
  const blip = conversation?.blip(blipId) ?? null;
  const top = conversation === null || blip === null ? null : readBlip(conversation, blip);
  if (top === null) {
    throw new CopyError("The message is no longer there.");
  }

  // Attachments: another wave gets its own copies.
  let attachmentsLeft = 0;
  if (source.wave !== dest.wave) {
    const wanted = new Set<string>();
    each(top, (copy) => copy.attachments.forEach((id) => wanted.add(id)));
    const ids = new Map<string, string>();
    for (const id of wanted) {
      try {
        if (options.copyAttachment === undefined) {
          throw new Error("no attachment service");
        }
        ids.set(id, await options.copyAttachment(id));
      } catch {
        attachmentsLeft++;
      }
    }
    if (ids.size > 0) {
      each(top, (copy) => {
        if (copy.attachments.some((id) => ids.has(id))) {
          copy.content = withAttachments(copy.content, ids);
        }
      });
    }
  }

  // The target may have changed while files were copied.
  const mut = dest.wave.conversationMut(dest.target);
  let threadId = "";
  if ("replyTo" in place) {
    if (dest.wave.conversation(dest.target)?.blip(place.replyTo) == null) {
      throw new CopyError("The message to reply to is no longer there.");
    }
    threadId = mut.addReplyThread(place.replyTo);
  }
  let written = 0;
  const write = (copy: BlipCopy, into: string): string => {
    // A new thread takes the id of the blip made next: its first blip
    // must follow at once.
    const id = mut.appendBlip(into, copy.content);
    written++;
    // Anchors go back in the order of the threads; each one put in before
    // a location moves it by the two items of the element.
    const placed: number[] = [];
    for (const thread of copy.threads) {
      let replyThread: string;
      if (thread.anchor !== null) {
        const before = placed.filter((order) => order < thread.anchor!.order).length;
        replyThread = mut.addInlineReplyThread(id, thread.anchor.location + 2 * before);
        placed.push(thread.anchor.order);
      } else {
        replyThread = mut.addReplyThread(id);
      }
      for (const reply of thread.blips) {
        write(reply, replyThread);
      }
    }
    return id;
  };
  const newId = write(top, threadId);
  return { blipId: newId, blips: written, attachmentsLeft };
}

/**
 * Why a message cannot be moved to a place, as a text for the user; null
 * if it can.
 */
export function moveRefusal(source: Side, blipId: string, dest: Side, place: Place): string | null {
  const conversation = source.wave.conversation(source.target);
  if (conversation === null || conversation.blip(blipId) === null) {
    return "The message is no longer there.";
  }
  if (conversation.isRootBlip(blipId)) {
    return "The first message of a wave cannot be moved. Copy it instead.";
  }
  if ("replyTo" in place && sameConversation(source, dest)) {
    // Up from the place: is the message above it?
    let current: string | null = place.replyTo;
    for (let guard = 0; current !== null && guard < 10000; guard++) {
      if (current === blipId) {
        return "A message cannot be moved into its own replies.";
      }
      const thread = conversation.threadOf(current);
      current = thread === null ? null : (conversation.parentBlipOf(thread.id)?.id ?? null);
    }
  }
  return null;
}

/**
 * Moves a message with its replies: copies it, waits until the server has
 * the copy, then deletes the original. If an attachment could not be
 * copied the original is kept (`moved` false).
 */
export async function moveThread(
  source: Side,
  blipId: string,
  dest: Side,
  place: Place,
  options: CopyOptions = {},
): Promise<CopyResult & { readonly moved: boolean }> {
  const refusal = moveRefusal(source, blipId, dest, place);
  if (refusal !== null) {
    throw new CopyError(refusal);
  }
  const result = await copyThread(source, blipId, dest, place, options);
  if (result.attachmentsLeft > 0) {
    return { ...result, moved: false };
  }
  await dest.wave.whenSaved();
  if (source.wave.conversation(source.target)?.blip(blipId) != null) {
    source.wave.deleteBlip(blipId, source.target);
  }
  return { ...result, moved: true };
}

// The threads and blips of a conversation.
//
// The structure follows the view tree of the Apache Wave web client
// (`org.waveprotocol.wave.client.wavepanel.view`: a root thread of blips
// with a reply box; each blip a meta bar and its document, in which the
// inline reply threads sit at their anchors, and below it the reply
// threads without an anchor; every reply thread collapsible, with a count
// of its blips, and a continuation indicator at its end).
//
// Accessibility: threads are lists and blips are list items holding an
// `article` (an article nested in another is a reply to it, as ARIA
// defines). A tree was not chosen because tree items make screen readers
// treat their content as a flat label, and blips hold rich, editable text
// with links and further threads. The article of the focused blip is the
// one tab stop of the conversation (roving tabindex).

import { memo } from "preact/compat";
import { createPortal } from "preact/compat";
import { useContext, useEffect, useLayoutEffect, useRef } from "preact/hooks";

import { Avatar } from "../profiles/Avatar";
import { firstName } from "../profiles/profileStore";
import type { AnchorHost, AppHost, BlipView } from "../editor/api";
import { doneShortcut } from "../editor/shortcuts";
import { AppView } from "../waveapps/AppView";
import { type WaveUi, WaveUiContext } from "./context";
import { formatFullDate, formatPastDate } from "./dates";
import { BackIcon, ChevronIcon, EditIcon, MoreIcon, PlusIcon, ReactIcon, ReplyIcon } from "./icons";
import type { BlipVM, ConversationStore } from "./store";
import { ROOT_THREAD } from "./traversal";
import { WaveLinkCard } from "./WaveLinkCard";
import { waveIdOfRef } from "./waveLinks";
import { isFlatThread, viewRootFor } from "./zoom";

/** `UndercurrentShallowBlipRenderer.MAX_CONTRIBUTORS`. */
const MAX_CONTRIBUTORS = 3;

/** "Ann", "Ann and Bob", "Ann, Bob and 3 others". */
function namesOf(ui: WaveUi, addresses: readonly string[]): string {
  const names = addresses.map((address) => (address === ui.viewer ? "You" : ui.profiles.get(address).name));
  // The user first.
  names.sort((a, b) => Number(b === "You") - Number(a === "You"));
  const shown = names.slice(0, 8);
  const more = names.length - shown.length;
  if (more > 0) {
    return `${shown.join(", ")} and ${more} ${more === 1 ? "other" : "others"}`;
  }
  return shown.length <= 1 ? (shown[0] ?? "") : `${shown.slice(0, -1).join(", ")} and ${shown[shown.length - 1]}`;
}

/** The emoji reactions to a message: one chip an emoji, with how many reacted; pressing one sets or removes the user's. */
function Reactions({ ui, blipId, focused }: { ui: WaveUi; blipId: string; focused: boolean }) {
  const list = ui.reactions.byBlip.value.get(blipId);
  if (list === undefined || list.length === 0) {
    return null;
  }
  const canReact = ui.reactions.canReact.value;
  return (
    <div class="blip-reactions" role="group" aria-label="Reactions">
      {list.map((reaction) => {
        const names = namesOf(ui, reaction.by);
        return (
          <button
            key={reaction.emoji}
            type="button"
            class={`reaction${reaction.mine ? " reaction-mine" : ""}${reaction.pending ? " reaction-pending" : ""}`}
            data-emoji={reaction.emoji}
            aria-pressed={reaction.mine}
            aria-label={`${reaction.emoji} ${reaction.by.length}: ${names}`}
            title={names}
            disabled={!canReact}
            tabIndex={focused ? 0 : -1}
            onClick={() => ui.reactions.toggle(blipId, reaction.emoji)}
          >
            <span class="reaction-emoji">{reaction.emoji}</span>
            <span class="reaction-count">{reaction.by.length}</span>
          </button>
        );
      })}
    </div>
  );
}

function useUi(): WaveUi {
  const ui = useContext(WaveUiContext);
  if (ui === null) {
    throw new Error("wave panel component used outside a wave");
  }
  return ui;
}

/** Scrolls a blip into view; repeated while the layout around it settles. */
function scrollIntoView(element: HTMLElement, block: "start" | "nearest" = "nearest"): void {
  let frames = 0;
  const step = (): void => {
    if (!element.isConnected) {
      return;
    }
    element.scrollIntoView({ block, inline: "nearest", behavior: "auto" });
    if (++frames < 3 && typeof requestAnimationFrame === "function") {
      requestAnimationFrame(step);
    }
  };
  step();
}

interface BlipHeader {
  readonly avatar: string | null;
  readonly names: string;
  readonly time: number;
}

/** Who and when, as `UndercurrentShallowBlipRenderer` shows it. */
function blipHeader(ui: WaveUi, blipId: string): BlipHeader {
  const meta = ui.store.blipMeta(blipId);
  if (meta === null) {
    return { avatar: null, names: "anon", time: 0 };
  }
  const contributors = meta.contributors.length > 0 ? meta.contributors : [meta.author];
  // One author: the whole name they chose; several: first names.
  const names =
    contributors.length === 1
      ? ui.profiles.get(contributors[0]!).name
      : contributors
          .slice(0, MAX_CONTRIBUTORS)
          .map((address) => firstName(ui.profiles.get(address).name))
          .join(", ");
  return { avatar: contributors[0] ?? null, names: names === "" ? "anon" : names, time: meta.lastModifiedTime };
}

/** At most this many linked waves of a message are previewed. */
const MAX_PREVIEWS = 3;

/** The cards of the waves a message links to, each wave once; not the wave shown. */
function WavePreviewList({ ui, refs }: { ui: WaveUi; refs: readonly string[] }) {
  const previews = ui.previews;
  if (previews === null) {
    return null;
  }
  const seen = new Set<string>([ui.waveId]);
  const cards = [];
  for (const ref of refs) {
    const waveId = waveIdOfRef(ref);
    if (waveId === null || seen.has(waveId)) {
      continue;
    }
    seen.add(waveId);
    cards.push(
      <WaveLinkCard key={waveId} previews={previews} profiles={ui.profiles} waveId={waveId} href={ui.waveLinkHref(ref)} />,
    );
    if (cards.length === MAX_PREVIEWS) {
      break;
    }
  }
  return cards.length === 0 ? null : <div class="blip-previews">{cards}</div>;
}

/**
 * In place of reply threads deeper than the view shows: roots the view on
 * their parent blip.
 */
function ThreadMore({ ui, blipId, threadIds }: { ui: WaveUi; blipId: string; threadIds: readonly string[] }) {
  let total = 0;
  let unread = 0;
  for (const threadId of threadIds) {
    const vm = ui.store.threads.get(threadId);
    total += vm?.total.value ?? 0;
    unread += vm?.unread.value ?? 0;
  }
  if (total === 0) {
    return null;
  }
  const what = `${total} ${total === 1 ? "reply" : "replies"}${unread > 0 ? `, ${unread} unread` : ""}`;
  return (
    <button
      type="button"
      class={`thread-more${unread > 0 ? " thread-more-unread" : ""}`}
      aria-label={`Continue thread: ${what}`}
      data-thread-more={blipId}
      onClick={() => {
        ui.zoom.value = blipId;
        ui.store.focus(blipId);
      }}
    >
      Continue thread
      <span class="thread-more-count">
        {total}
        {unread > 0 ? ` (${unread})` : ""}
      </span>
      <ChevronIcon />
    </button>
  );
}

export interface BlipItemProps {
  readonly id: string;
  /** How many levels of replies the blip is below the root of the view. */
  readonly depth: number;
  /** Nothing follows the blip in its thread. */
  readonly last: boolean;
}

export const BlipItem = memo(function BlipItem({ id, depth, last }: BlipItemProps) {
  const ui = useUi();
  const store = ui.store;
  const vm = store.blips.get(id);
  const mainRef = useRef<HTMLElement>(null);
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<BlipView | null>(null);

  const activate = (): void => {
    const host = hostRef.current;
    if (vm === undefined || host === null || viewRef.current !== null) {
      return;
    }
    const anchors: AnchorHost = {
      attach(threadId, container) {
        const next = new Map(vm.anchors.peek());
        next.set(threadId, container);
        vm.anchors.value = next;
      },
      detach(threadId, container) {
        if (vm.anchors.peek().get(threadId) === container) {
          const next = new Map(vm.anchors.peek());
          next.delete(threadId);
          vm.anchors.value = next;
        }
      },
    };
    const apps: AppHost = {
      attach(gadget, container) {
        const next = new Map(vm.apps.peek());
        next.set(gadget.id, { gadget, container });
        vm.apps.value = next;
      },
      detach(gadgetId, container) {
        if (vm.apps.peek().get(gadgetId)?.container === container) {
          const next = new Map(vm.apps.peek());
          next.delete(gadgetId);
          vm.apps.value = next;
        }
      },
    };
    const view = ui.createView({
      host,
      doc: store.documentFor(id),
      anchors,
      ...(ui.apps !== null ? { apps } : {}),
      ...(ui.attachments !== null
        ? {
            attachments: ui.attachments,
            // Pasted and dropped files go through the same dialog as chosen files.
            onFiles: (files: File[]) => {
              ui.dialog.value = { kind: "attachment", files };
            },
          }
        : {}),
      waveLinkHref: ui.waveLinkHref,
      waveRefOf: ui.waveRefOf,
      onWaveLinks: (refs) => {
        vm.waveLinks.value = refs;
      },
      onKeyDown: ui.onEditorKeyDown,
      ariaLabel: "Message text",
    });
    viewRef.current = view;
    store.views.set(id, view);
    view.onLocalEdit(() => store.onLocalEdit(id));
    vm.viewReady.value = true;
    if (vm.editing.peek()) {
      view.setEditable(true);
      view.focus();
      store.editingView.value = view;
    }
  };

  // The document is rendered when the blip nears the viewport, in idle
  // time, or at once when it is needed.
  useEffect(() => {
    const main = mainRef.current;
    if (vm === undefined || main === null) {
      return;
    }
    const unregister = ui.lazy.register(main, activate);
    return () => {
      unregister();
      const view = viewRef.current;
      if (view !== null) {
        viewRef.current = null;
        if (store.views.get(id) === view) {
          store.views.delete(id);
        }
        if (store.editingView.peek() === view) {
          store.editingView.value = null;
        }
        view.destroy();
        vm.viewReady.value = false;
        vm.anchors.value = new Map();
        vm.apps.value = new Map();
        vm.waveLinks.value = [];
      }
    };
  }, [vm]);

  // Layout effects: the editor of a new reply takes focus in the same task
  // as the click or key that made it, so no typed character is lost.
  const needView = vm?.needView.value ?? false;
  useLayoutEffect(() => {
    if (needView) {
      activate();
    }
  }, [needView]);

  const focusRequest = vm?.focusRequest.value ?? null;
  useEffect(() => {
    const main = mainRef.current;
    if (vm === undefined || focusRequest === null || main === null) {
      return;
    }
    vm.focusRequest.value = null;
    if (focusRequest.dom && !vm.editing.peek()) {
      const active = document.activeElement;
      // Focus that is already on something of this blip (a link, its menu) stays.
      if (active === null || active.closest("[data-blip-id]") !== main) {
        main.focus({ preventScroll: true });
      }
    }
    if (focusRequest.scroll) {
      scrollIntoView(main, focusRequest.block);
    }
  }, [focusRequest]);

  const editing = vm?.editing.value ?? false;
  const doneKeys = editing ? doneShortcut() : undefined;
  useLayoutEffect(() => {
    const view = viewRef.current;
    if (view === null) {
      return;
    }
    if (editing) {
      view.setEditable(true);
      view.focus();
      store.editingView.value = view;
    } else if (view.editable) {
      view.setEditable(false);
    }
  }, [editing]);

  if (vm === undefined) {
    return null;
  }
  // Subscriptions of this blip alone.
  vm.meta.value;
  const focused = vm.focused.value;
  const unread = vm.unread.value;
  const replies = vm.replies.value;
  const anchors = vm.anchors.value;
  const appContainers = vm.apps.value;
  const viewReady = vm.viewReady.value;
  const waveLinks = vm.waveLinks.value;
  // Without a focus frame, the root blip is the tab stop of the conversation.
  const tabStop = focused || (store.isRootBlip(id) && store.focusedId.value === null);
  // A message of the conversation itself can be folded to one line.
  const foldable = depth === 0 && ui.zoom.value === null && store.canFold(id);

  const header = blipHeader(ui, id);
  const now = Date.now();
  const time = header.time === 0 ? now : header.time;
  const timeText = formatPastDate(time, now);
  // Author, time, unread, and how many replies, for screen readers.
  const replyCount = replies.reduce((n, r) => n + (store.threads.get(r.threadId)?.total.value ?? 0), 0);
  const repliesText = replyCount === 0 ? "" : `, ${replyCount} ${replyCount === 1 ? "reply" : "replies"}`;
  const label = `${header.names}, ${formatFullDate(time)}${unread ? ", unread" : ""}${repliesText}`;

  // On narrow screens the only reply thread of the last blip of a reply
  // thread is shown flat, and is not a level (`isFlatThread`).
  const flat = ui.flatten.value && depth >= 1 && last && replies.length === 1 && !replies[0]!.anchored;
  // Replies deeper than the view shows are links to a view rooted here.
  const tooDeep = !flat && depth >= ui.maxDepth.value;
  const below: string[] = [];
  const portals = [];
  for (const reply of replies) {
    const container = anchors.get(reply.threadId);
    if (container !== undefined) {
      portals.push(
        createPortal(
          tooDeep ? (
            <ThreadMore key={reply.threadId} ui={ui} blipId={id} threadIds={[reply.threadId]} />
          ) : (
            <ThreadItem key={reply.threadId} id={reply.threadId} placement="inline" depth={depth + 1} />
          ),
          container,
        ),
      );
    } else if (!reply.anchored || viewReady) {
      below.push(reply.threadId);
    }
  }

  if (ui.apps !== null) {
    for (const { gadget, container } of appContainers.values()) {
      portals.push(createPortal(<AppView key={`${gadget.id} ${gadget.app}`} gadget={gadget} apps={ui.apps} />, container));
    }
  }

  const classes = ["blip-main"];
  if (focused) {
    classes.push("blip-focused");
  }
  if (editing) {
    classes.push("blip-editing");
  }
  if (unread) {
    classes.push("blip-unread");
  }

  const openMenu = (event: MouseEvent): void => {
    const anchor = event.currentTarget as HTMLElement;
    ui.menu.value = ui.menu.peek()?.blipId === id ? null : { blipId: id, anchor };
  };

  return (
    <div class="blip" role="listitem">
      <article
        ref={mainRef}
        class={classes.join(" ")}
        data-blip-id={id}
        tabIndex={tabStop ? 0 : -1}
        aria-label={label}
        aria-current={focused ? "true" : undefined}
      >
        <header class="blip-meta">
          {/* First, where it is on the line of a folded message too. */}
          {!foldable ? null : editing ? (
            <span class="blip-fold blip-fold-off" aria-hidden="true" />
          ) : (
            <FoldToggle store={store} id={id} folded={false} focused={focused} />
          )}
          {header.avatar !== null ? (
            <Avatar profiles={ui.profiles} address={header.avatar} decorative class="blip-avatar" />
          ) : (
            <span class="avatar blip-avatar" />
          )}
          <span class="blip-names">{header.names}</span>
          {unread ? (
            <span class="blip-unread-mark">
              <span class="blip-unread-dot" aria-hidden="true" />
              Unread
            </span>
          ) : null}
          <time class="blip-time" dateTime={new Date(time).toISOString()} title={formatFullDate(time)}>
            {timeText}
          </time>
          {doneKeys && <kbd class="blip-done-hint">{doneKeys}</kbd>}
          {editing ? (
            <button
              type="button"
              class="btn btn-primary blip-done"
              aria-keyshortcuts={doneKeys && "Shift+Enter"}
              onClick={() => store.stopEditing()}
            >
              Done
            </button>
          ) : null}
          <button
            type="button"
            class="icon-btn blip-menu-btn"
            aria-label="Message actions"
            aria-haspopup="menu"
            tabIndex={focused ? 0 : -1}
            onClick={openMenu}
          >
            <MoreIcon />
          </button>
        </header>
        <div ref={hostRef} class="blip-content" />
        {portals}
        {editing || ui.previews === null ? null : <WavePreviewList ui={ui} refs={waveLinks} />}
        <Reactions ui={ui} blipId={id} focused={focused} />
        {editing ? null : (
          // Always visible, so they are found; in the tab order of the
          // focused message only, so Tab does not stop at every message.
          <div class="blip-actions">
            <button type="button" class="blip-action" data-action="reply" tabIndex={focused ? 0 : -1} onClick={() => store.reply(id)}>
              <ReplyIcon />
              Reply
            </button>
            <button type="button" class="blip-action" data-action="edit" tabIndex={focused ? 0 : -1} onClick={() => store.startEditing(id)}>
              <EditIcon />
              Edit
            </button>
            {ui.reactions.canReact.value ? (
              <button
                type="button"
                class="blip-action"
                data-action="react"
                aria-haspopup="dialog"
                tabIndex={focused ? 0 : -1}
                onClick={(event) => {
                  const anchor = event.currentTarget as HTMLElement;
                  ui.reactionPicker.value = ui.reactionPicker.peek()?.blipId === id ? null : { blipId: id, anchor };
                }}
              >
                <ReactIcon />
                React
              </button>
            ) : null}
          </div>
        )}
      </article>
      {below.length > 0 ? (
        <div class="blip-replies">
          {tooDeep ? (
            <ThreadMore ui={ui} blipId={id} threadIds={below} />
          ) : (
            below.map((threadId) => (
              <ThreadItem key={threadId} id={threadId} placement="below" depth={flat ? depth : depth + 1} flat={flat} />
            ))
          )}
        </div>
      ) : null}
    </div>
  );
});

/** The button that folds a message of the conversation to one line, or unfolds it. */
function FoldToggle({ store, id, folded, focused }: { store: ConversationStore; id: string; folded: boolean; focused: boolean }) {
  return (
    <button
      type="button"
      class="blip-fold"
      aria-expanded={!folded}
      aria-label={folded ? "Unfold message" : "Fold message"}
      title={folded ? "Unfold message" : "Fold message"}
      data-fold-toggle={id}
      tabIndex={focused ? 0 : -1}
      onClick={(event) => {
        event.stopPropagation();
        store.toggleFolded(id);
      }}
    >
      <ChevronIcon />
    </button>
  );
}

/**
 * A folded message: one line with who wrote it, how its text starts, how
 * many replies it has and how many of them are unread. Its text and its
 * replies are not rendered until it is unfolded.
 */
const FoldedBlipItem = memo(function FoldedBlipItem({ id }: { id: string }) {
  const ui = useUi();
  const store = ui.store;
  const vm = store.blips.get(id);
  const mainRef = useRef<HTMLElement>(null);

  const focusRequest = vm?.focusRequest.value ?? null;
  useEffect(() => {
    const main = mainRef.current;
    if (vm === undefined || focusRequest === null || main === null) {
      return;
    }
    vm.focusRequest.value = null;
    if (focusRequest.dom) {
      const active = document.activeElement;
      if (active === null || active.closest("[data-blip-id]") !== main) {
        main.focus({ preventScroll: true });
      }
    }
    if (focusRequest.scroll) {
      scrollIntoView(main, focusRequest.block);
    }
  }, [focusRequest]);

  if (vm === undefined) {
    return null;
  }
  vm.meta.value;
  const focused = vm.focused.value;
  const ownUnread = vm.unread.value;
  const tabStop = focused || (store.isRootBlip(id) && store.focusedId.value === null);
  const header = blipHeader(ui, id);
  const now = Date.now();
  const time = header.time === 0 ? now : header.time;
  const replies = store.replyCounts(id);
  const unread = replies.unread + (ownUnread ? 1 : 0);
  const summary = store.summaryOf(id);
  const repliesText = replies.total === 0 ? "" : `, ${replies.total} ${replies.total === 1 ? "reply" : "replies"}`;
  const label = `Folded message: ${header.names}, ${formatFullDate(time)}${repliesText}${unread > 0 ? `, ${unread} unread` : ""}`;

  const classes = ["blip-main", "blip-folded"];
  if (focused) {
    classes.push("blip-focused");
  }
  if (unread > 0) {
    classes.push("blip-unread");
  }

  return (
    <div class="blip" role="listitem">
      <article
        ref={mainRef}
        class={classes.join(" ")}
        data-blip-id={id}
        data-folded="true"
        tabIndex={tabStop ? 0 : -1}
        aria-label={label}
        aria-current={focused ? "true" : undefined}
        onClick={(event) => {
          // The line itself unfolds; its buttons do what they say.
          if ((event.target as HTMLElement).closest("button, a") === null) {
            store.setFolded(id, false);
          }
        }}
      >
        <header class="blip-meta">
          <FoldToggle store={store} id={id} folded focused={focused} />
          {header.avatar !== null ? (
            <Avatar profiles={ui.profiles} address={header.avatar} decorative class="blip-avatar" />
          ) : (
            <span class="avatar blip-avatar" />
          )}
          <span class="blip-names">{header.names}</span>
          <span class="blip-summary">{summary}</span>
          {replies.total > 0 || unread > 0 ? (
            <span class={`blip-fold-count${unread > 0 ? " blip-fold-count-unread" : ""}`} aria-hidden="true">
              <ReplyIcon />
              {replies.total}
              {unread > 0 ? <span class="thread-count-unread">({unread})</span> : null}
            </span>
          ) : null}
          <time class="blip-time" dateTime={new Date(time).toISOString()} title={formatFullDate(time)}>
            {formatPastDate(time, now)}
          </time>
          <button
            type="button"
            class="icon-btn blip-menu-btn"
            aria-label="Message actions"
            aria-haspopup="menu"
            tabIndex={focused ? 0 : -1}
            onClick={(event) => {
              const anchor = event.currentTarget as HTMLElement;
              ui.menu.value = ui.menu.peek()?.blipId === id ? null : { blipId: id, anchor };
            }}
          >
            <MoreIcon />
          </button>
        </header>
      </article>
    </div>
  );
});

/** A message of the conversation itself: folded to a line, or in full. */
const RootBlipItem = memo(function RootBlipItem({ id, last }: { id: string; last: boolean }) {
  const ui = useUi();
  const folded = ui.store.blips.get(id)?.folded.value ?? false;
  return folded ? <FoldedBlipItem id={id} /> : <BlipItem id={id} depth={0} last={last} />;
});

/** The toggle of a reply thread: its blip count and how many are unread (`CollapsibleBuilder`). */
function ThreadToggle({ store, id }: { store: ConversationStore; id: string }) {
  const vm = store.threads.get(id);
  if (vm === undefined) {
    return null;
  }
  const collapsed = vm.collapsed.value;
  const total = vm.total.value;
  const unread = vm.unread.value;
  const what = `${total} ${total === 1 ? "reply" : "replies"}${unread > 0 ? `, ${unread} unread` : ""}`;
  return (
    <button
      type="button"
      class={`thread-toggle${unread > 0 ? " thread-toggle-unread" : ""}`}
      aria-expanded={!collapsed}
      aria-label={`${collapsed ? "Expand" : "Collapse"} thread: ${what}`}
      title={collapsed ? "Expand thread" : "Collapse thread"}
      data-thread-toggle={id}
      onClick={() => store.toggleCollapsed(id)}
    >
      <ChevronIcon />
      <span class="thread-count">{total}</span>
      {unread > 0 ? <span class="thread-count-unread">({unread})</span> : null}
    </button>
  );
}

/** Hide the continuation while the thread's last message is being edited. */
function canContinue(store: ConversationStore, id: string): boolean {
  const vm = store.threads.get(id);
  if (vm === undefined) {
    return false;
  }
  const blips = vm.blipIds.value;
  const editing = store.editingId.value;
  return editing === null || blips[blips.length - 1] !== editing;
}

/** Below the scroll area so a new message is always within reach. */
export function NewMessage() {
  const { store, zoom } = useUi();
  if (zoom.value !== null || !canContinue(store, ROOT_THREAD)) {
    return null;
  }
  return (
    <button type="button" class="reply-box" onClick={() => store.continueThread(ROOT_THREAD)}>
      New message
    </button>
  );
}

function ReplyIndicator({ store, id }: { store: ConversationStore; id: string }) {
  if (!canContinue(store, id)) {
    return null;
  }
  return (
    <div class="thread-end" role="listitem">
      <button
        type="button"
        class="continuation"
        aria-label="Continue this thread"
        title="Continue this thread"
        onClick={() => store.continueThread(id)}
      >
        <PlusIcon />
        <span class="continuation-bar" />
      </button>
    </div>
  );
}

export interface ThreadItemProps {
  readonly id: string;
  /** Where the thread is shown: the conversation itself, at an anchor in a blip, or below a blip. */
  readonly placement: "root" | "inline" | "below";
  /** How many levels of replies the thread is below the root of the view. */
  readonly depth: number;
  /** Shown without indentation, in line with the parent blip. */
  readonly flat?: boolean;
}

export const ThreadItem = memo(function ThreadItem({ id, placement, depth, flat }: ThreadItemProps) {
  const ui = useUi();
  const store = ui.store;
  const vm = store.threads.get(id);
  if (vm === undefined) {
    return null;
  }
  const blipIds = vm.blipIds.value;
  const blips = blipIds.map((blipId, index) =>
    placement === "root" ? (
      <RootBlipItem key={blipId} id={blipId} last={index === blipIds.length - 1} />
    ) : (
      <BlipItem key={blipId} id={blipId} depth={depth} last={index === blipIds.length - 1} />
    ),
  );
  if (placement === "root") {
    return (
      <div class="thread thread-root" role="list" aria-label="Messages">
        {blips}
      </div>
    );
  }
  if (blipIds.length === 0) {
    return null;
  }
  const collapsed = vm.collapsed.value;
  return (
    <div
      class={`thread thread-reply thread-${placement}${flat === true ? " thread-flat" : ""}${collapsed ? " thread-collapsed" : ""}`}
      data-thread-id={id}
    >
      <ThreadToggle store={store} id={id} />
      {collapsed ? null : (
        <div class="thread-body" role="list" aria-label="Replies">
          {blips}
          {/* The thread around a flat one ends at the same place: one indicator. */}
          {flat === true ? null : <ReplyIndicator store={store} id={id} />}
        </div>
      )}
    </div>
  );
});

/**
 * The conversation: all of it, or the part below the blip the view is
 * rooted on, with the way back up.
 */
export function ConversationView() {
  const ui = useUi();
  const store = ui.store;
  const zoom = ui.zoom.value;
  if (zoom === null || !store.blips.has(zoom)) {
    return <ThreadItem id={ROOT_THREAD} placement="root" depth={0} />;
  }
  // One step up: the root that shows this blip from the whole conversation.
  const flat = ui.flatten.value ? (threadId: string) => isFlatThread(store, threadId) : undefined;
  const up = viewRootFor(store, zoom, null, ui.maxDepth.value, flat);
  return (
    <>
      <div class="zoom-bar">
        <button
          type="button"
          class="btn btn-ghost zoom-back"
          onClick={() => {
            ui.zoom.value = up;
            store.focus(zoom);
          }}
        >
          <BackIcon />
          {up === null ? "Whole conversation" : "Up the thread"}
        </button>
      </div>
      <div class="thread thread-root thread-zoomed" role="list" aria-label="Messages">
        <BlipItem key={zoom} id={zoom} depth={0} last={false} />
      </div>
    </>
  );
}

export type { BlipVM };

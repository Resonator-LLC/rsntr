// An open wave: header, participants, toolbar, the conversation and the
// tags, with the keyboard and mouse handling of the focus frame.
//
// Key bindings follow the Apache Wave web client
// (`FocusFrameController`: up/down move the frame, space/shift-space go to
// the next/previous unread blip; `EditController`: enter and ctrl-enter
// reply, shift-enter continues the thread, ctrl-e edits, shift-delete
// deletes; `EditSession`: shift-enter and escape end an edit session).

import { Announcer } from "./announce";
import type { DirectoryEntry, ProbeResult } from "../../net/http";
import { effect, signal } from "@preact/signals";
import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import type { ComponentChildren } from "preact";

import type { OpenWave } from "../../client";
import { InvalidIdError, ModernIdSerialiser, WaveRef, type WaveletId } from "../../model/id";
import type { StreamHandle, StreamHandlers } from "../../net";
import type { AttachmentService } from "../../net/http";
import type {
  AppEventRequest,
  AppEventResponse,
  AppMediaRequest,
  AppOpenRequest,
  AppRtcRequest,
  AppRtcResponse,
  AppUpdate,
} from "../../wire";
import { noteAllowed, type WaveAppsUi } from "../waveapps/AppView";
import type { WaveTarget } from "./target";
import type { ProfileStore } from "../profiles/profileStore";
import { shiftEnterEndsEdit } from "../editor/shortcuts";
import { AttachmentIdGenerator, WaveAttachments } from "./attachments";
import { BlipMenu, Dialogs, HeldBar, ParticipantCard, ParticipantsBar, ReactionPicker, TagsBar, Toolbar } from "./chrome";
import { ConversationView, NewMessage } from "./Conversation";
import { type WaveUi, WaveUiContext } from "./context";
import { BackIcon } from "./icons";
import { LazyActivator } from "./lazyViews";
import { MentionPopup } from "./MentionPopup";
import { pendingThread } from "./pendingThread";
import { PUBLIC_WAVELET, type PublicWavesUi, watchPublicPlaces } from "./publicWave";
import { ReactionStore, waveReactionSource } from "./reactions";
import { ConversationStore, type StoreOptions } from "./store";
import { type BlipViewFactory, defaultBlipViewFactory } from "./viewFactory";
import { waveRefOfUrl } from "./waveLinks";
import { DEFAULT_MAX_DEPTH, flattensAtWidth, isFlatThread, maxDepthForWidth, viewRootFor } from "./zoom";
import type { WavePreviews } from "./wavePreviews";
import type { Digest } from "../../wire/search";

/** How long changes are gathered before the shell is told (`onWaveChanged`). */
export const CHANGE_DEBOUNCE_MS = 500;

export interface WaveViewProps {
  readonly wave: OpenWave;
  readonly profiles: ProfileStore;
  /** The conversation to show, as a serialised wavelet id; default: the root conversation. */
  readonly waveletId: string | null;
  /** The blip to focus (a deep link). */
  readonly blipId: string | null;
  /** Start editing the root blip (a wave created a moment ago). */
  readonly startEditing: boolean;
  readonly viewer: string | null;
  readonly localDomain: string | null;
  /** Looks up accounts of this server to suggest as participants. */
  readonly directory?: (query: string) => Promise<readonly DirectoryEntry[]>;
  /**
   * Set if the server federates: asks whether an address of another domain
   * can be added. Attachment ids then name the domain.
   */
  readonly probe?: (address: string) => Promise<ProbeResult>;
  readonly attachmentService: AttachmentService | null;
  /** Opens wave apps over the session's socket; without it apps show as chips. */
  readonly apps?: {
    open(request: AppOpenRequest, handlers: StreamHandlers<AppUpdate>): StreamHandle;
    event(request: AppEventRequest): Promise<AppEventResponse>;
    media(request: AppMediaRequest): Promise<AppEventResponse>;
    rtc(request: AppRtcRequest): Promise<AppRtcResponse>;
  } | null;
  /** The seed of the session's id generator, for attachment ids. */
  readonly idSeed: string | null;
  readonly onClose: () => void;
  readonly onWaveChanged: () => void;
  readonly onNavigate: (target: WaveTarget) => void;
  readonly linkFor: (target: WaveTarget) => string;
  readonly moveMessage?: NonNullable<StoreOptions["moveMessage"]>;
  /**
   * Another wave of the user, open until released: where a message held
   * for Copy or Move is pasted from. Without it only this wave's are.
   */
  readonly borrowWave?: (waveId: string) => Promise<{ readonly wave: OpenWave; release(): void }>;
  /**
   * Sets or removes the user's emoji reaction to a blip of a conversation
   * of this wave (`WaveApi.setReaction`); without it reactions are only shown.
   */
  readonly setReaction?: (waveletId: string, blipId: string, emoji: string, on: boolean) => Promise<number>;
  /**
   * Asks and sets whether anyone can read this wave on the user's server
   * (`WaveApi.publicState`); without it the Share dialog has no such part.
   */
  readonly publicWaves?: PublicWavesUi;
  /** Finds waves to link to; without it the editor has no wave chooser. */
  readonly searchWaves?: (query: string) => Promise<readonly Digest[]>;
  /** The server answers at `/w+<id>` for its waves: links to them are given in that form. */
  readonly shortLinks?: boolean;
  /** The previews of the waves messages link to; without it links have none. */
  readonly previews?: WavePreviews | null;
  /** Default: the editor. */
  readonly createView?: BlipViewFactory;
  /** Render every blip document at once (tests). */
  readonly eagerViews?: boolean;
  /** Shown under the toolbar (such as "continue as new wave"). */
  readonly notice?: ComponentChildren;
  /** Buttons of the host for the read toolbar, shown after Link. */
  readonly tools?: ComponentChildren;
}

/** The key of `m/gadgets` that allows a gadget's app: the app id allowed. */
export const APP_GRANT_KEY = "allowed";

function waveAppsUi(
  socket: NonNullable<WaveViewProps["apps"]>,
  waveId: string,
  wave: OpenWave,
  attachments: WaveAttachments | null,
  dialog: WaveUi["dialog"],
): WaveAppsUi {
  return {
    waveId,
    open: (request, handlers) => socket.open(request, handlers),
    event: (request) => socket.event(request),
    media: (request) => socket.media(request),
    rtc: (request) => socket.rtc(request),
    allow: (gadgetId, appId) => {
      noteAllowed(gadgetId);
      wave.writeSupplement((s) => s.setGadgetState(gadgetId, APP_GRANT_KEY, appId));
    },
    attachmentUrl: (id) => attachments?.attachmentUrl(id) ?? null,
    showLog: (gadgetId, name) => {
      dialog.value = { kind: "appLog", gadgetId, name };
    },
  };
}

function parseWaveletId(serialised: string | null): WaveletId | null {
  if (serialised === null) {
    return null;
  }
  try {
    return ModernIdSerialiser.INSTANCE.deserialiseWaveletId(serialised);
  } catch (error) {
    if (error instanceof InvalidIdError) {
      return null;
    }
    throw error;
  }
}

/** The route a `link/wave` value names (a wave id or a waveref), or null. */
function routeOfWaveLink(value: string): WaveTarget | null {
  try {
    const ref = WaveRef.decodeFromPath(value);
    const serialiser = ModernIdSerialiser.INSTANCE;
    return {
      waveId: serialiser.serialiseWaveId(ref.waveId),
      waveletId: ref.waveletId !== null ? serialiser.serialiseWaveletId(ref.waveletId) : null,
      blipId: ref.documentId,
    };
  } catch {
    return null;
  }
}

/** The live region of messages others add (its own component: an announcement re-renders only it). */
function Announcements() {
  const ui = useContext(WaveUiContext);
  if (ui === null) {
    return null;
  }
  return (
    <div class="visually-hidden" role="status" aria-live="polite" data-testid="wave-announcer">
      {ui.announcer.text.value}
    </div>
  );
}

function isTyping(target: Element): boolean {
  return (
    target.closest(
      "input, textarea, select, video, [contenteditable='true'], [contenteditable=''], [role='textbox'], [role='menu'], dialog",
    ) !== null
  );
}

export function WaveView(props: WaveViewProps) {
  const { wave } = props;
  const [generation, setGeneration] = useState(0);
  const propsRef = useRef(props);
  propsRef.current = props;
  const changeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hrefRoutes = useRef(new Map<string, WaveTarget>());

  // The conversation is rebuilt when its wavelet is replaced or appears.
  useEffect(() => {
    const bump = (): void => setGeneration((g) => g + 1);
    const offs = [
      wave.events.on("waveletReset", bump),
      wave.conversations.events.on("conversationAdded", bump),
      wave.conversations.events.on("conversationRemoved", bump),
    ];
    return () => offs.forEach((off) => off());
  }, [wave]);

  /** Stops following where the wave is public. */
  const unwatchPublic = useRef<() => void>(() => {});
  const ui = useMemo((): WaveUi | null => {
    const waveletId = parseWaveletId(props.waveletId);
    const target = waveletId !== null && wave.view.wavelet(waveletId) !== null ? { waveletId } : {};
    const observable = wave.observe(target);
    if (observable === null) {
      return null;
    }
    const notify = (): void => {
      if (changeTimer.current === null) {
        changeTimer.current = setTimeout(() => {
          changeTimer.current = null;
          propsRef.current.onWaveChanged();
        }, CHANGE_DEBOUNCE_MS);
      }
    };
    // Messages others add, for screen readers; described once they are in the structure.
    let storeRef: ConversationStore | null = null;
    const announcer = new Announcer({
      viewer: props.viewer,
      name: (address) => props.profiles.get(address).name,
      describe: (blipId) => {
        const meta = storeRef?.blipMeta(blipId);
        if (storeRef === null || meta === null || meta === undefined) {
          return null;
        }
        const threadId = storeRef.threadOf(blipId);
        const parent = threadId === null ? null : storeRef.parentBlipOf(threadId);
        return { author: meta.author, parentAuthor: parent === null ? null : (storeRef.blipMeta(parent)?.author ?? null) };
      },
    });
    const federation =
      props.probe !== undefined && props.localDomain !== null ? { localDomain: props.localDomain } : null;
    const attachments =
      props.attachmentService !== null
        ? new WaveAttachments(props.attachmentService, wave.waveId, federation)
        : null;
    const idGenerator =
      props.idSeed !== null && props.localDomain !== null
        ? new AttachmentIdGenerator(props.localDomain, props.idSeed, true)
        : new AttachmentIdGenerator("local", Math.random().toString(36).slice(2, 12));
    const service = props.attachmentService;
    const store = new ConversationStore(wave, observable, {
      onChanged: notify,
      onRemoteBlipAdded: (blipId) => announcer.add(blipId),
      onWaveDeleted: () => propsRef.current.onClose(),
      ...(props.moveMessage ? { moveMessage: props.moveMessage } : {}),
      ...(props.borrowWave !== undefined ? { borrowWave: props.borrowWave } : {}),
      // A pasted message's files: read from their wave, uploaded again as files of this one.
      ...(service !== null && attachments !== null
        ? {
            copyAttachment: async (fromWaveId: string, attachmentId: string): Promise<string> => {
              const from = new WaveAttachments(service, ModernIdSerialiser.INSTANCE.deserialiseWaveId(fromWaveId), federation);
              const [info, response] = await Promise.all([
                from.info(attachmentId),
                fetch(from.attachmentUrl(attachmentId), { credentials: "include" }),
              ]);
              if (!response.ok) {
                throw new Error(`status ${response.status}`);
              }
              const id = idGenerator.next();
              await attachments.upload(id, await response.blob(), info?.fileName ?? "file");
              return id;
            },
          }
        : {}),
    });
    storeRef = store;
    const serialiser = ModernIdSerialiser.INSTANCE;
    const waveIdString = serialiser.serialiseWaveId(wave.waveId);
    const waveletIdString = serialiser.serialiseWaveletId(store.waveletId);
    const setReaction = props.setReaction;
    const reactions = new ReactionStore({
      source: waveReactionSource(wave, store.waveletId),
      viewer: props.viewer,
      send:
        setReaction !== undefined
          ? (blipId, emoji, on) => setReaction(waveletIdString, blipId, emoji, on)
          : null,
      hosted: props.localDomain !== null && wave.waveId.domain === props.localDomain,
      onRefused: (message) => {
        store.error.value = message;
      },
    });
    const mentionKeys: WaveUi["mentionKeys"] = { current: null };
    const dialog: WaveUi["dialog"] = signal(null);
    const publicPlaces: WaveUi["publicPlaces"] = signal([]);
    unwatchPublic.current();
    unwatchPublic.current = watchPublicPlaces(wave, store.waveletId, (places) => {
      publicPlaces.value = places;
    });
    return {
      store,
      announcer,
      profiles: props.profiles,
      createView: props.createView ?? defaultBlipViewFactory,
      lazy: new LazyActivator({ root: null, eager: props.eagerViews === true }),
      attachments,
      apps:
        props.apps !== undefined && props.apps !== null
          ? waveAppsUi(props.apps, waveIdString, wave, attachments, dialog)
          : null,
      newAttachmentId: () => idGenerator.next(),
      viewer: props.viewer,
      localDomain: props.localDomain,
      directory: props.directory ?? null,
      probe: props.probe ?? null,
      reactions,
      // The root conversation is what a public page shows.
      publicWaves: store.waveletId.id === PUBLIC_WAVELET ? (props.publicWaves ?? null) : null,
      publicPlaces,
      reactionPicker: signal(null),
      menu: signal(null),
      participantCard: signal(null),
      dialog,
      zoom: signal(null),
      maxDepth: signal(DEFAULT_MAX_DEPTH),
      flatten: signal(false),
      waveLinkHref: (value) => {
        const route = routeOfWaveLink(value);
        if (route === null) {
          return `#${value}`;
        }
        const href = propsRef.current.linkFor(route);
        hrefRoutes.current.set(href, route);
        return href;
      },
      waveRefOf: (href) =>
        typeof location === "undefined"
          ? null
          : waveRefOfUrl(href, { origin: location.origin, localDomain: propsRef.current.localDomain }),
      waveId: waveIdString,
      previews: props.previews ?? null,
      searchWaves: props.searchWaves ?? null,
      linkForWave: () => {
        const current = propsRef.current;
        const short =
          current.shortLinks === true &&
          typeof location !== "undefined" &&
          wave.waveId.domain === current.localDomain &&
          wave.waveId.id.startsWith("w+");
        return short
          ? `${location.origin}/${wave.waveId.id}`
          : current.linkFor({ waveId: waveIdString, waveletId: null, blipId: null });
      },
      linkForBlip: (blipId) =>
        propsRef.current.linkFor({ waveId: waveIdString, waveletId: waveletIdString, blipId }),
      mentionKeys,
      onEditorKeyDown: (event) => {
        if (mentionKeys.current?.(event) === true) {
          return true;
        }
        // Ctrl+Shift+K: choose a wave to link to.
        if (
          props.searchWaves !== undefined &&
          event.key.toLowerCase() === "k" &&
          event.shiftKey &&
          (event.ctrlKey || event.metaKey) &&
          !event.altKey &&
          !event.isComposing
        ) {
          event.preventDefault();
          event.stopPropagation();
          dialog.value = { kind: "waveLink" };
          return true;
        }
        // Shift+Enter ends the edit only where a hardware keyboard is the
        // rule: on-screen keyboards shift a new line's first key (iOS sends
        // the Enter after an Enter as Shift+Enter), so there Enter only
        // ever makes lines and Done ends the edit.
        const shiftEnterEnds = event.key === "Enter" && event.shiftKey && shiftEnterEndsEdit();
        if (shiftEnterEnds || event.key === "Escape") {
          if (event.isComposing) {
            return false;
          }
          event.preventDefault();
          event.stopPropagation();
          store.stopEditing();
          return true;
        }
        return false;
      },
    };
  }, [wave, generation, props.waveletId]);

  useEffect(() => {
    if (ui === null) {
      return;
    }
    return () => {
      ui.store.dispose();
      ui.reactions.dispose();
      unwatchPublic.current();
      ui.announcer.dispose();
      ui.lazy.dispose();
    };
  }, [ui]);

  useEffect(
    () => () => {
      if (changeTimer.current !== null) {
        clearTimeout(changeTimer.current);
        changeTimer.current = null;
        // What was pending is still worth telling.
        propsRef.current.onWaveChanged();
      }
    },
    [],
  );

  const store = ui?.store ?? null;
  const hasConversation = store?.hasConversation.value ?? false;

  // The browser tab is named after the open wave; the wave's name first,
  // as tabs cut names off at the end.
  useEffect(() => {
    if (ui === null || typeof document === "undefined") {
      return;
    }
    const app = document.title;
    const stop = effect(() => {
      const title = ui.store.title.value;
      document.title = ui.store.hasConversation.value ? `${title === "" ? "Untitled wave" : title} - ${app}` : app;
    });
    return () => {
      stop();
      document.title = app;
    };
  }, [ui]);

  // The view is rooted so that the focused blip is shown (see `zoom.ts`).
  useEffect(() => {
    if (ui === null) {
      return;
    }
    return effect(() => {
      const focused = ui.store.focusedId.value;
      const maxDepth = ui.maxDepth.value;
      const flat = ui.flatten.value ? (threadId: string) => isFlatThread(ui.store, threadId) : undefined;
      const zoom = ui.zoom.peek();
      const current = zoom !== null && ui.store.blips.has(zoom) ? zoom : null;
      ui.zoom.value =
        focused !== null && ui.store.blips.has(focused)
          ? viewRootFor(ui.store, focused, current, maxDepth, flat)
          : current;
    });
  }, [ui]);

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const controlsRef = useRef<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    const scroll = scrollRef.current;
    const controls = controlsRef.current;
    const clip = controls?.parentElement;
    const panel = scroll?.parentElement;
    if (!ui || !scroll || !controls || !clip || !panel) return;

    // Opening a wave can scroll to an unread message or a deep link.
    // Wait for input in the conversation before hiding its controls.
    let reading = false;
    let pinned = false;
    let last = scroll.scrollTop;
    let hidden = 0;
    const reveal = () => {
      if (hidden === 0) return;
      hidden = 0;
      clip.removeAttribute("data-hiding");
      panel.style.removeProperty("--wave-hidden");
    };
    const begin = () => {
      reading = !pinned;
    };
    const reset = () => {
      reading = false;
      last = scroll.scrollTop;
      reveal();
    };
    const stop = effect(() => {
      pinned = ui.store.editingId.value !== null || ui.dialog.value !== null || ui.participantCard.value !== null ||
        ui.menu.value !== null || ui.reactionPicker.value !== null;
      if (pinned) reset();
    });
    const onScroll = () => {
      const max = scroll.scrollHeight - scroll.clientHeight;
      const top = Math.max(0, Math.min(scroll.scrollTop, max));
      const down = top - Math.min(last, max);
      if (!reading || top === 0 || controls.matches(":focus-within")) {
        reveal();
      } else if (down > 0) {
        // If a downward gesture interrupts a reveal, start from the
        // visible part of the header, wherever the animation got to.
        const height = controls.getBoundingClientRect().height;
        const from = hidden || height - clip.getBoundingClientRect().height;
        const next = Math.min(height, top, from + down);
        if (next !== hidden) {
          hidden = next;
          clip.setAttribute("data-hiding", "");
          panel.style.setProperty("--wave-hidden", `${hidden}px`);
        }
      } else if (hidden > 0) {
        if (down > -8) return;
        reveal();
      }
      last = top;
    };
    const resize = typeof ResizeObserver === "function" ? new ResizeObserver(reset) : null;
    resize?.observe(controls);
    scroll.addEventListener("wheel", begin, { passive: true });
    scroll.addEventListener("pointerdown", begin);
    scroll.addEventListener("keydown", reset);
    scroll.addEventListener("scroll", onScroll);
    controls.addEventListener("focusin", reset);
    return () => {
      stop();
      resize?.disconnect();
      reset();
      scroll.removeEventListener("wheel", begin);
      scroll.removeEventListener("pointerdown", begin);
      scroll.removeEventListener("keydown", reset);
      scroll.removeEventListener("scroll", onScroll);
      controls.removeEventListener("focusin", reset);
    };
  }, [ui, hasConversation]);

  // The narrower the conversation, the fewer levels of replies it shows.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (ui === null || el === null || typeof ResizeObserver !== "function") {
      return;
    }
    const measure = (): void => {
      const width = el.clientWidth;
      const rem = Number.parseFloat(getComputedStyle(document.documentElement).fontSize);
      if (width > 0 && rem > 0) {
        ui.maxDepth.value = maxDepthForWidth(width / rem);
        ui.flatten.value = flattensAtWidth(width / rem);
      }
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [ui, hasConversation]);

  // "New wave": edit the root blip (`StagesProvider.initNewWave`). Once per wave.
  const startedFor = useRef<OpenWave | null>(null);
  useEffect(() => {
    if (store === null || !props.startEditing || startedFor.current === wave) {
      return;
    }
    const root = store.rootBlipId();
    if (root !== null) {
      startedFor.current = wave;
      store.startEditing(root);
    }
  }, [store, props.startEditing, hasConversation]);

  // A deep link focuses its blip (`StagesProvider.handleExistingWave`).
  useEffect(() => {
    if (store === null || props.blipId === null) {
      return;
    }
    if (store.blips.has(props.blipId) && store.editingId.peek() === null) {
      store.focus(props.blipId);
    }
  }, [store, props.blipId, hasConversation]);

  // A wave opens where the user stopped reading: at its first unread
  // message. Once per wave; a link to a message and a new wave go first.
  const openedFor = useRef<OpenWave | null>(null);
  useEffect(() => {
    if (store === null || !hasConversation || openedFor.current === wave) {
      return;
    }
    openedFor.current = wave;
    if (props.blipId === null && !props.startEditing) {
      store.openAtUnread();
    }
  }, [store, hasConversation]);

  const header = (title: string, tags?: ComponentChildren) => (
    <header class="wave-header">
      <button type="button" class="icon-btn wave-back" aria-label="Back to the list of waves" onClick={props.onClose}>
        <BackIcon />
      </button>
      <h2 class={`wave-title${title === "" ? " wave-title-empty" : ""}`}>{title === "" ? "Untitled wave" : title}</h2>
      {tags}
    </header>
  );

  if (ui === null || store === null || !hasConversation) {
    return (
      <section class="wave-panel" aria-label="Wave">
        {header("")}
        <div class="wave-state" role="status">
          <p class="wave-state-title">Wave not found</p>
          <p>This wave does not exist, or you do not have access to it.</p>
        </div>
      </section>
    );
  }

  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.defaultPrevented || event.isComposing || !(event.target instanceof Element)) {
      return;
    }
    const target = event.target;
    if (isTyping(target)) {
      return;
    }
    if (event.altKey) {
      // Alt+Up and Alt+Down move the message itself, as they move a note
      // in Notes.
      const direction = event.key === "ArrowUp" ? "up" : event.key === "ArrowDown" ? "down" : null;
      const blipId = store.focusedId.peek();
      if (direction === null || blipId === null || event.ctrlKey || event.metaKey || event.shiftKey) {
        return;
      }
      event.preventDefault();
      store.shift(blipId, direction);
      return;
    }
    const operable = target.closest("button, a[href], summary") !== null;
    const focused = store.focusedId.peek();
    const command = event.ctrlKey || event.metaKey;
    let handled = true;
    switch (event.key) {
      case "ArrowUp":
        if (command || event.shiftKey) {
          return;
        }
        store.moveUp();
        break;
      case "ArrowDown":
        if (command || event.shiftKey) {
          return;
        }
        store.moveDown();
        break;
      case " ":
        if (command || operable) {
          return;
        }
        if (event.shiftKey) {
          store.focusPrevious();
        } else {
          store.nextUnread();
        }
        break;
      case "ArrowLeft":
      case "ArrowRight": {
        // Left folds the message of the conversation the frame is on,
        // Right unfolds it.
        const fold = event.key === "ArrowLeft";
        if (
          command ||
          event.shiftKey ||
          operable ||
          focused === null ||
          ui.zoom.peek() !== null ||
          !store.canFold(focused) ||
          (store.blips.get(focused)?.folded.peek() ?? false) === fold
        ) {
          return;
        }
        store.setFolded(focused, fold);
        break;
      }
      case "Enter":
        if (operable || focused === null || event.metaKey) {
          return;
        }
        if (!event.shiftKey && store.blips.get(focused)?.folded.peek() === true) {
          store.setFolded(focused, false);
          break;
        }
        if (event.shiftKey) {
          const threadId = store.threadOf(focused);
          if (threadId !== null) {
            store.continueThread(threadId);
          }
        } else {
          store.reply(focused);
        }
        break;
      case "e":
      case "E":
        if (!event.ctrlKey || event.metaKey || event.shiftKey || focused === null) {
          return;
        }
        store.startEditing(focused);
        break;
      case "Escape":
        // Lets go of a message held for Copy or Move.
        if (pendingThread.peek() === null || store.pasting.peek()) {
          return;
        }
        pendingThread.value = null;
        break;
      case "Delete":
        if (!event.shiftKey || command || focused === null) {
          return;
        }
        ui.dialog.value = { kind: "delete", blipId: focused };
        break;
      default:
        handled = false;
    }
    if (handled) {
      event.preventDefault();
    }
  };

  const blipOf = (target: EventTarget | null): string | null =>
    target instanceof Element ? (target.closest("[data-blip-id]")?.getAttribute("data-blip-id") ?? null) : null;

  // `FocusFrameController.onMouseDown`: a press on a blip focuses it, without scrolling.
  // Not during an edit: moving the frame would end the edit, and only Done
  // (or its keys) ends one, never a press beside the edit box.
  const onMouseDown = (event: MouseEvent): void => {
    if (event.button !== 0 || store.editingId.peek() !== null) {
      return;
    }
    const blipId = blipOf(event.target);
    if (blipId !== null) {
      store.focus(blipId, { scroll: false, dom: false });
    }
  };

  // The frame follows the keyboard focus (tabbing to a link of another blip).
  const onFocusIn = (event: FocusEvent): void => {
    const blipId = blipOf(event.target);
    if (blipId !== null && blipId !== store.focusedId.peek() && store.editingId.peek() === null) {
      store.focus(blipId, { scroll: false, dom: false });
    }
  };

  // Links to waves navigate within the app.
  const onClick = (event: MouseEvent): void => {
    if (event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) {
      return;
    }
    const link = event.target instanceof Element ? event.target.closest("a[href]") : null;
    const route = link === null ? undefined : hrefRoutes.current.get(link.getAttribute("href") ?? "");
    if (route !== undefined) {
      event.preventDefault();
      props.onNavigate(route);
      // A link to a blip of this wave whose route is the current one
      // already (it was followed before): nothing changes, so the blip is
      // focused here. The press on the link focused the blip it is in.
      if (
        route.waveId === ui.waveId &&
        route.blipId !== null &&
        store.blips.has(route.blipId) &&
        store.editingId.peek() === null
      ) {
        store.focus(route.blipId);
      }
    }
  };

  const error = store.error.value;

  return (
    <WaveUiContext.Provider value={ui}>
      <section class="wave-panel" aria-label="Wave">
        <div class="wave-controls">
          <div class="wave-controls-inner" ref={controlsRef}>
            {header(store.title.value, <TagsBar />)}
            <ParticipantsBar />
            <Toolbar tools={props.tools} />
          </div>
        </div>
        {props.notice ?? null}
        {error !== null ? (
          <div class="notice notice-error wave-error" role="alert">
            <span>{error}</span>
            <button
              type="button"
              class="btn btn-ghost"
              onClick={() => {
                store.error.value = null;
              }}
            >
              Dismiss
            </button>
          </div>
        ) : null}
        <HeldBar />
        <div
          class="wave-scroll"
          ref={(el) => {
            scrollRef.current = el;
            if (el !== null) {
              ui.lazy.setRoot(el);
            }
          }}
          onKeyDown={onKeyDown}
          onMouseDown={onMouseDown}
          onFocusIn={onFocusIn}
          onClick={onClick}
        >
          <ConversationView />
        </div>
        <NewMessage />
        <BlipMenu />
        <ReactionPicker />
        <ParticipantCard />
        <Dialogs />
        <MentionPopup />
        <Announcements />
      </section>
    </WaveUiContext.Provider>
  );
}

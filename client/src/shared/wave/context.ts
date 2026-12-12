// What the components of the wave panel share.

import type { Announcer } from "./announce";
import type { Signal } from "@preact/signals";
import { createContext } from "preact";

import type { DirectoryEntry, ProbeResult } from "../../net/http";
import type { Digest } from "../../wire/search";
import type { ProfileStore } from "../profiles/profileStore";
import type { WaveAppsUi } from "../waveapps/AppView";
import type { WaveAttachments } from "./attachments";
import type { LazyActivator } from "./lazyViews";
import type { ReactionStore } from "./reactions";
import type { PublicPlace, PublicWavesUi } from "./publicWave";
import type { ConversationStore } from "./store";
import type { BlipViewFactory } from "./viewFactory";
import type { WavePreviews } from "./wavePreviews";

export type DialogState =
  | { readonly kind: "delete"; readonly blipId: string }
  /** The link to a blip, or to the wave. */
  | { readonly kind: "link"; readonly blipId: string | null }
  /** Choosing a wave to link to from the blip being edited. */
  | { readonly kind: "waveLink" }
  /** The people of the wave, its link and whether anyone can read it. */
  | { readonly kind: "share" }
  | { readonly kind: "removeSelf"; readonly address: string }
  | { readonly kind: "attachment"; readonly files: readonly File[] }
  | { readonly kind: "note"; readonly title: string; readonly text: string }
  | { readonly kind: "app"; readonly file: File }
  | { readonly kind: "appLog"; readonly gadgetId: string; readonly name: string };

export interface AnchoredState {
  readonly anchor: HTMLElement;
}

export interface WaveUi {
  readonly store: ConversationStore;
  /** Announces messages others add (the live region of the wave). */
  readonly announcer: Announcer;
  readonly profiles: ProfileStore;
  readonly createView: BlipViewFactory;
  readonly lazy: LazyActivator;
  /** Null if the session has no attachment service (tests). */
  readonly attachments: WaveAttachments | null;
  /** Null if the session cannot run wave apps (tests); gadgets with apps then show as chips. */
  readonly apps: WaveAppsUi | null;
  readonly newAttachmentId: () => string;
  /** The address of the signed-in user, if known. */
  readonly viewer: string | null;
  readonly localDomain: string | null;
  /** Looks up accounts of this server to suggest; null if unavailable. */
  readonly directory: ((query: string) => Promise<readonly DirectoryEntry[]>) | null;
  /** With federation: asks whether an address of another domain can be added; null without. */
  readonly probe: ((address: string) => Promise<ProbeResult>) | null;
  /** The emoji reactions of the conversation. */
  readonly reactions: ReactionStore;
  /** Asks and sets whether anyone can read the wave; null where the server has no public waves, or for a private reply. */
  readonly publicWaves: PublicWavesUi | null;
  /** The servers that show the wave to anyone, as the conversation says. */
  readonly publicPlaces: Signal<readonly PublicPlace[]>;
  /** The blip an emoji is being chosen for. */
  readonly reactionPicker: Signal<(AnchoredState & { readonly blipId: string }) | null>;
  /** The blip whose menu is open. */
  readonly menu: Signal<(AnchoredState & { readonly blipId: string }) | null>;
  /** The participant whose card is open. */
  readonly participantCard: Signal<(AnchoredState & { readonly address: string }) | null>;
  readonly dialog: Signal<DialogState | null>;
  /** The blip the view is rooted on (see `zoom.ts`); null: the whole conversation. */
  readonly zoom: Signal<string | null>;
  /** How many levels of replies are shown below the root of the view. */
  readonly maxDepth: Signal<number>;
  /** Whether threads that can be are shown flat (narrow screens; see `zoom.ts`). */
  readonly flatten: Signal<boolean>;
  /** The `href` of a `link/wave` annotation value. */
  readonly waveLinkHref: (value: string) => string;
  /** The waveref a web link points to, if it is a link to a wave. */
  readonly waveRefOf: (href: string) => string | null;
  /** The serialised id of the wave shown. */
  readonly waveId: string;
  /** The previews of linked waves; null if the session cannot search (tests). */
  readonly previews: WavePreviews | null;
  /** Waves of the user matching a search (the inbox for an empty one); null if the session cannot search. */
  readonly searchWaves: ((query: string) => Promise<readonly Digest[]>) | null;
  /** The absolute URL of this wave: the short link where the server has one. */
  readonly linkForWave: () => string;
  /** The absolute URL of a blip of this wave. */
  readonly linkForBlip: (blipId: string) => string;
  /** The keys that end an edit session; true if handled. */
  readonly onEditorKeyDown: (event: KeyboardEvent) => boolean;
  /** The `@mention` list's keys, asked first while it is open; true if handled. */
  readonly mentionKeys: { current: ((event: KeyboardEvent) => boolean) | null };
}

export const WaveUiContext = createContext<WaveUi | null>(null);

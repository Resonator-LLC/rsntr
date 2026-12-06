// Public waves (docs/public-waves.md): a participant makes a wave
// readable by anyone at `/p/<wave domain>/<wave id>` on their server, and
// may offer it to search engines. The server keeps that
// (`GET`/`POST /waves/public`); here it is asked and shown.
//
// So that every participant sees it, on every server, the server that
// shows a wave also says so in the conversation: the data document
// `public` holds one `<public at="<domain>" mode="link|indexed"/>` per
// server. It is only read here, and decides nothing.

import type { OpenWave } from "../../client";
import type { WaveletData } from "../../model/data";
import { DocView } from "../../model/doc";
import type { WaveletId } from "../../model/id";

export const PUBLIC_DOCUMENT_ID = "public";
/** The conversation that can be public: the root one. */
export const PUBLIC_WAVELET = "conv+root";

export type PublicMode = "off" | "link" | "indexed";

/** What a server answers about a wave. */
export interface PublicState {
  readonly mode: PublicMode;
  /** The path of the public page on that server. */
  readonly path: string;
  /** Whether "indexed" can be chosen there. */
  readonly indexing: boolean;
}

/** Asks and sets the public state of the wave shown, on the user's server. */
export interface PublicWavesUi {
  get(): Promise<PublicState>;
  set(mode: PublicMode): Promise<PublicState>;
}

/** A server that shows the wave to anyone. */
export interface PublicPlace {
  readonly at: string;
  readonly mode: "link" | "indexed";
}

/** Where the conversation says it is public, in the order of the document. */
export function readPublicPlaces(data: WaveletData): PublicPlace[] {
  const doc = data.document(PUBLIC_DOCUMENT_ID);
  if (doc === null) {
    return [];
  }
  const view = new DocView(doc.content);
  const out: PublicPlace[] = [];
  for (const element of view.childElements(view.root())) {
    const at = view.attribute(element, "at");
    const mode = view.attribute(element, "mode");
    if (
      !view.hasTag(element, "public") ||
      at === null ||
      at === "" ||
      (mode !== "link" && mode !== "indexed") ||
      out.some((place) => place.at === at)
    ) {
      continue;
    }
    out.push({ at, mode });
  }
  return out;
}

/** Calls back with the places now and whenever they may have changed; returns the unsubscribe. */
export function watchPublicPlaces(
  wave: OpenWave,
  conversation: WaveletId,
  changed: (places: readonly PublicPlace[]) => void,
): () => void {
  const wavelet = wave.view.wavelet(conversation);
  if (wavelet === null || conversation.id !== PUBLIC_WAVELET) {
    changed([]);
    return () => {};
  }
  let last = "";
  const read = (): void => {
    const places = readPublicPlaces(wavelet.data());
    const key = JSON.stringify(places);
    if (key !== last) {
      last = key;
      changed(places);
    }
  };
  changed([]);
  read();
  return wavelet.events.on("documentChanged", read);
}

/** "Public" and where, for the mark of a wave. */
export function describePublicPlaces(places: readonly PublicPlace[]): string {
  const servers = places.map((place) => place.at).join(", ");
  const indexed = places.some((place) => place.mode === "indexed");
  return `Anyone can read this wave at ${servers}${indexed ? ", and search engines may list it" : ""}.`;
}

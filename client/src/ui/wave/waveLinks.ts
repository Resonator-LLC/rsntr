// Web links that point to a wave.
//
// A wave has three addresses on the web: the client's fragment
// (`https://host/#domain/w+id`), the server's redirect
// (`https://host/waveref/domain/w+id`) and the short link
// (`https://host/w+id`, a wave of that host's domain). A link of one of
// these forms opens within the application and may show a preview.

import { ModernIdSerialiser, WaveRef } from "../../model/id";

export interface WaveLinkContext {
  /** The origin of this page, e.g. `https://rsntr.net`. */
  readonly origin: string;
  /** The domain of the server this page is served by, if known. */
  readonly localDomain: string | null;
}

/** The serialised wave id (`domain/w+id`) of a waveref path, or null. */
export function waveIdOfRef(ref: string): string | null {
  try {
    const waveId = WaveRef.decodeFromPath(ref).waveId;
    return waveId.id.startsWith("w+") && waveId.id.length > 2
      ? ModernIdSerialiser.INSTANCE.serialiseWaveId(waveId)
      : null;
  } catch {
    return null;
  }
}

/**
 * The waveref path (`domain/w+id`, or with `/~/conv+root/b+x`) a web link
 * points to, or null if the link is not a link to a wave.
 *
 * The link's host must be the wave's domain or this page's host: a page
 * of another site with a waveref in its fragment is that site's business.
 */
export function waveRefOfUrl(href: string, context: WaveLinkContext): string | null {
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    return null;
  }
  if (url.username !== "" || url.password !== "") {
    return null;
  }
  const sameOrigin = url.origin === context.origin;
  let ref: string;
  let hash: string;
  try {
    hash = decodeURI(url.hash);
  } catch {
    return null;
  }
  if (url.pathname === "/" && hash.length > 1) {
    // As the router reads it: `#/domain/w+id` and `#!domain/w+id` too.
    ref = hash.slice(1).replace(/^[!/]+/, "");
  } else if (url.pathname.startsWith("/waveref/") && hash === "") {
    ref = url.pathname.slice("/waveref/".length);
  } else if (/^\/w\+[^/]+$/.test(url.pathname) && hash === "") {
    const domain = sameOrigin ? context.localDomain : url.hostname;
    if (domain === null) {
      return null;
    }
    ref = `${domain}${url.pathname}`;
  } else {
    return null;
  }
  if (url.search !== "") {
    return null;
  }
  const waveId = waveIdOfRef(ref);
  if (waveId === null) {
    return null;
  }
  const domain = waveId.slice(0, waveId.indexOf("/"));
  return sameOrigin || url.hostname === domain ? ref : null;
}

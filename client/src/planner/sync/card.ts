// The info line of an item, as every Resonator client shows it: a blip of
// its own under the text,
//
//   Fri 2026-11-27 18:00, 1 h (Asia/Yerevan) | Cafe X | with Anna
//
// (the parts are joined by a middle dot, U+00B7, shown as | in comments).
// The text above it (the root blip) is all the user's; this blip is the
// planner's, rewritten when the fields change. An item with nothing to say
// in the line (a plain note) has no such blip.
//
// Lines written by planator, the app this came from, end in "open in
// Planator" and link to /planator/#wave=<id>. They are still read as the
// info line and left as they are until the item's fields change.
import * as conversation from "../../model/conversation";
import * as rdoc from "../../model/doc";
import * as docop from "../../model/docop";
import { SEPARATOR } from "../model/item";
import { FIELDS_DOC } from "./fields";

type MutableDocument = rdoc.MutableDocument;

const LINK = conversation.annotations.LINK_MANUAL;

// what a search finds the waves that are items by: the data document
export const ITEM_SEARCH = `doc:${FIELDS_DOC}`;

// ---- lines from before ----

export const LEGACY_LINK_PREFIX = "/planator/#wave=";
export const LEGACY_WORDS = "open in Planator";
// finds items on a server whose search does not know `doc:` yet
export const LEGACY_SEARCH = `"${LEGACY_WORDS}"`;

export const legacyLink = (waveId: string) => `${LEGACY_LINK_PREFIX}${encodeURIComponent(waveId)}`;

export function legacyCardText(summary: string): string {
  return summary
    ? `${summary}${SEPARATOR}${LEGACY_WORDS}`
    : LEGACY_WORDS.charAt(0).toUpperCase() + LEGACY_WORDS.slice(1);
}

// the wave a link of an old line points at, null for any other link
export function legacyLinkWave(link: string | null): string | null {
  if (!link?.startsWith(LEGACY_LINK_PREFIX)) return null;
  try {
    return decodeURIComponent(link.slice(LEGACY_LINK_PREFIX.length));
  } catch {
    return null;
  }
}

// ---- the line ----

// the line for an item's summary (model/item.ts); empty: no line
export const cardText = (summary: string) => summary;

export interface CardLine {
  text: string;
  link: string | null;
}

// the line says what it should: as written now, or as planator wrote it
export function cardSays(line: CardLine | null, summary: string): boolean {
  if (line === null) return summary === "";
  if (line.text === legacyCardText(summary)) return true;
  // an emptied line: of an item with nothing to say, whose blip was answered
  return line.text === cardText(summary) && (summary === "" || line.link === null);
}

function firstLine(view: rdoc.DocView): { start: number; end: number; text: string } | null {
  const body = conversation.blips.body(view);
  if (body === null) return null;
  const line = view.firstChildElement(body);
  if (line === null || !view.hasTag(line, rdoc.LINE_TAGNAME)) return null;
  const start = view.locationAfter(line);
  let end = start;
  let text = "";
  for (
    let node = view.nextSibling(line);
    node !== null && !(view.isElement(node) && view.hasTag(node, rdoc.LINE_TAGNAME));
    node = view.nextSibling(node)
  ) {
    if (view.isText(node)) text += view.text(node) ?? "";
    end = view.locationAfter(node);
  }
  return { start, end, text };
}

export function readCard(doc: docop.BootstrapDocument): CardLine | null {
  const line = firstLine(new rdoc.DocView(doc));
  if (line === null) return null;
  return {
    text: line.text,
    link: line.end > line.start ? rdoc.annotationsOf(doc).annotation(line.start, LINK) : null,
  };
}

// link: null for none (an old line loses its link when it is rewritten)
export function writeCard(d: MutableDocument, text: string, link: string | null = null) {
  if (firstLine(d.view()) === null) rdoc.lineContainers.appendLine(d);
  const line = firstLine(d.view())!;
  if (line.text !== text || line.end - line.start !== text.length) {
    // only the changed part, so two devices changing different fields at
    // once both end up in the line
    let a = 0;
    while (a < line.text.length && a < text.length && line.text[a] === text[a]) a++;
    let b = 0;
    while (
      b < line.text.length - a &&
      b < text.length - a &&
      line.text[line.text.length - 1 - b] === text[text.length - 1 - b]
    )
      b++;
    if (line.end - line.start !== line.text.length) {
      // something that is not text got into the line: all of it again
      d.deleteRange(line.start, line.end);
      d.insertText(line.start, text);
    } else {
      if (line.text.length - b > a)
        d.deleteRange(line.start + a, line.start + line.text.length - b);
      if (text.length - b > a) d.insertText(line.start + a, text.slice(a, text.length - b));
    }
  }
  if (text.length > 0 && d.annotation(line.start, LINK) !== link)
    d.setAnnotation(line.start, line.start + text.length, LINK, link);
}

// Reading an item out of its wave. The same reader serves an open wave
// (itemWave.ts) and the answers of `/fetch/` (snapshots, which open
// nothing), so both always agree on what an item is.
//
// A wave is an item when its root wavelet holds the `planator` document with
// an id in it, and the viewer is on the wave.
import { Manifest } from "../../model/conversation/manifest";
import * as rdoc from "../../model/doc";
import type * as docop from "../../model/docop";
import type { WaveletData } from "../../model/data";
import type { WaveId } from "../../model/id";
import { MANIFEST_DOCUMENT_ID } from "../../model/id/constants";
import { deserializeWavelet } from "../../wire";
import type { WaveletSnapshot } from "../../wire";
import { setDoc, type Item, type Person } from "../model/item";
import { applyFields, FIELDS_DOC, PRIVATE, readFields, type Remote } from "./fields";
import { seenPeople } from "./people";

// the parts of a wave an item is read from
export interface ItemSource {
  waveId: string;
  // the viewer
  me: string;
  // of the root wavelet
  participants: string[];
  creator: string;
  // the `planator` document of the root wavelet, and of the viewer's own
  fields: rdoc.DocView | null;
  own: rdoc.DocView | null;
  // the root blip, and when it last changed
  text: docop.BootstrapDocument | null;
  textTime: number;
}

export interface Reading {
  // the item as the views get it: its people are the list as it should be
  // by who is on the wave
  item: Item;
  // what the shared document holds, and its list of people as written
  stored: Remote;
  people: Person[];
}

// addresses on a wave that are not there as people of the item
export function skipped(source: ItemSource, ignore: ReadonlySet<string>): Set<string> {
  return new Set([source.me, source.creator, ...ignore]);
}

export function readItem(source: ItemSource, ignore: ReadonlySet<string>): Reading | null {
  // a wave this account is not on shows no wavelets, or not itself
  if (!source.participants.includes(source.me)) return null;
  const stored = readFields(source.fields);
  if (!stored.id || source.text === null) return null;
  const item: Item = {
    id: stored.id,
    waveId: source.waveId,
    title: "",
    note: "",
    reminders: [],
    participants: [],
    assets: [],
    times: {},
  };
  setDoc(item, source.text, false);
  if (source.textTime > 0) item.times.doc = source.textTime;
  applyFields(item, stored.fields, readFields(source.own, PRIVATE).fields);
  const people = item.participants;
  item.participants = seenPeople(people, source.participants, skipped(source, ignore));
  return { item, stored, people };
}

// The two wavelets of a wave an item is in, as `/fetch/` gives them, as a
// source: the root wavelet, and the viewer's own user-data wavelet of the
// wave (null when there is none yet).
export function fetchedSource(
  root: WaveletSnapshot,
  own: WaveletSnapshot | null,
  waveId: WaveId,
  me: string,
): ItemSource {
  const data = deserializeWavelet(root, waveId);
  const view = (wavelet: WaveletData, docId: string) => {
    const doc = wavelet.document(docId);
    return doc ? new rdoc.DocView(doc.content) : null;
  };
  const manifest = data.document(MANIFEST_DOCUMENT_ID);
  const first = manifest ? Manifest.read(manifest.content)?.rootThread.blips[0] : undefined;
  const blip = first?.id ? data.document(first.id) : null;
  return {
    waveId: waveId.serialise(),
    me,
    participants: data.participants.map((p) => p.address),
    creator: data.creator.address,
    fields: view(data, FIELDS_DOC),
    own: own ? view(deserializeWavelet(own, waveId), FIELDS_DOC) : null,
    text: blip ? blip.content : null,
    textTime: blip ? blip.lastModifiedTime : 0,
  };
}

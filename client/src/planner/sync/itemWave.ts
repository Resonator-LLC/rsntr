// One item in its open wave. The wave is the only copy of the item: reading
// gives the item as the wave has it now, a change is written into the wave
// at once, and what others change arrives through the wave's own events.
//
//   root blip              the item's text (model/doc.ts), all the user's
//   a blip after it        the info line (card.ts), the planner's
//   document `planator`    the fields, for everyone on the wave (fields.ts)
//   the same, user data    the item's place in the notes tree, the account's own
//
// Two things follow from the fields and are kept right here: who is on the
// wave (people.ts) and the info line. The device that changes a field writes
// what follows from it. A device that only sees something is off (another
// client took someone off the wave, say) waits a random moment and looks
// again before it writes: two devices of one account must not send the same
// edit at the same version, the server takes the second for a resend of the
// first and that device's channel breaks.
//
// Nothing here knows about the screen, and nothing is kept outside the wave.
import type { OpenWave } from "../../client";
import type * as rdoc from "../../model/doc";
import type * as docop from "../../model/docop";
import { ParticipantId, WaveRef } from "../../model/id";
import { deviceZone } from "../model/dates";
import { isBlank, replaceOp } from "../model/doc";
import { docOf, summary, type Item, type Person } from "../model/item";
import { cardSays, cardText, readCard, writeCard } from "./card";
import {
  CONVERSATION_DOC,
  FIELDS_DOC,
  PLAIN,
  PRIVATE,
  readFields,
  SHARED,
  writeField,
  type ItemPatch,
  type StoredField,
} from "./fields";
import { addressesOf, people3 } from "./people";
import { readItem, skipped, type ItemSource, type Reading } from "./read";

export interface Comment {
  id: string;
  author: string;
  text: string;
  time: number;
}

export interface TextEvent {
  op: docop.DocOp;
  local: boolean;
}

// the item's text in the wave, as the blip editor wants a document (the
// shape of the editor's `EditorDocument`)
export interface LiveText {
  document(): docop.BootstrapDocument;
  edit<R>(change: (doc: rdoc.MutableDocument) => R): R;
  applyOp(op: docop.DocOp): void;
  onOp(listener: (event: TextEvent) => void): () => void;
}

export interface ItemWaveHost {
  // addresses on waves that are never people of an item
  ignore: ReadonlySet<string>;
  now(): number;
  // something of the wave changed, here or elsewhere: read again
  changed(): void;
  // the wave's channel broke: this object is over, the wave has to be opened again
  failed(): void;
}

const json = (v: unknown) => JSON.stringify(v ?? null);

export class ItemWave {
  closed = false;
  // the wave's channel broke
  failed = false;
  // this account left the wave (the item was removed)
  left = false;
  private offs: (() => void)[] = [];
  private repair: {
    timer: ReturnType<typeof setTimeout>;
    done: Promise<void>;
    resolve: () => void;
  } | null = null;
  private textListeners = new Set<(event: TextEvent) => void>();
  private telling = false;

  constructor(
    readonly wave: OpenWave,
    private readonly me: string,
    private readonly host: ItemWaveHost,
  ) {}

  get waveId(): string {
    return this.wave.waveId.serialise();
  }

  private root() {
    return this.wave.view.wavelet(this.wave.view.rootId());
  }

  private rootBlip(): string | null {
    return this.wave.conversation()?.rootThread.firstBlip()?.id ?? null;
  }

  // ---- reading ----

  private source(): ItemSource | null {
    const root = this.root();
    if (!root) return null;
    const blipId = this.rootBlip();
    return {
      waveId: this.waveId,
      me: this.me,
      participants: root.participants().map((p) => p.address),
      creator: root.data().creator.address,
      fields: root.documentView(FIELDS_DOC),
      own: this.wave.userDataDocument(FIELDS_DOC),
      text: blipId ? root.document(blipId) : null,
      textTime: blipId ? (root.blip(blipId)?.lastModifiedTime ?? 0) : 0,
    };
  }

  private reading(): Reading | null {
    const source = this.source();
    return source && !this.left ? readItem(source, this.host.ignore) : null;
  }

  // the item as the wave has it now; null when the wave is not (or no
  // longer) an item of this account
  read(): Item | null {
    return this.reading()?.item ?? null;
  }

  // ---- following ----

  // follows the wave until close()
  start() {
    const root = this.root();
    if (root) {
      this.offs.push(
        root.events.on("documentChanged", ({ docId, op, local }) => {
          if (docId === this.rootBlip())
            for (const fn of [...this.textListeners]) fn({ op, local });
          this.tell(!local);
        }),
        root.events.on("participantAdded", ({ local }) => this.tell(!local)),
        root.events.on("participantRemoved", ({ local }) => this.tell(!local)),
      );
    }
    this.offs.push(
      this.wave.events.on("failed", () => {
        this.failed = true;
        this.host.failed();
      }),
    );
    // the account's own wavelet of the wave may come later, or be made here
    const userData = this.wave.view.userDataId();
    const own = (w: ReturnType<ItemWave["root"]>) => {
      if (w && w.waveletId().equals(userData))
        this.offs.push(w.events.on("documentChanged", ({ local }) => this.tell(!local)));
    };
    own(this.wave.view.userData());
    this.offs.push(this.wave.view.events.on("waveletAdded", ({ wavelet }) => own(wavelet)));
    // what is off when the wave opens is put right like anything seen later
    this.tend(false);
  }

  // after the change has settled into the wave: one telling for a burst
  private tell(remote: boolean) {
    if (remote) this.looking = true;
    if (this.telling) return;
    this.telling = true;
    queueMicrotask(() => {
      this.telling = false;
      if (this.closed) return;
      if (this.looking) {
        this.looking = false;
        this.tend(false);
      }
      this.host.changed();
    });
  }
  private looking = false;

  close() {
    this.closed = true;
    for (const off of this.offs) off();
    this.offs = [];
    this.textListeners.clear();
    if (this.repair) {
      clearTimeout(this.repair.timer);
      this.repair.resolve();
      this.repair = null;
    }
  }

  private repairLater() {
    if (this.repair || this.closed) return;
    let resolve = () => {};
    const done = new Promise<void>((r) => (resolve = r));
    const timer = setTimeout(
      () => {
        this.repair = null;
        if (!this.closed && !this.failed) this.tend(true);
        resolve();
      },
      400 + Math.random() * 1600,
    );
    this.repair = { timer, done, resolve };
  }

  // ---- writing ----

  private stamp(t: number | undefined): number {
    return Math.max(this.host.now(), (t ?? 0) + 1);
  }

  // a new wave becomes the item: its text, its fields, its people
  init(item: Item) {
    const root = this.root();
    const blipId = this.rootBlip();
    if (!root || !blipId) throw new Error("the wave has no root blip");
    const text = docOf(item);
    if (!isBlank(text)) {
      root.applyDocOp(blipId, replaceOp(root.document(blipId), text));
      this.wave.updateImplicitTitle();
    }
    const now = this.host.now();
    root.editDocument(FIELDS_DOC, (d) => {
      writeField(d, "id", item.id);
      for (const k of [...PLAIN, "reminders"] as const) {
        const empty = k === "reminders" && item.reminders.length === 0;
        if (item[k] !== undefined && !empty) writeField(d, k, item[k], item.times[k] ?? now);
      }
    });
    this.writeOwn(
      item,
      PRIVATE.filter((k) => item[k] !== undefined),
    );
    this.tend(true, { list: item.participants, base: [] });
  }

  // a wave that is a conversation becomes an item: it gets an id, and
  // keeps its text, its replies and its people as they are
  adopt(id: string) {
    const root = this.root();
    if (!root || !this.rootBlip()) throw new Error("the wave has no root blip");
    if (this.reading()) return;
    root.editDocument(FIELDS_DOC, (d) => writeField(d, "id", id));
    // It was a conversation and stays listed as one.
    root.editDocument(CONVERSATION_DOC, (d) => {
      if (d.view().size() === 0) d.createElement(0, "conversation", []);
    });
    this.tend(true);
  }

  // changes fields of the item. the text is not a field: it is edited
  // through liveText()
  update(patch: ItemPatch) {
    const root = this.root();
    const reading = this.reading();
    if (!root || !reading) throw new Error("the wave is not an item of this account");
    const { item, stored } = reading;
    const next: ItemPatch = { ...patch };
    // a start is written in a zone
    if (next.start && !("tz" in next) && !item.tz) next.tz = deviceZone();
    const differs = (k: StoredField) => k in next && json(next[k]) !== json(item[k]);
    const shared = SHARED.filter((k) => k !== "participants" && differs(k));
    if (shared.length > 0) {
      root.editDocument(FIELDS_DOC, (d) => {
        for (const k of shared) writeField(d, k, next[k], this.stamp(stored.fields[k]?.t));
      });
    }
    this.writeOwn(next, PRIVATE.filter(differs));
    this.tend(
      true,
      "participants" in next
        ? { list: next.participants ?? [], base: addressesOf(reading.people) }
        : undefined,
    );
  }

  private writeOwn(values: ItemPatch, keys: readonly (typeof PRIVATE)[number][]) {
    if (keys.length === 0) return;
    const own = readFields(this.wave.userDataDocument(FIELDS_DOC), PRIVATE).fields;
    this.wave.editUserDataDocument(FIELDS_DOC, (d) => {
      for (const k of keys) writeField(d, k, values[k], this.stamp(own[k]?.t));
    });
  }

  // Puts right what follows from the fields: who is on the wave, the list
  // of people, the info line. act: this device may write (it made a change,
  // or its wait to repair is over); otherwise what is off is left for a
  // repair a moment later. wanted: the list of people as just changed here.
  private tend(act: boolean, wanted?: { list: Person[]; base: string[] }) {
    const root = this.root();
    const source = this.source();
    const reading = source && !this.left ? readItem(source, this.host.ignore) : null;
    if (!root || !source || !reading || this.closed || this.failed) return;
    const { item, stored } = reading;
    let off = false;

    // ---- people ----
    const on = source.participants;
    const merge = people3(
      wanted?.list ?? reading.people,
      on,
      wanted?.base ?? addressesOf(reading.people),
      skipped(source, this.host.ignore),
    );
    let list = merge.list;
    if (merge.add.length + merge.remove.length > 0 || json(list) !== json(reading.people)) {
      if (!act) {
        off = true;
        list = item.participants;
      } else {
        // the wave first: whoever watches sees the person before the list
        for (const a of merge.add) {
          try {
            root.addParticipant(ParticipantId.of(a));
          } catch {
            // not an address after all: it stays as a name
            list = list.map((p) => (p.address === a ? { text: p.text } : p));
          }
        }
        for (const a of merge.remove) root.removeParticipant(ParticipantId.of(a));
        if (json(list) !== json(reading.people)) {
          root.editDocument(FIELDS_DOC, (d) =>
            writeField(d, "participants", list, this.stamp(stored.fields.participants?.t)),
          );
        }
      }
    }

    // ---- the info line, in its own blip under the text ----
    // read again: the fields may have been written just now
    const now = this.reading()?.item ?? item;
    const text = cardText(summary({ ...now, participants: list }));
    const cardId = stored.card && root.blip(stored.card) !== null ? stored.card : null;
    const line = cardId ? readCard(root.document(cardId)) : null;
    if (!cardSays(line, text)) {
      if (!act) off = true;
      else if (text !== "") {
        const target = cardId ?? this.wave.appendBlip();
        this.wave.editBlip(target, (d) => writeCard(d, text));
        if (target !== cardId) root.editDocument(FIELDS_DOC, (d) => writeField(d, "card", target));
      } else if (cardId) {
        // nothing to say any more: the blip goes, unless someone answered it
        const replies = this.wave
          .conversation()
          ?.blipsDepthFirst()
          .find((b) => b.id === cardId)?.replyThreads.length;
        if (replies) this.wave.editBlip(cardId, (d) => writeCard(d, ""));
        else {
          this.wave.deleteBlip(cardId);
          root.editDocument(FIELDS_DOC, (d) => writeField(d, "card", null));
        }
      }
    }
    if (off) this.repairLater();
  }

  // removing an item is leaving its wave: it goes from this account's
  // devices and stays for whoever else is on it. true when the server took it
  leave(): Promise<boolean> {
    const root = this.root();
    if (!root || this.left) return Promise.resolve(this.left);
    root.removeParticipant(ParticipantId.of(this.me));
    this.left = true;
    return this.acked();
  }

  // the server has taken everything sent. after leaving, nothing more comes
  // from the wave, so this does not wait to hear that it was stored
  private acked(): Promise<boolean> {
    return new Promise((resolve) => {
      const offs: (() => void)[] = [];
      let pending = false;
      const done = (ok: boolean) => {
        for (const off of offs) off();
        clearTimeout(timer);
        clearTimeout(grace);
        resolve(ok);
      };
      const timer = setTimeout(() => done(false), 15000);
      // what was just written is counted as unsent a moment after it was
      // written: "nothing unsent" only counts once that was seen, or after a
      // while of nothing ever being counted
      const check = () => {
        if (this.wave.unsavedState.unacknowledged > 0) pending = true;
        else if (pending) done(true);
      };
      const grace = setTimeout(
        () => this.wave.unsavedState.unacknowledged === 0 && done(true),
        1500,
      );
      offs.push(
        this.wave.events.on("unsaved", check),
        // being told the wave is not ours any more is the answer too
        this.wave.events.on("failed", ({ error }) => done(error.notAuthorized)),
        this.wave.events.on("closed", () => done(false)),
      );
      check();
    });
  }

  // resolves when the wave and the server agree: repairs done, changes stored
  async settle(): Promise<void> {
    for (let i = 0; i < 4 && !this.closed && !this.failed && !this.left; i++) {
      await this.repair?.done;
      await this.wave.whenSaved();
      if (!this.repair) break;
    }
  }

  // ---- the text, for the editor ----

  // the root blip as a document to edit: what is typed goes into the wave as
  // operations, what others type comes back the same way
  liveText(): LiveText | null {
    const root = this.root();
    const blipId = this.rootBlip();
    if (!root || !blipId || this.closed || this.failed) return null;
    return {
      document: () => root.document(blipId),
      edit: (change) => this.wave.editBlip(blipId, change),
      applyOp: (op) => root.applyDocOp(blipId, op),
      onOp: (listener) => {
        this.textListeners.add(listener);
        return () => this.textListeners.delete(listener);
      },
    };
  }

  // the user typed into the wave's text: the wave's title follows the first line
  typed() {
    if (this.closed || this.failed) return;
    try {
      this.wave.updateImplicitTitle();
    } catch {
      // no root blip to take a title from
    }
  }

  // the reference attachments of this wave are asked for with
  ref(): string {
    return WaveRef.ofWavelet(this.wave.waveId, this.wave.view.rootId()).encodeToUriPathSegment();
  }

  // ---- what people said under the item ----

  comments(): Comment[] {
    const conv = this.wave.conversation();
    const root = this.root();
    if (!conv || !root) return [];
    const rootBlip = conv.rootThread.firstBlip()?.id;
    const card = readFields(root.documentView(FIELDS_DOC)).card;
    const out: Comment[] = [];
    for (const blip of conv.blipsDepthFirst()) {
      if (blip.id === rootBlip || blip.id === card) continue;
      const data = conv.blipData(blip.id);
      const text = (this.wave.blipText(blip.id) ?? "").trim();
      if (!data || !text) continue;
      out.push({ id: blip.id, author: data.author.address, text, time: data.lastModifiedTime });
    }
    return out;
  }

  comment(text: string) {
    if (text.trim()) this.wave.appendBlip({ text: text.trim() });
  }

  // everyone on the wave
  people(): string[] {
    return (
      this.root()
        ?.participants()
        .map((p) => p.address) ?? []
    );
  }
}

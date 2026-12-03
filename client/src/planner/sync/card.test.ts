import { describe, expect, it } from "vitest";
import * as conversation from "../../model/conversation";
import * as rdoc from "../../model/doc";
import * as docop from "../../model/docop";
import { newItem } from "../model/item";
import {
  cardSays,
  cardText,
  ITEM_SEARCH,
  legacyCardText,
  legacyLink,
  legacyLinkWave,
  readCard,
  writeCard,
} from "./card";
import { applyFields, PRIVATE, readFields, writeField } from "./fields";

// a blip as a new one is
function blip() {
  const doc = new docop.BootstrapDocument();
  const sink = new rdoc.StandaloneDocument(doc);
  sink.mutable().appendXml(conversation.blips.initialContent());
  return { d: sink.mutable(), sink, doc: sink.document() };
}

const OLD_LINK = legacyLink("x.test/w+abc");

describe("the info line of an item", () => {
  it("is one plain line, with no link and no word of the app", () => {
    const { d, doc } = blip();
    writeCard(d, cardText("Fri 2026-11-27 18:00 · Cafe X"));
    expect(readCard(doc)).toEqual({ text: "Fri 2026-11-27 18:00 · Cafe X", link: null });
    expect(d.textContent()).toBe("Fri 2026-11-27 18:00 · Cafe X");
    expect(cardText("")).toBe("");
    expect(ITEM_SEARCH).toBe("doc:planator");
  });

  it("changes only the changed part, and nothing when nothing changed", () => {
    const { d, sink, doc } = blip();
    writeCard(d, cardText("Fri 2026-11-27 18:00"));
    sink.takeOps();
    writeCard(d, cardText("Fri 2026-11-27 18:00"));
    expect(sink.takeOps()).toHaveLength(0);
    writeCard(d, cardText("Fri 2026-11-27 18:00 · Cafe X"));
    const ops = sink.takeOps();
    expect(JSON.stringify(ops)).toContain("Cafe X");
    expect(JSON.stringify(ops)).not.toContain("2026");
    expect(readCard(doc)).toEqual({ text: "Fri 2026-11-27 18:00 · Cafe X", link: null });
  });

  it("two devices changing different fields at once both end up in the line", () => {
    const a = blip();
    writeCard(a.d, cardText("Tue 2026-12-01 · with Anna"));
    expect(a.sink.takeOps().length).toBeGreaterThan(0);
    // the same line on a second device
    const copy = new docop.BootstrapDocument();
    copy.consume(a.doc.asOperation());
    const bs = new rdoc.StandaloneDocument(copy);
    writeCard(a.d, cardText("Tue 2026-12-01 · Dilijan · with Anna"));
    writeCard(bs.mutable(), cardText("Tue 2026-12-01, 2 h · with Anna"));
    // each applies the other's changes, transformed as a wave does
    const mine = docop.composeAll(a.sink.takeOps())!;
    const theirs = docop.composeAll(bs.takeOps())!;
    const pair = docop.transform(mine, theirs);
    a.doc.consume(pair.serverOp);
    copy.consume(pair.clientOp);
    expect(readCard(a.doc)?.text).toBe(readCard(copy)?.text);
    expect(readCard(a.doc)?.text).toBe("Tue 2026-12-01, 2 h · Dilijan · with Anna");
  });

  it("is found again after someone emptied the blip", () => {
    const { d, doc } = blip();
    expect(readCard(doc)).toEqual({ text: "", link: null });
    writeCard(d, cardText("Tue 2026-12-01"));
    expect(readCard(doc)).toEqual({ text: "Tue 2026-12-01", link: null });
  });

  it("still reads a line planator wrote, and takes its link off when it is rewritten", () => {
    const { d, doc } = blip();
    writeCard(d, legacyCardText("Tue 2026-12-01"), OLD_LINK);
    const old = readCard(doc);
    expect(old).toEqual({ text: "Tue 2026-12-01 · open in Planator", link: OLD_LINK });
    expect(legacyLinkWave(old!.link)).toBe("x.test/w+abc");
    expect(legacyLinkWave("https://example.com/")).toBeNull();
    // it says what it should: left alone
    expect(cardSays(old, "Tue 2026-12-01")).toBe(true);
    // the fields changed: written as lines are now
    expect(cardSays(old, "Tue 2026-12-01, 2 h")).toBe(false);
    writeCard(d, cardText("Tue 2026-12-01, 2 h"));
    expect(readCard(doc)).toEqual({ text: "Tue 2026-12-01, 2 h", link: null });
    expect(cardSays(readCard(doc), "Tue 2026-12-01, 2 h")).toBe(true);
  });

  it("an item with nothing to say has no line", () => {
    expect(cardSays(null, "")).toBe(true);
    expect(cardSays(null, "To do")).toBe(false);
    expect(cardSays({ text: "", link: null }, "")).toBe(true);
    // planator's line of a plain note
    expect(cardSays({ text: "Open in Planator", link: OLD_LINK }, "")).toBe(true);
    expect(cardSays({ text: "To do", link: null }, "")).toBe(false);
    // a line of now that still carries a link is written again
    expect(cardSays({ text: "To do", link: OLD_LINK }, "To do")).toBe(false);
  });
});

describe("the fields document", () => {
  it("keeps one element per field", () => {
    const sink = new rdoc.StandaloneDocument();
    const d = sink.mutable();
    writeField(d, "id", "item1");
    writeField(d, "card", "b+card");
    writeField(d, "start", "2026-11-27T18:00", 1000);
    writeField(d, "reminders", [10, "2026-11-26T09:00"], 1000);
    writeField(d, "start", "2026-11-28T18:00", 2000);
    writeField(d, "duration", undefined, 3000);
    const r = readFields(d.view());
    expect(r.id).toBe("item1");
    expect(r.card).toBe("b+card");
    expect(r.fields.start).toEqual({ t: 2000, value: "2026-11-28T18:00" });
    expect(r.fields.reminders).toEqual({ t: 1000, value: [10, "2026-11-26T09:00"] });
    expect(r.fields.duration).toEqual({ t: 3000, value: null });
    expect(d.view().childElements(d.view().root())).toHaveLength(5);
    // the stored form, as another reader finds it
    expect(d.toXmlString()).toContain('<f j="&quot;2026-11-28T18:00&quot;" k="start" t="2000"/>');
    // a card that was taken away reads as none
    writeField(d, "card", null);
    expect(readFields(d.view()).card).toBeUndefined();
  });

  it("reads only the fields asked for, and leaves unknown elements alone", () => {
    const sink = new rdoc.StandaloneDocument();
    const d = sink.mutable();
    d.appendXml(
      rdoc.XmlFragment.empty().wrapWithAttributes(
        "z",
        docop.Attributes.fromRecord({ later: "yes" }),
      ),
    );
    writeField(d, "parent", "item0", 1000);
    writeField(d, "order", 2.5, 1000);
    writeField(d, "start", "2026-11-27", 1000);
    expect(Object.keys(readFields(d.view(), PRIVATE).fields).sort()).toEqual(["order", "parent"]);
    expect(Object.keys(readFields(d.view()).fields)).toEqual(["start"]);
    expect(readFields(null).fields).toEqual({});
    expect(d.toXmlString()).toContain('<z later="yes"/>');
  });

  it("puts the fields into an item, and reads a wrong value as not set", () => {
    const item = newItem({}, 1);
    applyFields(
      item,
      {
        start: { t: 1000, value: "2026-11-27T18:00" },
        tz: { t: 1000, value: "Asia/Yerevan" },
        duration: { t: 2000, value: "long" },
        location: { t: 3000, value: { text: "Cafe X", lat: 40.18, lon: 44.51 } },
        todo: { t: 4000, value: true },
        reminders: { t: 5000, value: [10, "2026-11-26T09:00", null, {}] },
        participants: {
          t: 6000,
          value: [{ text: "Anna" }, { text: "bob@x", address: "bob@x" }, 7],
        },
      },
      {
        parent: { t: 7000, value: "item0" },
        order: { t: 7000, value: 2.5 },
        role: { t: 1, value: "x" },
      },
    );
    expect(item).toMatchObject({
      start: "2026-11-27T18:00",
      tz: "Asia/Yerevan",
      location: { text: "Cafe X", lat: 40.18, lon: 44.51 },
      todo: true,
      reminders: [10, "2026-11-26T09:00"],
      participants: [{ text: "Anna" }, { text: "bob@x", address: "bob@x" }],
      parent: "item0",
      order: 2.5,
    });
    expect(item.duration).toBeUndefined();
    expect(item.role).toBeUndefined();
    expect(item.times).toMatchObject({
      start: 1000,
      location: 3000,
      participants: 6000,
      order: 7000,
    });
    // a field that was cleared
    const cleared = newItem({}, 1);
    applyFields(cleared, { start: { t: 9000, value: null }, todo: { t: 9000, value: false } }, {});
    expect(cleared.start).toBeUndefined();
    expect(cleared.todo).toBeUndefined();
    expect(cleared.times.start).toBe(9000);
  });
});

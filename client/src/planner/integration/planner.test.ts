// The planner against the real node: items in real waves, on a server with
// registered accounts and on a node in device mode (see harness.ts).
// Skipped when the binary has not been built.
//
//   RESONATOR_INTEGRATION=require npx vitest run src/planner/integration
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { OpenWave, WaveClient } from "../../client";
import * as conversation from "../../model/conversation";
import * as rdoc from "../../model/doc";
import { person, type Item } from "../model/item";
import { ITEM_SEARCH, legacyCardText, legacyLink, readCard, writeCard } from "../sync/card";
import { FIELDS_DOC, PRIVATE, readFields, writeField } from "../sync/fields";
import { PlannerSync, type PlannerChange } from "../sync/planner";
import { BINARY_PRESENT, TestNode, until } from "./harness";

const tag = () => Math.random().toString(36).slice(2, 8);

interface Device {
  client: WaveClient;
  address: string;
  planner: PlannerSync;
  changes: PlannerChange[];
}

// an item without the times: the time of the text is the server's in what
// was fetched and this device's in a wave it wrote into
const plain = (item: Item | undefined) => ({ ...item, times: undefined });
const rootOf = (wave: OpenWave) => wave.view.wavelet(wave.view.rootId())!;
const blipsOf = (wave: OpenWave) => wave.conversation()!.rootThread.blips.map((b) => b.id);

for (const mode of ["server", "device"] as const) {
  describe.skipIf(!BINARY_PRESENT)(`the planner on a ${mode}`, () => {
    let node: TestNode;
    const planners: PlannerSync[] = [];

    beforeAll(async () => {
      node = await TestNode.start(mode);
    }, 30_000);

    afterAll(async () => {
      for (const planner of planners) planner.stop();
      await node?.stop();
    });

    // one device of an account, with a started planner that has done its
    // first round. on a device node every name is the node's one account
    async function device(name: string): Promise<Device> {
      const client = await node.user(name);
      const address = client.address!.address;
      const planner = new PlannerSync(client, address);
      planners.push(planner);
      const changes: PlannerChange[] = [];
      planner.subscribe((change) => changes.push(change));
      planner.start();
      await planner.refresh();
      expect(planner.status()).toMatchObject({ phase: "ready", error: null });
      return { client, address, planner, changes };
    }

    // a client with no planner: what any Resonator client sees
    const stock = (name: string) => node.user(name);

    const has = async (d: Device, id: string, check: (item: Item) => boolean, what: string) =>
      until(what, () => {
        const item = d.planner.item(id);
        return item !== undefined && check(item);
      });

    it("an item goes into a wave that any client reads, and its other device lists it", async () => {
      const name = `alice${tag()}`;
      const one = await device(name);
      const item = await one.planner.create({
        title: "Dinner",
        note: "bring wine",
        start: "2026-11-27T18:00",
        tz: "Asia/Yerevan",
        duration: 60,
        location: { text: "Cafe X" },
        reminders: [10],
        participants: [person("Anna")],
        todo: true,
        parent: "project1",
        order: 2.5,
      });
      expect(item.waveId).toBeDefined();
      expect(one.planner.item(item.id)).toEqual(item);
      expect(one.planner.itemOfWave(item.waveId!)).toEqual(item);
      expect(one.changes).toContainEqual({ kind: "items", changed: [item], removed: [] });
      await one.planner.whenSaved();
      expect(one.planner.status().pending).toBe(0);

      // a client with no planner: a plain wave
      const other = await stock(name);
      const wave = await other.openWave(item.waveId!);
      const root = rootOf(wave);
      const blips = blipsOf(wave);
      expect(blips).toHaveLength(2);
      expect(wave.title()).toBe("Dinner");
      // the text is all the user's, the info line has a blip of its own under it
      expect(wave.blipText(blips[0]!)).toBe("Dinner\nbring wine");
      const line = "To do · Fri 2026-11-27 18:00, 1 h (Asia/Yerevan) · Cafe X · with Anna";
      expect(wave.blipText(blips[1]!)).toBe(line);
      // no word of the app it came from, and no link
      expect(readCard(root.document(blips[1]!))).toEqual({ text: line, link: null });

      // the stored form
      const stored = readFields(root.documentView(FIELDS_DOC));
      expect(stored.id).toBe(item.id);
      expect(stored.card).toBe(blips[1]);
      expect(stored.fields.start?.value).toBe("2026-11-27T18:00");
      expect(stored.fields.participants?.value).toEqual([{ text: "Anna" }]);
      expect(stored.fields.reminders?.t).toBeGreaterThan(0);
      // the place in the tree is the account's own: not in what the wave shares
      expect(Object.keys(readFields(root.documentView(FIELDS_DOC), PRIVATE).fields)).toEqual([]);
      const own = readFields(wave.userDataDocument(FIELDS_DOC), PRIVATE).fields;
      expect(own.parent?.value).toBe("project1");
      expect(own.order?.value).toBe(2.5);
      wave.close();

      // the search finds it by its data document
      await until("the search to find the item", async () =>
        (await one.client.search(ITEM_SEARCH, 0, 50)).digests.some((d) => d.waveId === item.waveId),
      );

      // the account's other device: listed without anyone opening the wave
      const two = await device(name);
      const copy = two.planner.item(item.id);
      expect(plain(copy)).toEqual(plain(one.planner.item(item.id)));
      expect(copy?.times.start).toBe(item.times.start);
      expect(copy?.times.order).toBeGreaterThan(0);
      expect(copy).toMatchObject({
        title: "Dinner",
        note: "bring wine",
        start: "2026-11-27T18:00",
        tz: "Asia/Yerevan",
        duration: 60,
        location: { text: "Cafe X" },
        reminders: [10],
        participants: [{ text: "Anna" }],
        todo: true,
        parent: "project1",
        order: 2.5,
      });
      expect(two.client.openWaves()).toHaveLength(0);
    });

    it("what one device changes shows on the other without asking", async () => {
      const name = `bea${tag()}`;
      const one = await device(name);
      const two = await device(name);
      const made = await one.planner.create({ title: "Trip", start: "2026-12-01", tz: "UTC" });
      // the search says so: no refresh() here
      await has(
        two,
        made.id,
        (i) => i.title === "Trip" && i.start === "2026-12-01",
        "the new item",
      );

      const updated = await one.planner.update(made.id, { location: { text: "Dilijan" } });
      // at once here
      expect(one.planner.item(made.id)?.location).toEqual({ text: "Dilijan" });
      expect(updated.location).toEqual({ text: "Dilijan" });
      await has(two, made.id, (i) => i.location?.text === "Dilijan", "the place");

      // a field is cleared
      await two.planner.update(made.id, { location: undefined, duration: 120 });
      await has(
        one,
        made.id,
        (i) => i.location === undefined && i.duration === 120,
        "the change back",
      );
      // neither held a wave open for it
      await one.planner.whenSaved();
      await two.planner.whenSaved();
      await until("the waves to be let go", () => one.client.openWaves().length === 0);
    });

    it("two devices changing different fields at once both keep their change", async () => {
      const name = `carol${tag()}`;
      const one = await device(name);
      const two = await device(name);
      const made = await one.planner.create({
        title: "Trip",
        start: "2026-12-01",
        tz: "UTC",
        reminders: [-540],
      });
      await one.planner.whenSaved();
      await two.planner.refresh();
      await has(two, made.id, (i) => i.reminders.length === 1, "the item on the second device");

      await Promise.all([
        one.planner.update(made.id, { location: { text: "Dilijan" } }),
        two.planner.update(made.id, { duration: 120, reminders: [-540, 900] }),
      ]);
      const both = (i: Item) =>
        i.location?.text === "Dilijan" && i.duration === 120 && i.reminders.length === 2;
      await has(one, made.id, both, "both changes on the first device");
      await has(two, made.id, both, "both changes on the second device");
      await Promise.all([one.planner.whenSaved(), two.planner.whenSaved()]);

      // one info line, with both changes in it
      const other = await stock(name);
      const wave = await other.openWave(made.waveId!);
      const card = readFields(rootOf(wave).documentView(FIELDS_DOC)).card!;
      await until(
        "the info line to hold both",
        () => readCard(rootOf(wave).document(card))?.text === "Tue 2026-12-01, 2 h · Dilijan",
      );
      expect(blipsOf(wave)).toHaveLength(2);
      wave.close();
    });

    it("an open item follows its wave", async () => {
      const name = `kim${tag()}`;
      const one = await device(name);
      const two = await device(name);
      const made = await one.planner.create({ title: "Plan", note: "first line" });
      await one.planner.whenSaved();
      expect(await two.planner.adopt(made.waveId!)).toMatchObject({ note: "first line" });

      const a = await one.planner.open(made.id);
      const b = await two.planner.open(made.id);
      let told = 0;
      a.subscribe(() => told++);
      // each through the editor's document: operations, not whole texts
      const heard: boolean[] = [];
      a.text()!.onOp((e) => heard.push(e.local));
      // one after the other: two devices of one account must not make the same edit at
      // the same version (itemWave.ts); two people may, see further down
      a.text()!.edit((d) => rdoc.lineContainers.appendLine(d, rdoc.XmlFragment.text("from one")));
      a.typed();
      await until("the first line to arrive", () => !!b.item()?.note.includes("from one"));
      b.text()!.edit((d) => rdoc.lineContainers.appendLine(d, rdoc.XmlFragment.text("from two")));
      b.typed();
      await until("the second line to arrive", () => !!a.item()?.note.includes("from two"));
      expect(a.item()!.doc).toBe(b.item()!.doc);
      expect(a.item()!.note).toBe("first line\nfrom one\nfrom two");
      expect(heard).toContain(true);
      await until("the other's typing to be heard", () => heard.includes(false));
      expect(told).toBeGreaterThan(0);
      // the list has what the open wave has
      expect(one.planner.item(made.id)).toBe(a.item());

      // the first line is the title, of the item and of the wave
      const view = a.text()!.document();
      const body = conversation.blips.body(new rdoc.DocView(view))!;
      const firstLine = new rdoc.DocView(view).childElements(body)[0]!;
      a.text()!.edit((d) => d.insertText(d.view().locationAfter(firstLine), "Late "));
      a.typed();
      await until("the title to follow", () => b.item()?.title === "Late Plan");
      expect(a.wave()!.title()).toBe("Late Plan");

      // a field changed while open, and the place in the tree, arrive live
      await two.planner.update(made.id, { todo: true, parent: "home1", order: 7 });
      await until("the fields to arrive", () => {
        const i = a.item();
        return i?.todo === true && i.parent === "home1" && i.order === 7;
      });

      // comments: the info line is not one
      b.comment("See you there");
      await until("the comment", () => a.comments().length === 1);
      expect(a.comments()[0]).toMatchObject({ author: two.address, text: "See you there" });
      expect(a.people()).toEqual([one.address]);
      expect(a.attachmentRef()).toContain("conv+root");

      // two opens of one item share the wave; it is let go after the last
      const again = await one.planner.open(made.id);
      expect(again.wave()).toBe(a.wave());
      a.close();
      expect(one.client.openWaves()).toHaveLength(1);
      again.close();
      b.close();
      await until("the waves to be let go", () => one.client.openWaves().length === 0);
    });

    it("opens a wave again that was closed under it", async () => {
      const name = `rex${tag()}`;
      const one = await device(name);
      const two = await device(name);
      const made = await one.planner.create({ title: "Plan" });
      await one.planner.whenSaved();
      const open = await one.planner.open(made.id);
      const events: boolean[] = [];
      open.subscribe((event) => events.push(event.reopened));
      const first = open.wave()!;
      // another part of the app, sharing the client, closes the wave
      first.close();
      expect(open.wave()).toBeNull();
      expect(open.text()).toBeNull();
      // the item stays in the list meanwhile
      expect(open.item()?.title).toBe("Plan");
      await until("the wave to be opened again", () => events.includes(true));
      expect(open.wave()).not.toBe(first);
      expect(open.text()).not.toBeNull();
      // and it is live again
      expect(await two.planner.adopt(made.waveId!)).not.toBeNull();
      await two.planner.update(made.id, { todo: true });
      await until("a change to arrive in the reopened wave", () => open.item()?.todo === true);
      open.close();
      await until("the wave to be let go", () => one.client.openWaves().length === 0);
    });

    it("has everything on the server when it says so, so the wave can be let go", async () => {
      const name = `pat${tag()}`;
      const one = await device(name);
      const two = await device(name);
      for (let i = 0; i < 6; i++) {
        // as the app does for an item made on a day of the calendar
        const made = await one.planner.create({
          title: `Trip ${i}`,
          start: "2026-12-10",
          tz: "UTC",
          parent: "home1",
          order: i,
        });
        await one.planner.whenSaved();
        const copy = await two.planner.adopt(made.waveId!);
        expect(copy, `round ${i}`).toMatchObject({
          title: `Trip ${i}`,
          start: "2026-12-10",
          parent: "home1",
          order: i,
        });
      }
      await until("the waves to be let go", () => one.client.openWaves().length === 0);
    });

    it("removing leaves the wave: gone from the own devices, what sat under it moves up", async () => {
      const name = `ivy${tag()}`;
      const one = await device(name);
      const two = await device(name);
      const top = await one.planner.create({ title: "Top" });
      const mid = await one.planner.create({ title: "Mid", parent: top.id });
      const leaf = await one.planner.create({ title: "Leaf", parent: mid.id });
      await one.planner.whenSaved();
      await until("the second device to list them", async () => {
        await two.planner.refresh();
        return [top, mid, leaf].every((i) => two.planner.item(i.id) !== undefined);
      });

      const removing = one.planner.remove(mid.id);
      // at once here
      expect(one.planner.item(mid.id)).toBeUndefined();
      await removing;
      expect(one.planner.item(leaf.id)?.parent).toBe(top.id);
      expect(one.planner.item(top.id)?.title).toBe("Top");
      await one.planner.whenSaved();

      // the other device of the account finds it gone
      await until("the second device to drop it", () => two.planner.item(mid.id) === undefined);
      expect(two.changes).toContainEqual({ kind: "items", changed: [], removed: [mid.id] });
      // and a wave this account is not on is no item
      expect(await two.planner.adopt(mid.waveId!)).toBeNull();
      // a round does not bring it back
      await one.planner.refresh();
      expect(one.planner.item(mid.id)).toBeUndefined();
    });

    it("still reads an item planator wrote, and rewrites its line only when it changes", async () => {
      const name = `olga${tag()}`;
      const writer = await stock(name);
      // the wave as planator left it: the old line with its link
      const { wave, rootBlipId } = await writer.createWave();
      const waveId = wave.waveId.serialise();
      wave.appendText(rootBlipId, "Dentist");
      wave.updateImplicitTitle();
      const card = wave.appendBlip();
      wave.editBlip(card, (d) =>
        writeCard(d, legacyCardText("Sat 2026-12-05 11:00 (UTC)"), legacyLink(waveId)),
      );
      rootOf(wave).editDocument(FIELDS_DOC, (d) => {
        writeField(d, "id", "olditem1");
        writeField(d, "card", card);
        writeField(d, "start", "2026-12-05T11:00", 1000);
        writeField(d, "tz", "UTC", 1000);
      });
      await wave.whenSaved();

      const one = await device(name);
      await until("the old item to be listed", async () => {
        await one.planner.refresh();
        return one.planner.item("olditem1") !== undefined;
      });
      expect(one.planner.item("olditem1")).toMatchObject({
        title: "Dentist",
        start: "2026-12-05T11:00",
        waveId,
      });

      // opened and looked at: the line stays as it was
      const open = await one.planner.open("olditem1");
      await new Promise((r) => setTimeout(r, 2500));
      expect(readCard(rootOf(wave).document(card))).toEqual({
        text: "Sat 2026-12-05 11:00 (UTC) · open in Planator",
        link: legacyLink(waveId),
      });
      open.close();

      // changed: the line is written as lines are now, in the same blip
      await one.planner.update("olditem1", { duration: 30 });
      await until(
        "the line to be rewritten",
        () => readCard(rootOf(wave).document(card))?.text === "Sat 2026-12-05 11:00, 30 min (UTC)",
      );
      expect(readCard(rootOf(wave).document(card))?.link).toBeNull();
      expect(blipsOf(wave)).toHaveLength(2);

      // everything taken away that the line said: the blip goes
      await one.planner.update("olditem1", { start: undefined, duration: undefined });
      await until("the info line to go", () => blipsOf(wave).length === 1);
      expect(readFields(rootOf(wave).documentView(FIELDS_DOC)).card).toBeUndefined();
      wave.close();
    });

    // ---- with other people: a device node has one account ----

    it.skipIf(mode === "device")("two people typing at once both keep their words", async () => {
      const alice = await device(`kim${tag()}`);
      const bob = await device(`lee${tag()}`);
      const made = await alice.planner.create({
        title: "Plan",
        note: "first line",
        participants: [person(bob.address)],
      });
      await alice.planner.whenSaved();
      expect(await bob.planner.adopt(made.waveId!)).toMatchObject({ note: "first line" });
      const a = await alice.planner.open(made.id);
      const b = await bob.planner.open(made.id);
      a.text()!.edit((d) => rdoc.lineContainers.appendLine(d, rdoc.XmlFragment.text("from alice")));
      b.text()!.edit((d) => rdoc.lineContainers.appendLine(d, rdoc.XmlFragment.text("from bob")));
      a.typed();
      b.typed();
      await until(
        "both lines on both sides",
        () => !!a.item()?.note.includes("from bob") && !!b.item()?.note.includes("from alice"),
      );
      await until("the same text on both sides", () => a.item()!.doc === b.item()!.doc);
      expect(a.item()!.note.split("\n").sort()).toEqual(["first line", "from alice", "from bob"]);
      a.close();
      b.close();
    });

    it.skipIf(mode === "device")("follows who is on the wave", async () => {
      const alice = await device(`gina${tag()}`);
      const bobName = `hal${tag()}`;
      const bob = await device(bobName);
      const made = await alice.planner.create({ title: "Standup", tz: "UTC" });
      const open = await alice.planner.open(made.id);
      expect(open.people()).toEqual([alice.address]);

      // a name stays a name, an address is put on the wave; one that cannot
      // be an address stays a name too
      await alice.planner.update(made.id, {
        participants: [
          person("Anna"),
          person(bob.address),
          { text: "x", address: "not an address" },
        ],
      });
      expect(open.people().sort()).toEqual([alice.address, bob.address].sort());
      expect(alice.planner.item(made.id)?.participants).toEqual([
        { text: "Anna" },
        { text: bob.address, address: bob.address },
        { text: "x" },
      ]);

      // bob has it as an item of his own: shared, but not its place in alice's tree
      await alice.planner.update(made.id, { parent: "project1", order: 3 });
      await has(bob, made.id, (i) => i.title === "Standup", "the item on bob's side");
      expect(bob.planner.item(made.id)?.parent).toBeUndefined();
      expect(bob.planner.item(made.id)?.order).toBeUndefined();
      expect(bob.planner.item(made.id)?.participants.map((p) => p.text)).toEqual([
        "Anna",
        bob.address,
        "x",
      ]);

      // bob, in a client with no planner, replies and then leaves
      const other = await stock(bobName);
      const wave = await other.openWave(made.waveId!);
      wave.appendBlip({ text: "Running late" });
      await until("the reply", () => open.comments().length === 1);
      expect(open.comments()[0]).toMatchObject({ author: bob.address, text: "Running late" });
      wave.removeParticipant(bob.address);
      // the list follows at once for the views, and the wave's copy after a moment
      await until(
        "bob to leave the list",
        () => alice.planner.item(made.id)?.participants.length === 2,
      );
      await until("bob's planner to drop the item", () => bob.planner.item(made.id) === undefined);
      await until("the stored list and the line to follow", () => {
        const root = rootOf(open.wave()!);
        const stored = readFields(root.documentView(FIELDS_DOC));
        const line = stored.card ? readCard(root.document(stored.card))?.text : undefined;
        return (
          JSON.stringify(stored.fields.participants?.value) ===
            JSON.stringify([{ text: "Anna" }, { text: "x" }]) && line === "with Anna, x"
        );
      });
      open.close();
    });

    it.skipIf(mode === "device")("removing keeps the wave for the others on it", async () => {
      const alice = await device(`ivy${tag()}`);
      const bobName = `jack${tag()}`;
      const bob = await device(bobName);
      const made = await alice.planner.create({
        title: "Shared thing",
        participants: [person(bob.address)],
      });
      await has(bob, made.id, (i) => i.title === "Shared thing", "the item on bob's side");
      await alice.planner.remove(made.id);
      expect(alice.planner.item(made.id)).toBeUndefined();

      // bob still has it, as an item and as a wave
      await bob.planner.refresh();
      expect(bob.planner.item(made.id)?.title).toBe("Shared thing");
      const other = await stock(bobName);
      const wave = await other.openWave(made.waveId!);
      expect(wave.title()).toBe("Shared thing");
      expect(wave.participants().map((p) => p.address)).toEqual([bob.address]);
      wave.close();
    });
  });
}

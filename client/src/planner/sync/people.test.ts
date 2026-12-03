import { describe, expect, it } from "vitest";
import { person } from "../model/item";
import { addressesOf, people3, seenPeople } from "./people";

describe("people against who is on the wave", () => {
  const skip = new Set(["me@x", "maker@x"]);

  it("puts a new address on the wave and leaves names alone", () => {
    const m = people3([person("Anna"), person("bob@x")], ["me@x"], [], skip);
    expect(m.add).toEqual(["bob@x"]);
    expect(m.remove).toEqual([]);
    expect(m.list.map((p) => p.text)).toEqual(["Anna", "bob@x"]);
  });

  it("takes someone off the wave when they left the list", () => {
    const m = people3([person("Anna")], ["me@x", "bob@x"], ["bob@x"], skip);
    expect(m.remove).toEqual(["bob@x"]);
    expect(m.list).toEqual([{ text: "Anna" }]);
  });

  it("lists someone another client put on the wave", () => {
    const m = people3([], ["me@x", "carol@x", "maker@x"], [], skip);
    expect(m.list).toEqual([{ text: "carol@x", address: "carol@x" }]);
    expect(m.add).toEqual([]);
    expect(m.remove).toEqual([]);
  });

  it("drops from the list someone another client took off the wave", () => {
    const m = people3([person("bob@x")], ["me@x"], ["bob@x"], skip);
    expect(m.list).toEqual([]);
    expect(m.add).toEqual([]);
  });

  it("keeps the viewer and the maker in the list when they were put there", () => {
    const m = people3([person("me@x"), person("maker@x")], ["me@x", "maker@x"], [], skip);
    expect(m.list.map((p) => p.text)).toEqual(["me@x", "maker@x"]);
    expect(m.add).toEqual([]);
    expect(m.remove).toEqual([]);
  });

  it("lists an address once", () => {
    const m = people3([person("bob@x"), person("bob@x")], ["me@x"], [], skip);
    expect(m.add).toEqual(["bob@x"]);
    expect(m.list).toHaveLength(1);
  });

  it("with nothing changed here, shows the list as the wave has it", () => {
    const list = [person("Anna"), person("bob@x"), person("dan@x")];
    expect(addressesOf(list)).toEqual(["bob@x", "dan@x"]);
    // dan was taken off the wave, erin was put on it
    expect(seenPeople(list, ["me@x", "bob@x", "erin@x"], skip)).toEqual([
      { text: "Anna" },
      { text: "bob@x", address: "bob@x" },
      { text: "erin@x", address: "erin@x" },
    ]);
  });
});

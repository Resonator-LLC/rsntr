// Public waves: reading where the conversation says it is public.

import { expect, test } from "vitest";

import { ParticipantId, WaveId, WaveletId } from "../../../model/id";
import { WaveView } from "../../../model/wavelet";
import { describePublicPlaces, readPublicPlaces } from "../publicWave";

function conversation() {
  const view = new WaveView(WaveId.of("example.com", "w+1"), ParticipantId.of("alice@example.com"), { timestamp: 1 });
  return view.createWavelet(WaveletId.of("example.com", "conv+root"));
}

test("a wave without the document is public nowhere", () => {
  expect(readPublicPlaces(conversation().data())).toEqual([]);
});

test("the places are read once a server, and what is not one is skipped", () => {
  const wavelet = conversation();
  wavelet.editDocument("public", (d) => {
    const add = (tag: string, attributes: Record<string, string>): void => {
      d.createElement(d.view().size(), tag, Object.entries(attributes));
    };
    add("public", { at: "example.com", mode: "link" });
    add("public", { at: "other.example", mode: "indexed" });
    add("public", { at: "example.com", mode: "indexed" });
    add("public", { at: "third.example", mode: "everything" });
    add("public", { mode: "link" });
    add("private", { at: "fourth.example", mode: "link" });
  });
  const places = readPublicPlaces(wavelet.data());
  expect(places).toEqual([
    { at: "example.com", mode: "link" },
    { at: "other.example", mode: "indexed" },
  ]);
  expect(describePublicPlaces(places)).toBe(
    "Anyone can read this wave at example.com, other.example, and search engines may list it.",
  );
  expect(describePublicPlaces([{ at: "example.com", mode: "link" }])).toBe("Anyone can read this wave at example.com.");
});

// Makes the emoji data of the reaction picker and of the server's check
// from the Unicode files. Run it when a new emoji version is wanted:
//
//   curl -fsSLO https://unicode.org/Public/emoji/latest/emoji-test.txt
//   curl -fsSLO https://raw.githubusercontent.com/unicode-org/cldr/main/common/annotations/en.xml
//   node client/scripts/gen-emoji.mjs emoji-test.txt en.xml
//
// It writes, from the repository root:
// - crates/resonator-server/src/reactions/emoji.txt: every fully-qualified
//   emoji, one a line: what the server takes as a reaction.
// - client/src/shared/emoji/data.json: the picker's emoji by group, each
//   `[emoji, name, keywords, version]`, without the skin tone variants.
//
// The data is Unicode's (https://www.unicode.org/license.txt).

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const [testFile, annotationsFile] = process.argv.slice(2);
if (testFile === undefined || annotationsFile === undefined) {
  console.error("usage: gen-emoji.mjs emoji-test.txt en.xml");
  process.exit(1);
}
const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

const unescape = (s) =>
  s.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'");
const bare = (s) => s.replace(/️/g, "");

// Keywords by emoji (without variation selectors).
const keywords = new Map();
for (const match of readFileSync(annotationsFile, "utf8").matchAll(/<annotation cp="([^"]+)">([^<]*)<\/annotation>/g)) {
  keywords.set(bare(unescape(match[1])), unescape(match[2]).split("|").map((k) => k.trim().toLowerCase()).filter(Boolean));
}

const all = [];
const groups = [];
let group = null;
let version = "";
for (const line of readFileSync(testFile, "utf8").split("\n")) {
  const versionLine = /^# Version: (\S+)/.exec(line);
  if (versionLine !== null) {
    version = versionLine[1];
  }
  const groupLine = /^# group: (.+)$/.exec(line);
  if (groupLine !== null) {
    group = { name: groupLine[1].trim(), emoji: [] };
    if (group.name !== "Component") {
      groups.push(group);
    }
    continue;
  }
  const entry = /^([0-9A-F ]+?)\s*; fully-qualified\s*# (\S+) E(\d+\.\d+) (.+)$/.exec(line);
  if (entry === null || group === null || group.name === "Component") {
    continue;
  }
  const points = entry[1].split(" ").map((p) => parseInt(p, 16));
  const emoji = String.fromCodePoint(...points);
  if (emoji !== entry[2]) {
    throw new Error(`line and code points differ: ${line}`);
  }
  all.push(emoji);
  if (points.some((p) => p >= 0x1f3fb && p <= 0x1f3ff)) {
    continue;
  }
  const name = entry[4].trim().toLowerCase();
  const words = new Set(name.split(/[^a-z0-9]+/).filter(Boolean));
  const extra = (keywords.get(bare(emoji)) ?? []).filter((k) => !words.has(k) && k !== name);
  group.emoji.push([emoji, name, extra.join(" "), Number(entry[3])]);
}
if (all.length < 3000 || new Set(all).size !== all.length) {
  throw new Error(`unexpected emoji list: ${all.length}`);
}

writeFileSync(join(root, "crates/resonator-server/src/reactions/emoji.txt"), all.join("\n") + "\n");
writeFileSync(join(root, "client/src/shared/emoji/data.json"), JSON.stringify({ version, groups }) + "\n");
console.log(`emoji ${version}: ${all.length} for the server, ${groups.reduce((n, g) => n + g.emoji.length, 0)} for the picker`);

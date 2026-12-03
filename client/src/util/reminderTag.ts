// The tag of a reminder's notification. One reminder can arrive several
// ways (the client's own ring, the node's notice, the node's push), and
// notifications with the same tag replace each other. So every way must
// make the same tag: `<waveId>/reminder/<due ms>`.
//
// The node makes it in `tag` of `crates/resonator-server/src/planner/job.rs`.
// The cases both sides must agree on are in the shared test file
// (`tags` in `crates/resonator-server/testdata/planner/items.json`).
// Change both sides together.

import { sha256 } from "../model/version/sha256";

/** The longest tag, in bytes of UTF-8 (`MAX_TAG_BYTES` in the node). */
export const MAX_TAG_BYTES = 200;

const encoder = new TextEncoder();

/**
 * The tag of the reminder of a wave that is due at `at` (ms since the
 * epoch). For a wave id so long that the tag would pass `MAX_TAG_BYTES`,
 * the first 16 bytes of the SHA-256 of the wave id, in hex, stand for it.
 */
export function reminderTag(waveId: string, at: number): string {
  const tag = `${waveId}/reminder/${at}`;
  // A UTF-16 unit is at most three bytes of UTF-8: most tags need no count.
  if (tag.length * 3 <= MAX_TAG_BYTES || encoder.encode(tag).length <= MAX_TAG_BYTES) {
    return tag;
  }
  const digest = sha256(encoder.encode(waveId));
  let short = "";
  for (const byte of digest.subarray(0, 16)) {
    short += byte.toString(16).padStart(2, "0");
  }
  return `${short}/reminder/${at}`;
}

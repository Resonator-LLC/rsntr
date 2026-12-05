import { describe, expect, test } from "vitest";

import type { SessionInfo } from "../../net/http";
import { formatLimit, overLimit, refusedAsTooLarge } from "./attachments";

const session = (attachmentMaxSize?: number): SessionInfo => ({
  domain: "example.com",
  address: "alice@example.com",
  idSeed: "s",
  websocketAddress: "h:1",
  registrationEnabled: false,
  socketToken: null,
  ...(attachmentMaxSize === undefined ? {} : { attachmentMaxSize }),
});

describe("the size limit of attachments", () => {
  test("a file over the server's limit is named with the limit", () => {
    const info = session(50 * 1024 * 1024);
    expect(overLimit(info, "film.mp4", 50 * 1024 * 1024 + 1)).toBe("film.mp4 is over 50 MB and was left out.");
    expect(overLimit(info, "", 60 * 1024 * 1024)).toBe("The file is over 50 MB and was left out.");
  });

  test("a file at the limit or under it goes on", () => {
    const info = session(1000);
    expect(overLimit(info, "a.txt", 1000)).toBe(null);
    expect(overLimit(info, "a.txt", 0)).toBe(null);
  });

  test("without a limit from the server nothing is refused here", () => {
    expect(overLimit(session(), "a.bin", 10 ** 12)).toBe(null);
    expect(overLimit(null, "a.bin", 10 ** 12)).toBe(null);
  });

  test("a limit is written as a person reads it", () => {
    expect(formatLimit(25 * 1024 * 1024)).toBe("25 MB");
    expect(formatLimit(4 * 1024 * 1024 * 1024)).toBe("4 GB");
    expect(formatLimit(1536 * 1024 * 1024)).toBe("1.5 GB");
    expect(formatLimit(500 * 1024)).toBe("500 KB");
    expect(formatLimit(1000)).toBe("1000 bytes");
  });

  test("the server's refusal of a large file is told apart", () => {
    expect(refusedAsTooLarge(Object.assign(new Error("too large"), { status: 413 }))).toBe(true);
    expect(refusedAsTooLarge(Object.assign(new Error("gone"), { status: 404 }))).toBe(false);
    expect(refusedAsTooLarge("413")).toBe(false);
  });
});

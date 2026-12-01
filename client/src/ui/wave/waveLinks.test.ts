import { describe, expect, test } from "vitest";

import { waveIdOfRef, waveRefOfUrl } from "./waveLinks";

const here = { origin: "https://rsntr.net", localDomain: "rsntr.net" };
// A device: the page is the node's, the waves are of other hosts.
const device = { origin: "http://127.0.0.1:7000", localDomain: "local.device" };

describe("waveRefOfUrl", () => {
  test("the client's fragment form", () => {
    expect(waveRefOfUrl("https://rsntr.net/#rsntr.net/w+abc", here)).toBe("rsntr.net/w+abc");
    expect(waveRefOfUrl("https://rsntr.net/#/rsntr.net/w+abc", here)).toBe("rsntr.net/w+abc");
    expect(waveRefOfUrl("https://rsntr.net/#!rsntr.net/w+abc", here)).toBe("rsntr.net/w+abc");
    expect(waveRefOfUrl("https://rsntr.net/#rsntr.net/w+abc/~/conv+root/b+x", here)).toBe(
      "rsntr.net/w+abc/~/conv+root/b+x",
    );
  });

  test("the redirect and the short form", () => {
    expect(waveRefOfUrl("https://rsntr.net/waveref/rsntr.net/w+abc", here)).toBe("rsntr.net/w+abc");
    expect(waveRefOfUrl("https://rsntr.net/w+abc", here)).toBe("rsntr.net/w+abc");
    expect(waveRefOfUrl("http://other.example/w+abc", here)).toBe("other.example/w+abc");
  });

  test("a wave of another host, seen on a device", () => {
    expect(waveRefOfUrl("https://rsntr.net/#rsntr.net/w+abc", device)).toBe("rsntr.net/w+abc");
    expect(waveRefOfUrl("https://rsntr.net/w+abc", device)).toBe("rsntr.net/w+abc");
  });

  test("this page's own links, whatever its host is called", () => {
    expect(waveRefOfUrl("http://127.0.0.1:7000/#rsntr.net/w+abc", device)).toBe("rsntr.net/w+abc");
    expect(waveRefOfUrl("http://127.0.0.1:7000/w+abc", device)).toBe("local.device/w+abc");
    expect(waveRefOfUrl("http://127.0.0.1:7000/w+abc", { ...device, localDomain: null })).toBeNull();
  });

  test("another site with a waveref in its address is not a wave link", () => {
    expect(waveRefOfUrl("https://evil.example/#rsntr.net/w+abc", here)).toBeNull();
    expect(waveRefOfUrl("https://evil.example/waveref/rsntr.net/w+abc", here)).toBeNull();
    expect(waveRefOfUrl("https://rsntr.net@evil.example/w+abc", here)).toBe(null);
  });

  test("other links are not wave links", () => {
    for (const href of [
      "https://rsntr.net/",
      "https://rsntr.net/#",
      "https://rsntr.net/#section",
      "https://rsntr.net/#rsntr.net/abc",
      "https://rsntr.net/notes/#rsntr.net/w+abc",
      "https://rsntr.net/w+",
      "https://rsntr.net/w+abc/more",
      "https://rsntr.net/w+abc?x=1",
      "https://rsntr.net/planator/",
      "mailto:a@rsntr.net",
      "javascript:alert(1)",
      "not a url",
    ]) {
      expect(waveRefOfUrl(href, here), href).toBeNull();
    }
  });
});

describe("waveIdOfRef", () => {
  test("the wave of a waveref", () => {
    expect(waveIdOfRef("rsntr.net/w+abc")).toBe("rsntr.net/w+abc");
    expect(waveIdOfRef("RSNTR.net/w+abc/~/conv+root/b+x")).toBe("rsntr.net/w+abc");
    expect(waveIdOfRef("rsntr.net/abc")).toBeNull();
    expect(waveIdOfRef("w+abc")).toBeNull();
  });
});

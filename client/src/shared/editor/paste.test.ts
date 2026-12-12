// @vitest-environment happy-dom
// When a paste that holds files is taken as files rather than as text.

import { describe, expect, test } from "vitest";

import { pasteAsFiles } from "./paste";

describe("pasteAsFiles", () => {
  test("no files: text", () => {
    expect(pasteAsFiles(0, "")).toBe(false);
    expect(pasteAsFiles(0, "<img src='a.png'>")).toBe(false);
  });

  test("a screenshot or copied files (no HTML): files", () => {
    expect(pasteAsFiles(1, "")).toBe(true);
    expect(pasteAsFiles(3, "")).toBe(true);
  });

  test("an image copied in a browser (a bare <img>): files", () => {
    expect(pasteAsFiles(1, '<meta charset="utf-8"><img src="https://example.com/a.png" alt="">')).toBe(true);
  });

  test("text with a picture of it (a word processor, a spreadsheet): text", () => {
    expect(pasteAsFiles(1, "<p>Quarterly <b>numbers</b></p>")).toBe(false);
    expect(pasteAsFiles(1, "<table><tr><td>1</td><td>2</td></tr></table>")).toBe(false);
  });
});

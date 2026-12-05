import { describe, expect, test } from "vitest";

import { extensionOf, formatSize, kindLabel, kindOf } from "./fileKind";

describe("the kind of a file", () => {
  test("goes by the end of the name first", () => {
    expect(kindOf("Lease.PDF", "application/octet-stream")).toBe("pdf");
    expect(kindOf("cat.jpeg", "")).toBe("image");
    expect(kindOf("budget.xlsx", "application/zip")).toBe("spreadsheet");
    expect(kindOf("talk.key", "")).toBe("slides");
    expect(kindOf("backup.tar.gz", "")).toBe("archive");
    expect(kindOf("main.rs", "text/plain")).toBe("code");
    expect(kindOf("song.flac", "")).toBe("audio");
    expect(kindOf("clip.webm", "")).toBe("video");
    expect(kindOf("letter.docx", "")).toBe("document");
    expect(kindOf("readme.md", "")).toBe("text");
  });

  test("then by the content type", () => {
    expect(kindOf("scan", "application/pdf")).toBe("pdf");
    expect(kindOf("photo", "image/heic")).toBe("image");
    expect(kindOf("data.bin", "application/vnd.ms-excel")).toBe("spreadsheet");
    expect(kindOf("notes", "text/plain")).toBe("text");
    expect(kindOf("page", "text/html")).toBe("code");
    expect(kindOf("thing.xyz", "application/octet-stream")).toBe("other");
    expect(kindOf(".hidden", "")).toBe("other");
  });

  test("has an extension only after a dot inside the name", () => {
    expect(extensionOf("a.b.C")).toBe("c");
    expect(extensionOf(".profile")).toBe("");
    expect(extensionOf("name.")).toBe("");
    expect(extensionOf("plain")).toBe("");
  });

  test("is named for the Kind column", () => {
    expect(kindLabel("pdf", "Lease.pdf")).toBe("PDF");
    expect(kindLabel("image", "cat.png")).toBe("Picture (PNG)");
    expect(kindLabel("archive", "all.zip")).toBe("ZIP archive");
    expect(kindLabel("other", "thing.xyz")).toBe("XYZ file");
    expect(kindLabel("other", "thing")).toBe("File");
    expect(kindLabel("text", "notes")).toBe("Text");
  });
});

describe("a size", () => {
  test("reads as a person says it", () => {
    expect(formatSize(0)).toBe("0 bytes");
    expect(formatSize(1)).toBe("1 byte");
    expect(formatSize(1023)).toBe("1023 bytes");
    expect(formatSize(1536)).toBe("1.5 KB");
    expect(formatSize(25 * 1024 * 1024)).toBe("25 MB");
    expect(formatSize(3.2 * 1024 ** 3)).toBe("3.2 GB");
    expect(formatSize(-1)).toBe("");
  });
});

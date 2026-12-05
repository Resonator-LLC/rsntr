import { describe, expect, it } from "vitest";
import * as conversation from "../../model/conversation";
import * as rdoc from "../../model/doc";
import * as docop from "../../model/docop";
import {
  addFile,
  emptyDoc,
  isBlank,
  loadDoc,
  readDoc,
  removeFile,
  renameFile,
  replaceOp,
  saveDoc,
  setFirstLine,
  sharedDoc,
  sharedText,
  textDoc,
} from "./doc";

function bold(doc: docop.BootstrapDocument, word: string) {
  const sink = new rdoc.StandaloneDocument(doc);
  const d = sink.mutable();
  const at = d.toXmlString().indexOf(word);
  expect(at).toBeGreaterThan(0);
  // locations count an element start or end as one, a character as one
  const view = d.view();
  const body = conversation.blips.body(view)!;
  let loc = -1;
  for (let i = view.contentStart(body); i < view.contentEnd(body); i++) {
    if (d.textBetween(i, i + word.length) === word) loc = i;
  }
  d.setAnnotation(loc, loc + word.length, "style/fontWeight", "bold");
  return sink.document();
}

describe("the text of an item", () => {
  it("starts empty, with a line for the title", () => {
    expect(readDoc(emptyDoc())).toEqual({ title: "", note: "", pictures: [] });
    expect(isBlank(emptyDoc())).toBe(true);
  });

  it("takes the first line as the title", () => {
    const doc = textDoc("Dinner\nbring wine\n\nand bread");
    expect(readDoc(doc)).toEqual({
      title: "Dinner",
      note: "bring wine\n\nand bread",
      pictures: [],
    });
    expect(conversation.title.extractTitle(doc)).toBe("Dinner");
    expect(isBlank(doc)).toBe(false);
    expect(readDoc(textDoc("Only a title")).note).toBe("");
  });

  it("survives being stored, formatting and all", () => {
    const doc = bold(textDoc("Dinner\nbring red wine"), "red");
    const text = saveDoc(doc);
    const back = loadDoc(text);
    expect(saveDoc(back)).toBe(text);
    expect(back.toXmlString()).toBe(doc.toXmlString());
    expect(back.toXmlString()).toContain("fontWeight");
    expect(readDoc(loadDoc("not a document"))).toEqual({ title: "", note: "", pictures: [] });
  });

  it("makes any document into any other with one operation", () => {
    const from = bold(textDoc("Old title\nold note"), "note");
    const to = textDoc("New title\nnew note\nthird line");
    const target = new docop.BootstrapDocument();
    target.consume(from.asOperation());
    target.consume(replaceOp(from, to));
    expect(saveDoc(target)).toBe(saveDoc(to));
  });

  it("makes a text of what another app shared", () => {
    expect(sharedText({ title: "A page", text: "A page", url: "https://example.org/a" })).toBe(
      "A page\nhttps://example.org/a",
    );
    expect(sharedText({ text: "look https://example.org/a", url: "https://example.org/a" })).toBe(
      "look https://example.org/a",
    );
    const read = readDoc(
      loadDoc(
        saveDoc(sharedDoc("Receipt\nfrom the shop", [{ att: "abc123", name: "receipt.jpg" }])),
      ),
    );
    expect(read.title).toBe("Receipt");
    expect(read.note.trim()).toBe("from the shop");
    expect(read.pictures).toEqual([{ att: "abc123", name: "receipt.jpg" }]);
  });
});

describe("the files in a text, changed in place", () => {
  const edit = (doc: docop.BootstrapDocument, change: (d: rdoc.MutableDocument) => void) => {
    const sink = new rdoc.StandaloneDocument(doc);
    change(sink.mutable());
    return sink.document();
  };

  it("adds a file on a line of its own, and takes it out with the line", () => {
    let doc = textDoc("Contracts");
    doc = edit(doc, (d) => addFile(d, { att: "example.com/a1", name: "Lease.pdf" }));
    doc = edit(doc, (d) => addFile(d, { att: "example.com/a2", name: "notes.txt" }));
    expect(readDoc(doc)).toEqual({
      title: "Contracts",
      note: "",
      pictures: [
        { att: "example.com/a1", name: "Lease.pdf" },
        { att: "example.com/a2", name: "notes.txt" },
      ],
    });
    let gone = false;
    doc = edit(doc, (d) => (gone = removeFile(d, "example.com/a1")));
    expect(gone).toBe(true);
    expect(readDoc(doc)).toEqual({
      title: "Contracts",
      note: "",
      pictures: [{ att: "example.com/a2", name: "notes.txt" }],
    });
    doc = edit(doc, (d) => expect(removeFile(d, "example.com/nope")).toBe(false));
    doc = edit(doc, (d) => removeFile(d, "example.com/a2"));
    expect(readDoc(doc)).toEqual({ title: "Contracts", note: "", pictures: [] });
    expect(saveDoc(doc)).toBe(saveDoc(textDoc("Contracts")));
  });

  it("keeps the title line when the file sits on it", () => {
    let doc = edit(emptyDoc(), (d) => {
      const view = d.view();
      const body = conversation.blips.body(view)!;
      d.insertXml(
        view.contentEnd(body),
        rdoc.XmlFragment.text("x").wrap("caption").wrapWithAttributes("image", docop.Attributes.fromRecord({ attachment: "a" })),
      );
    });
    expect(readDoc(doc).pictures).toHaveLength(1);
    doc = edit(doc, (d) => removeFile(d, "a"));
    expect(saveDoc(doc)).toBe(saveDoc(emptyDoc()));
  });

  it("renames a file", () => {
    let doc = sharedDoc("Contracts", [
      { att: "a1", name: "scan-001.pdf" },
      { att: "a2", name: "" },
    ]);
    doc = edit(doc, (d) => expect(renameFile(d, "a1", "Lease.pdf")).toBe(true));
    doc = edit(doc, (d) => expect(renameFile(d, "a2", "Plan.txt")).toBe(true));
    doc = edit(doc, (d) => expect(renameFile(d, "a3", "x")).toBe(false));
    expect(readDoc(doc).pictures).toEqual([
      { att: "a1", name: "Lease.pdf" },
      { att: "a2", name: "Plan.txt" },
    ]);
  });

  it("writes the title anew and leaves the rest", () => {
    let doc = sharedDoc("Contracts\nsecond line", [{ att: "a1", name: "Lease.pdf" }]);
    doc = edit(doc, (d) => setFirstLine(d, "Signed\ncontracts"));
    expect(readDoc(doc)).toEqual({
      title: "Signed contracts",
      note: "second line",
      pictures: [{ att: "a1", name: "Lease.pdf" }],
    });
    doc = edit(emptyDoc(), (d) => setFirstLine(d, "Work"));
    expect(readDoc(doc).title).toBe("Work");
    doc = edit(doc, (d) => setFirstLine(d, ""));
    expect(readDoc(doc).title).toBe("");
  });
});

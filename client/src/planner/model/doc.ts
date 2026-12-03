// The text of an item is a wave document, the same kind a blip holds: lines,
// formatting, links, pictures and files in the text. Its first line is the
// item's title. In a wave it is the root blip itself; an Item carries it as
// a string (saveDoc). No waves or screens here, only the document.
import * as conversation from "../../model/conversation";
import * as rdoc from "../../model/doc";
import * as docop from "../../model/docop";
import * as wire from "../../wire";

export type Document = docop.BootstrapDocument;

const LINE = rdoc.LINE_TAGNAME;

export function saveDoc(doc: Document): string {
  return wire.ProtocolDocumentOperation.encode(wire.serializeDocOp(doc.asOperation()));
}

export function emptyDoc(): Document {
  const doc = new docop.BootstrapDocument();
  // a body with one line, marked as the title that follows what is typed
  doc.consume(conversation.title.emptyDocumentWithTitle());
  return doc;
}

export function loadDoc(text: string | undefined): Document {
  if (!text) return emptyDoc();
  try {
    const doc = new docop.BootstrapDocument();
    doc.consume(wire.deserializeDocOp(wire.ProtocolDocumentOperation.parse(text)));
    return doc;
  } catch {
    return emptyDoc();
  }
}

// a document from plain text: the first line is the title
export function textDoc(text: string): Document {
  const sink = new rdoc.StandaloneDocument(emptyDoc());
  const d = sink.mutable();
  const lines = text.split("\n");
  const body = conversation.blips.body(d.view())!;
  let at = d.view().contentEnd(body);
  if (lines[0]) {
    d.insertText(at, lines[0]);
    at += lines[0].length;
  }
  for (const line of lines.slice(1)) {
    d.createElement(at, LINE, []);
    if (line) d.insertText(at + 2, line);
    at += 2 + line.length;
  }
  conversation.title.maybeFindAndSetImplicitTitle(d);
  return sink.document();
}

export interface Picture {
  att: string;
  name: string;
}

// a document for something handed in from outside (another app's share
// sheet): the text, then each picture or file on a line of its own
export function sharedDoc(text: string, files: Picture[] = []): Document {
  const sink = new rdoc.StandaloneDocument(textDoc(text));
  const d = sink.mutable();
  for (const file of files) {
    rdoc.lineContainers.appendLine(d);
    const caption = (file.name ? rdoc.XmlFragment.text(file.name) : rdoc.XmlFragment.empty()).wrap(
      "caption",
    );
    rdoc.lineContainers.appendToLastLine(
      d,
      caption.wrapWithAttributes("image", docop.Attributes.fromRecord({ attachment: file.att })),
    );
  }
  return sink.document();
}

// what was shared as a title, a text and a link, each optional, as one text
export function sharedText(parts: { title?: string; text?: string; url?: string }): string {
  const out: string[] = [];
  for (const part of [parts.title, parts.text, parts.url]) {
    const t = (part ?? "").replace(/\r\n?/g, "\n").trim();
    // apps often repeat the link in the text, or the title as the text
    if (t && !out.some((o) => o.includes(t))) out.push(t);
  }
  return out.join("\n");
}

export interface Read {
  title: string;
  // the lines after the first, as plain text
  note: string;
  pictures: Picture[];
}

export function readDoc(doc: Document): Read {
  const view = new rdoc.DocView(doc);
  const body = conversation.blips.body(view);
  const lines: string[] = [];
  const pictures: Picture[] = [];
  if (body !== null) {
    for (const node of view.children(body)) {
      if (view.isElement(node) && view.hasTag(node, LINE)) lines.push("");
      else if (view.isText(node)) {
        if (lines.length === 0) lines.push("");
        lines[lines.length - 1] += view.text(node) ?? "";
      } else if (view.hasTag(node, "image")) {
        const att = view.attribute(node, "attachment");
        if (att) pictures.push({ att, name: view.textContent(node) });
      }
    }
  }
  while (lines.length > 1 && !lines[lines.length - 1]?.trim()) lines.pop();
  return { title: lines[0] ?? "", note: lines.slice(1).join("\n"), pictures };
}

export function isBlank(doc: Document): boolean {
  const r = readDoc(doc);
  return !r.title.trim() && !r.note.trim() && r.pictures.length === 0;
}

// the operation that makes one document into another, whatever they hold:
// everything out, everything in. for a document nobody else changed meanwhile
export function replaceOp(from: Document, to: Document): docop.DocOp {
  return docop.compose(docop.invert(from.asOperation()), to.asOperation());
}

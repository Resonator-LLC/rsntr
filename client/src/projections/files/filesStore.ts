// What the Files view keeps while it is shown, and what it does: what the
// server told of files, the waves of the automatic folders, the uploads
// on their way, and making, renaming, moving and deleting folders and
// files.
//
// A folder is a planner item (`PlannerStore`). Its files are the
// attachments in its text; adding one is an upload and then an element in
// the text, removing one is the element out and then the attachment gone.
// A file cannot change its wave: moving it uploads it again to the other
// folder (docs/files.md).
import { type ReadonlySignal, signal } from "@preact/signals";

import type { WaveClient } from "../../client";
import type { MutableDocument } from "../../model/doc";
import type { WaveFile, WaveFiles } from "../../net/http";
import { itemDoc, type Item } from "../../planner";
import type { PlannerStore } from "../../planner/stores/plannerStore";
import { AttachmentIdGenerator, baseFileName, overLimit, refusedAsTooLarge } from "../../shared/wave/attachments";
import { type FileView, folderName, foldersUnder, freeName } from "./filesModel";

/** Pages of an automatic folder read at once. */
const AUTO_PAGES = 6;

export interface AutoState {
  readonly waves: readonly WaveFiles[];
  readonly loading: boolean;
  /** There are more waves than were read. */
  readonly more: boolean;
  readonly failed: boolean;
}

/** A file on its way into a folder. */
export interface Transfer {
  readonly key: number;
  readonly name: string;
  /** The folder it goes to. */
  readonly folder: string;
}

export interface FilesStoreOptions {
  readonly client: WaveClient;
  readonly planner: PlannerStore;
  /** Something could not be done; the text is for the user. */
  readonly report: (text: string) => void;
  /** Reads a file that is on the server; the default asks the attachment's address. */
  readonly fetchBlob?: (url: string) => Promise<Blob>;
  /** The waits before asking the server again to let deleted files go. */
  readonly retryDelaysMs?: readonly number[];
}

/** The waits between tries of a cleanup on the server. */
const RETRY_DELAYS_MS: readonly number[] = [500, 2000];

/** A name no file of the folder has: `a.txt`, `a (2).txt`, ... */
export function freeFileName(taken: readonly string[], wanted: string): string {
  const have = new Set(taken.map((name) => name.toLowerCase()));
  if (!have.has(wanted.toLowerCase())) return wanted;
  const dot = wanted.lastIndexOf(".");
  const [stem, ext] = dot > 0 ? [wanted.slice(0, dot), wanted.slice(dot)] : [wanted, ""];
  for (let n = 2; ; n++) {
    const name = `${stem} (${n})${ext}`;
    if (!have.has(name.toLowerCase())) return name;
  }
}

const clean = (name: string): string => name.replace(/[\r\n\u2028\u2029]/g, " ").trim();

export class FilesStore {
  private readonly knownSignal = signal<ReadonlyMap<string, WaveFile>>(new Map());
  private readonly autoSignal = signal<ReadonlyMap<string, AutoState>>(new Map());
  private readonly transfersSignal = signal<readonly Transfer[]>([]);

  /** What the server told of files, by attachment id. */
  readonly known: ReadonlySignal<ReadonlyMap<string, WaveFile>> = this.knownSignal;
  /** The waves of the automatic folders read so far, by `autoKey`. */
  readonly auto: ReadonlySignal<ReadonlyMap<string, AutoState>> = this.autoSignal;
  /** The files on their way into folders. */
  readonly transfers: ReadonlySignal<readonly Transfer[]> = this.transfersSignal;

  private readonly asked = new Set<string>();
  private readonly autoRound = new Map<string, number>();
  private ids: AttachmentIdGenerator | null = null;
  private count = 0;
  private disposed = false;

  constructor(private readonly options: FilesStoreOptions) {}

  dispose(): void {
    this.disposed = true;
  }

  // ---- reading ----

  /** Asks the server about the files of a folder, unless all are known. */
  loadFolder(item: Item, again = false): void {
    const waveId = item.waveId;
    if (waveId === undefined || this.asked.has(waveId)) return;
    const known = this.knownSignal.peek();
    if (!again && item.assets.every((id) => known.has(id))) return;
    this.asked.add(waveId);
    this.options.client.api.files
      .of(waveId)
      .then((files) => {
        if (this.disposed || files.length === 0) return;
        const next = new Map(this.knownSignal.peek());
        for (const file of files) next.set(file.id, file);
        this.knownSignal.value = next;
      })
      .catch(() => undefined)
      .finally(() => this.asked.delete(waveId));
  }

  /** Reads the waves of an automatic folder (again). */
  async loadAuto(key: string, query: string): Promise<void> {
    const round = (this.autoRound.get(key) ?? 0) + 1;
    this.autoRound.set(key, round);
    const put = (state: AutoState): void => {
      if (this.disposed || this.autoRound.get(key) !== round) return;
      this.autoSignal.value = new Map(this.autoSignal.peek()).set(key, state);
    };
    const before = this.autoSignal.peek().get(key);
    put({ waves: before?.waves ?? [], loading: true, more: false, failed: false });
    try {
      const waves: WaveFiles[] = [];
      let index: number | null = 0;
      for (let page = 0; page < AUTO_PAGES && index !== null; page++) {
        const got = await this.options.client.api.files.list(query, index, 100);
        waves.push(...got.waves);
        index = got.next;
      }
      put({ waves, loading: false, more: index !== null, failed: false });
    } catch {
      put({ waves: before?.waves ?? [], loading: false, more: false, failed: true });
    }
  }

  // ---- folders ----

  private get planner(): PlannerStore {
    return this.options.planner;
  }

  private async edit(id: string, change: (doc: MutableDocument) => void): Promise<void> {
    const open = await this.planner.open(id);
    try {
      const text = open.text();
      if (text === null) throw new Error("the folder is being opened again");
      text.edit(change);
      open.typed();
      await open.wave()?.whenSaved();
    } finally {
      open.close();
    }
  }

  /** A new folder under `parent` (or at the top). Null if it could not be made; the user was told. */
  async createFolder(parent: string | undefined): Promise<Item | null> {
    const taken = foldersUnder(this.planner.folders.peek(), parent).map(folderName);
    try {
      return await this.planner.create({
        title: freeName(taken, "New folder"),
        folder: true,
        ...(parent !== undefined ? { parent } : {}),
      });
    } catch {
      this.options.report("The folder could not be made. Please try again.");
      return null;
    }
  }

  async renameFolder(id: string, name: string): Promise<void> {
    const title = clean(name);
    if (title === "" || this.planner.item(id)?.title === title) return;
    try {
      await this.edit(id, (doc) => itemDoc.setFirstLine(doc, title));
    } catch {
      this.options.report("The folder could not be renamed.");
    }
  }

  async moveFolder(id: string, parent: string | undefined): Promise<void> {
    try {
      await this.planner.moveTo(id, parent, 0);
    } catch {
      // the planner told the user
    }
  }

  /**
   * Deletes a folder with its files, for good. The folders in it move up
   * to where it was.
   */
  async deleteFolder(item: Item): Promise<void> {
    try {
      await this.planner.remove(item.id);
    } catch {
      return;
    }
    const waveId = item.waveId;
    if (waveId !== undefined) {
      // Nobody is left on the wave: this takes its files off the server.
      const gone = await this.cleanup(() => this.options.client.api.deleteWave(waveId));
      if (!gone) this.options.report("The folder is gone, but its files are still on the server.");
    }
  }

  /** Tries a cleanup on the server a few times; false when it never worked. */
  private async cleanup(work: () => Promise<void>): Promise<boolean> {
    const delays = this.options.retryDelaysMs ?? RETRY_DELAYS_MS;
    for (let attempt = 0; ; attempt++) {
      try {
        await work();
        return true;
      } catch {
        const delay = delays[attempt];
        if (delay === undefined || this.disposed) return false;
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
  }

  // ---- files ----

  private nextId(): string {
    if (this.ids === null) {
      const { client } = this.options;
      const session = client.session;
      const domain = session?.domain ?? client.address?.domain() ?? null;
      this.ids =
        session?.idSeed !== undefined && session.idSeed !== null && domain !== null
          ? new AttachmentIdGenerator(domain, session.idSeed, true)
          : new AttachmentIdGenerator("local", Math.random().toString(36).slice(2, 12));
    }
    return this.ids.next();
  }

  private namesIn(folder: string): string[] {
    const item = this.planner.item(folder);
    if (item === undefined) return [];
    const known = this.knownSignal.peek();
    return itemDoc
      .readDoc(itemDoc.loadDoc(item.doc))
      .pictures.map((picture) => picture.name.trim() || known.get(picture.att)?.name || "");
  }

  /** Puts blobs into a folder as files, one after the other. Returns how many went in. */
  private async put(folder: string, files: readonly { blob: Blob; name: string }[]): Promise<number> {
    const transfers = files.map(({ name }) => ({ key: ++this.count, name, folder }));
    this.transfersSignal.value = [...this.transfersSignal.peek(), ...transfers];
    const done = (key: number): void => {
      this.transfersSignal.value = this.transfersSignal.peek().filter((t) => t.key !== key);
    };
    let added = 0;
    let open;
    try {
      open = await this.planner.open(folder);
    } catch {
      transfers.forEach((t) => done(t.key));
      this.options.report("The folder could not be opened.");
      return 0;
    }
    try {
      const taken = this.namesIn(folder);
      for (const [i, file] of files.entries()) {
        const transfer = transfers[i]!;
        const shown = file.name || "The file";
        try {
          // The server says how large a file it takes.
          const over = overLimit(this.options.client.session, file.name, file.blob.size);
          if (over !== null) {
            this.options.report(over);
            continue;
          }
          const ref = open.attachmentRef();
          const text = open.text();
          if (ref === null || text === null) throw new Error("the folder is being opened again");
          const id = this.nextId();
          const name = freeFileName(taken, clean(baseFileName(file.name || "file")) || "file");
          await this.options.client.api.attachments.upload(id, ref, file.blob, name);
          text.edit((doc) => itemDoc.addFile(doc, { att: id, name }));
          open.typed();
          taken.push(name);
          added += 1;
        } catch (failure) {
          this.options.report(
            refusedAsTooLarge(failure)
              ? `${shown} is too large for this server, or your space for files is used up.`
              : `${shown} could not be uploaded.`,
          );
        } finally {
          done(transfer.key);
        }
      }
      await open.wave()?.whenSaved();
    } finally {
      open.close();
    }
    const item = this.planner.item(folder);
    if (item !== undefined && added > 0) this.loadFolder(item, true);
    return added;
  }

  /** Uploads files into a folder. */
  upload(folder: string, files: readonly File[]): Promise<number> {
    return this.put(
      folder,
      files.map((file) => ({ blob: file, name: file.name })),
    );
  }

  async renameFile(folder: string, id: string, name: string): Promise<void> {
    const wanted = clean(name);
    if (wanted === "") return;
    try {
      await this.edit(folder, (doc) => itemDoc.renameFile(doc, id, wanted));
    } catch {
      this.options.report("The file could not be renamed.");
    }
  }

  /** Deletes files of a folder for good. */
  async deleteFiles(folder: string, ids: readonly string[]): Promise<void> {
    try {
      await this.edit(folder, (doc) => {
        for (const id of ids) itemDoc.removeFile(doc, id);
      });
    } catch {
      this.options.report(ids.length === 1 ? "The file could not be deleted." : "The files could not be deleted.");
      return;
    }
    // The wave shows them no more: now the server lets them go.
    const gone = await Promise.all(ids.map((id) => this.cleanup(() => this.options.client.api.files.remove(id))));
    if (gone.includes(false)) {
      this.options.report(
        ids.length === 1 ? "The file is still on the server." : "Some of the files are still on the server.",
      );
    }
  }

  private async blobOf(file: FileView): Promise<Blob> {
    const url = this.options.client.api.attachments.attachmentUrl(file.id);
    if (this.options.fetchBlob !== undefined) return this.options.fetchBlob(url);
    const response = await fetch(url, { credentials: "include" });
    if (!response.ok) throw new Error(`status ${response.status}`);
    return response.blob();
  }

  /**
   * Copies files into a folder: each is read from the server and uploaded
   * again, as a file of the folder's wave. Returns the ids of those that
   * went in.
   */
  async copyFiles(files: readonly FileView[], to: string): Promise<string[]> {
    const copied: string[] = [];
    for (const file of files) {
      let blob: Blob;
      try {
        blob = await this.blobOf(file);
      } catch {
        this.options.report(`${file.name} could not be read.`);
        continue;
      }
      if ((await this.put(to, [{ blob, name: file.name }])) === 1) copied.push(file.id);
    }
    return copied;
  }

  /** Moves files of one folder into another: copies them, then deletes those that went in. */
  async moveFiles(from: string, files: readonly FileView[], to: string): Promise<void> {
    if (from === to) return;
    const copied = await this.copyFiles(files, to);
    if (copied.length > 0) await this.deleteFiles(from, copied);
  }
}

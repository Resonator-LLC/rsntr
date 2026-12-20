// The text of an item in the client's blip editor (`shared/editor`). Its
// first line is the title. The editor works on the item's wave itself, so
// others on the wave type along.
import { useEffect, useMemo, useRef, useState } from "preact/hooks";

import type { WaveClient } from "../../client";
import { type BlipView, EditToolbar, createBlipView } from "../../shared/editor";
import {
  AttachmentIdGenerator,
  WaveAttachments,
  Upload,
  baseFileName,
  overLimit,
  refusedAsTooLarge,
} from "../../shared/wave/attachments";
import { UploadStatus } from "../../shared/wave/UploadStatus";
import type { OpenItem } from "../sync/planner";

export interface ItemTextProps {
  readonly open: OpenItem;
  readonly client: WaveClient;
  /** Nothing is written yet: show the hint and put the caret into the text. */
  readonly blank: boolean;
  /** Something could not be done; the text is for the user. */
  readonly onProblem: (text: string) => void;
}

export function ItemText({ open, client, blank, onProblem }: ItemTextProps) {
  const host = useRef<HTMLDivElement>(null);
  const [uploads, setUploads] = useState<Upload[]>([]);
  const [view, setView] = useState<BlipView | null>(null);
  // counts the times the wave was opened again: the text is then a new one
  const [epoch, setEpoch] = useState(0);
  const wasBlank = useRef(blank);
  const attachmentsRef = useRef<WaveAttachments | null>(null);

  useEffect(
    () =>
      open.subscribe((event) => {
        if (event.reopened) {
          setEpoch((n) => n + 1);
        }
      }),
    [open],
  );

  const ids = useMemo(() => {
    const session = client.session;
    const domain = session?.domain ?? client.address?.domain() ?? null;
    return session?.idSeed !== undefined && session.idSeed !== null && domain !== null
      ? new AttachmentIdGenerator(domain, session.idSeed, true)
      : new AttachmentIdGenerator("local", Math.random().toString(36).slice(2, 12));
  }, [client]);

  useEffect(() => {
    const element = host.current;
    const text = open.text();
    const wave = open.wave();
    if (element === null || text === null || wave === null) {
      return;
    }
    const session = client.session;
    const domain = session?.domain ?? client.address?.domain() ?? null;
    const attachments = new WaveAttachments(
      client.api.attachments,
      wave.waveId,
      session?.federation === true && domain !== null ? { localDomain: domain } : null,
    );
    attachmentsRef.current = attachments;
    const made = createBlipView({
      host: element,
      doc: text,
      attachments,
      ariaLabel: "Text, the first line is the title",
    });
    made.setEditable(true);
    const off = made.onLocalEdit(() => open.typed());
    if (wasBlank.current) {
      try {
        made.focus("end");
      } catch {
        // Not shown yet: the caret goes where the user puts it.
      }
    }
    setView(made);
    return () => {
      off();
      made.destroy();
      attachmentsRef.current = null;
      setView(null);
    };
  }, [open, client, epoch]);

  const addFiles = async (files: readonly File[]): Promise<void> => {
    for (const [index, file] of files.entries()) {
      const attachments = attachmentsRef.current;
      if (attachments === null || view === null) {
        return;
      }
      // The server says how large a file it takes.
      const over = overLimit(client.session, file.name, file.size);
      if (over !== null) {
        onProblem(over);
        continue;
      }
      const attachmentId = ids.next();
      const upload = new Upload(file.name, index + 1, files.length);
      setUploads((active) => [...active, upload]);
      try {
        await attachments.upload(attachmentId, file, file.name || "file", upload.report);
        if (attachmentsRef.current !== attachments) return;
        view.exec({ type: "insertAttachment", attachmentId, caption: baseFileName(file.name || "file") });
        open.typed();
      } catch (failure) {
        const shown = file.name || "The file";
        onProblem(
          refusedAsTooLarge(failure)
            ? `${shown} is too large for this server, or your space for files is used up.`
            : `${shown} could not be uploaded.`,
        );
      } finally {
        setUploads((active) => active.filter((item) => item !== upload));
      }
    }
  };

  // Straight to the system's file chooser, as the wave panel does.
  const chooseFile = (): void => {
    const input = document.createElement("input");
    input.type = "file";
    input.multiple = true;
    input.hidden = true;
    input.setAttribute("aria-label", "File to upload");
    input.addEventListener("change", () => {
      const files = [...(input.files ?? [])];
      input.remove();
      void addFiles(files);
    });
    input.addEventListener("cancel", () => input.remove());
    document.body.append(input);
    input.click();
  };

  const takeFiles = (event: Event, files: readonly File[]): void => {
    if (files.length === 0) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    void addFiles(files);
  };

  return (
    <div class="pl-text">
      {view !== null ? <EditToolbar view={view} onInsertAttachment={chooseFile} /> : null}
      {uploads.map((upload) => <UploadStatus upload={upload} />)}
      <div
        class="pl-text-page"
        onPasteCapture={(event) => takeFiles(event, [...(event.clipboardData?.files ?? [])])}
        onDropCapture={(event) => {
          event.currentTarget.classList.remove("doc-drop-target");
          takeFiles(event, [...(event.dataTransfer?.files ?? [])]);
        }}
        onDragOver={(event) => {
          if (view && event.dataTransfer?.types.includes("Files")) {
            event.preventDefault();
            event.dataTransfer.dropEffect = "copy";
            event.currentTarget.classList.add("doc-drop-target");
          }
        }}
        onDragLeave={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
            event.currentTarget.classList.remove("doc-drop-target");
          }
        }}
        onClick={(event) => {
          // A click under the last line puts the caret at the end.
          if (event.target === event.currentTarget) {
            view?.focus("end");
          }
        }}
      >
        {blank && view !== null ? <span class="pl-text-hint">Write here. The first line is the title.</span> : null}
        <div class="pl-text-host" ref={host} />
      </div>
    </div>
  );
}

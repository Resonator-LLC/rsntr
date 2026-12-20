import { baseFileName, type Upload } from "./attachments";

export function UploadStatus({ upload }: { upload: Upload }) {
  const name = baseFileName(upload.name || "file");
  const percent = upload.percent.value;
  const finishing = percent === 100;
  return (
    <div class="wave-upload-status">
      <div class="wave-upload-label" role="status">
        {percent === null || finishing ? <span class="wave-spinner" aria-hidden="true" /> : null}
        <span>
          {finishing ? "Finishing" : "Uploading"}
          {upload.total > 1 ? ` ${upload.position} of ${upload.total}` : ""}
        </span>
        <span class="wave-upload-name" title={name}>{name}</span>
        {percent !== null && !finishing ? <span aria-hidden="true">{percent}%</span> : null}
      </div>
      {percent !== null ? <progress aria-label={name} value={percent} max={100} /> : null}
    </div>
  );
}

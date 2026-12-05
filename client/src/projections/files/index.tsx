// The Files projection: folders and files, as in a file manager. Shown
// only where the server has Files on.

import type { Projection } from "../../app/projection";
import { Files } from "./Files";

function FilesIcon() {
  return (
    <svg class="icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <path d="M3 7a2 2 0 0 1 2-2h4l2 2.5h8a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
    </svg>
  );
}

export const files: Projection = {
  id: "files",
  name: "Files",
  icon: FilesIcon,
  component: Files,
  available: (info) => info.files === true,
};

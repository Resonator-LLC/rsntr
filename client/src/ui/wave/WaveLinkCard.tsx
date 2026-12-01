// The preview of a wave a message links to: who is in it, its title, how
// it starts and when it last changed. A link: it opens the wave.

import { Avatar } from "../profiles/Avatar";
import type { ProfileStore } from "../profiles/profileStore";
import { formatFullDate, formatPastDate } from "./dates";
import type { WavePreviews } from "./wavePreviews";

/** As the search panel: the author and the first others. */
const MAX_AVATARS = 4;

export interface WaveLinkCardProps {
  readonly previews: WavePreviews;
  readonly profiles: ProfileStore;
  /** The serialised id of the linked wave. */
  readonly waveId: string;
  /** Where the link goes (in the application). */
  readonly href: string;
}

/** Nothing while the wave is asked for, or if the user cannot read it. */
export function WaveLinkCard({ previews, profiles, waveId, href }: WaveLinkCardProps) {
  const digest = previews.get(waveId).value;
  if (digest === null || digest === undefined) {
    return null;
  }
  const people = [digest.author, ...digest.participants].filter((a) => a !== "").slice(0, MAX_AVATARS);
  const time = Number(digest.lastModified);
  const title = digest.title.trim();
  return (
    <a class="wave-card" href={href} data-wave-card={waveId}>
      <span class="wave-card-avatars" aria-hidden="true">
        {people.map((address) => (
          <Avatar key={address} profiles={profiles} address={address} size="sm" decorative />
        ))}
      </span>
      <span class="wave-card-main">
        <span class="wave-card-title">{title === "" ? "(untitled)" : title}</span>
        {digest.snippet.trim() === "" ? null : <span class="wave-card-snippet">{digest.snippet}</span>}
      </span>
      {time > 0 ? (
        <time class="wave-card-time" dateTime={new Date(time).toISOString()} title={formatFullDate(time)}>
          {formatPastDate(time, Date.now())}
        </time>
      ) : null}
    </a>
  );
}

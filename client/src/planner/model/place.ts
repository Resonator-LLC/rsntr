// Finding a place on the map by its name, with OpenStreetMap's search
// (Nominatim). Only on the user's word, for the one place they asked about:
// the name typed goes to that service, nothing else does. The server names
// the service (`place_search_hosts` of `/session`).
export interface Found {
  lat: number;
  lon: number;
  // the place as the map knows it
  name: string;
}

/** The search service when the server names none: OpenStreetMap's. */
export const DEFAULT_PLACE_SEARCH = "https://nominatim.openstreetmap.org";

export async function findPlace(
  text: string,
  get: typeof fetch = fetch,
  host: string = DEFAULT_PLACE_SEARCH,
): Promise<Found | null> {
  const q = text.trim();
  if (!q) return null;
  const res = await get(`${host}/search?format=jsonv2&limit=1&q=${encodeURIComponent(q)}`, {
    headers: { accept: "application/json" },
  });
  if (!res.ok) throw new Error(`the map search answered ${res.status}`);
  const list = (await res.json()) as { lat?: string; lon?: string; display_name?: string }[];
  const hit = Array.isArray(list) ? list[0] : undefined;
  const lat = Number(hit?.lat);
  const lon = Number(hit?.lon);
  if (!hit || !Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  return { lat: Number(lat.toFixed(5)), lon: Number(lon.toFixed(5)), name: hit.display_name ?? q };
}

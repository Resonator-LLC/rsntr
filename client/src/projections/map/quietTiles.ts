// Leaflet's tile layer, without data: URLs. To stop a tile that is no longer
// wanted, Leaflet points it at a data: image, which the server's content
// security policy refuses (img-src names no data:). This layer takes the
// address away instead, which stops the request the same way.
import * as L from "leaflet";

interface Tile {
  el: HTMLImageElement;
  coords: L.Coords;
}

interface Inside {
  _tiles: Record<string, Tile>;
  _tileZoom: number;
  _map: L.Map | null;
  fire(type: string, data: object): void;
}

interface GridInside {
  _removeTile(this: unknown, key: string): void;
  _tileReady(this: unknown, coords: L.Coords, err: Error | null, tile: HTMLElement): void;
}

const grid = L.GridLayer.prototype as unknown as GridInside;
const nothing = (): void => undefined;

const QuietTileLayer = L.TileLayer.extend({
  _abortLoading(this: Inside): void {
    for (const key of Object.keys(this._tiles)) {
      const tile = this._tiles[key]!;
      if (tile.coords.z === this._tileZoom) continue;
      const el = tile.el;
      el.onload = nothing;
      el.onerror = nothing;
      if (!el.complete) {
        el.removeAttribute("src");
        el.remove();
        delete this._tiles[key];
        this.fire("tileabort", { tile: el, coords: tile.coords });
      }
    }
  },

  _removeTile(this: Inside, key: string): void {
    const tile = this._tiles[key];
    if (tile === undefined) return;
    tile.el.removeAttribute("src");
    grid._removeTile.call(this, key);
  },

  _tileReady(this: Inside, coords: L.Coords, err: Error | null, tile: HTMLElement | undefined): void {
    if (this._map === null || this._map === undefined || (tile !== undefined && !tile.hasAttribute("src"))) return;
    grid._tileReady.call(this, coords, err, tile as HTMLElement);
  },
}) as unknown as new (url: string, options?: L.TileLayerOptions) => L.TileLayer;

export function quietTileLayer(url: string, options: L.TileLayerOptions): L.TileLayer {
  return new QuietTileLayer(url, options);
}

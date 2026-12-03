import type * as Leaflet from "leaflet";

/**
 * Attach OpenStreetMap street tiles (zoom 1-19 coverage across Pakistan, avoiding
 * ArcGIS "Map data not yet available" placeholder tiles at z17+) with an ArcGIS
 * fallback capped at maxNativeZoom 16 so zooming beyond z16 stretches cleanly.
 */
export function attachMapTiles(
  L: typeof Leaflet,
  map: Leaflet.Map,
  isCancelled: () => boolean,
  onLoaded: () => void,
): () => void {
  let anyTileLoaded = false;
  let fallbackAdded = false;

  const addFallback = () => {
    if (fallbackAdded || isCancelled()) return;
    fallbackAdded = true;
    const fb = L.tileLayer(
      "https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}",
      { maxZoom: 19, maxNativeZoom: 16 },
    );
    fb.on("tileload", () => {
      if (!isCancelled()) onLoaded();
    });
    fb.addTo(map);
  };

  const primary = L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
    maxZoom: 19,
    maxNativeZoom: 19,
  });
  primary.on("tileload", () => {
    anyTileLoaded = true;
    if (!isCancelled()) onLoaded();
  });
  primary.on("tileerror", addFallback);
  primary.addTo(map);

  const timer = window.setTimeout(() => {
    if (!anyTileLoaded) addFallback();
  }, 4000);

  return () => window.clearTimeout(timer);
}

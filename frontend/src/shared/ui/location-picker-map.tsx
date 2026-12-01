"use client";

import { Crosshair, Loader2, MapPin, Search, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type * as Leaflet from "leaflet";
import "leaflet/dist/leaflet.css";

interface SearchResult {
  name: string;
  lat: number;
  lng: number;
}

interface LocationPickerMapProps {
  lat: number;
  lng: number;
  city?: string | null;
  pinLabel?: string;
  onChange: (pos: { lat: string; lng: string; placeName?: string }) => void;
  className?: string;
}

function makePickerPinIcon(L: typeof Leaflet, label: string) {
  const safe = label.replace(/[<>&"']/g, "");
  return L.divIcon({
    className: "caresaath-route-pin",
    html: `<div style="display:flex;flex-direction:column;align-items:center;transform:translate(-50%,-100%);pointer-events:auto;cursor:grab;">
      <div style="background:#0f766e;color:#fff;font-size:11px;font-weight:700;padding:2px 8px;border-radius:9999px;white-space:nowrap;box-shadow:0 2px 8px rgba(0,0,0,0.22);margin-bottom:4px;border:1.5px solid #fff;">${safe}</div>
      <div style="width:16px;height:16px;border-radius:9999px;background:#0f766e;border:3px solid #fff;box-shadow:0 2px 8px rgba(0,0,0,0.3);"></div>
    </div>`,
    iconSize: [0, 0],
    iconAnchor: [0, 0],
  });
}

/**
 * Interactive map picker matching LiveRouteMap's fast tiles, ResizeObserver,
 * labeled pin, and fallback loading, plus Lahore place search & drag-to-pin.
 */
export function LocationPickerMap({
  lat,
  lng,
  city,
  pinLabel = "Selected",
  onChange,
  className,
}: LocationPickerMapProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<Leaflet.Map | null>(null);
  const markerRef = useRef<Leaflet.Marker | null>(null);
  const onChangeRef = useRef(onChange);
  useEffect(() => {
    onChangeRef.current = onChange;
  }, [onChange]);

  const [query, setQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const [results, setResults] = useState<SearchResult[]>([]);
  const [showResults, setShowResults] = useState(false);
  const [tilesLoaded, setTilesLoaded] = useState(false);

  // Initialize Leaflet map once inside the modal/container.
  useEffect(() => {
    let cancelled = false;
    let observer: ResizeObserver | null = null;
    let fallbackTimer: number | null = null;

    async function init() {
      if (!containerRef.current || mapRef.current) return;
      const L = await import("leaflet");
      if (cancelled || !containerRef.current) return;

      const map = L.map(containerRef.current, {
        center: [lat, lng],
        zoom: 15,
        zoomControl: true,
        attributionControl: false,
      });

      let anyTileLoaded = false;
      let fallbackAdded = false;
      const addFallback = () => {
        if (fallbackAdded || cancelled || !mapRef.current) return;
        fallbackAdded = true;
        const fb = L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", { maxZoom: 19 });
        fb.on("tileload", () => {
          if (!cancelled) setTilesLoaded(true);
        });
        fb.addTo(map);
      };

      const primaryTiles = L.tileLayer(
        "https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}",
        { maxZoom: 19 },
      );
      primaryTiles.on("tileload", () => {
        anyTileLoaded = true;
        if (!cancelled) setTilesLoaded(true);
      });
      primaryTiles.on("tileerror", addFallback);
      primaryTiles.addTo(map);

      fallbackTimer = window.setTimeout(() => {
        if (!anyTileLoaded) addFallback();
      }, 4000);

      const marker = L.marker([lat, lng], {
        draggable: true,
        icon: makePickerPinIcon(L, pinLabel),
      }).addTo(map);

      marker.on("dragend", () => {
        const p = marker.getLatLng();
        onChangeRef.current({
          lat: p.lat.toFixed(6),
          lng: p.lng.toFixed(6),
        });
      });

      map.on("click", (e: Leaflet.LeafletMouseEvent) => {
        const { lat: nextLat, lng: nextLng } = e.latlng;
        marker.setLatLng([nextLat, nextLng]);
        onChangeRef.current({
          lat: nextLat.toFixed(6),
          lng: nextLng.toFixed(6),
        });
      });

      mapRef.current = map;
      markerRef.current = marker;

      // ResizeObserver keeps tiles properly sized inside animated modals/portals.
      if (typeof ResizeObserver !== "undefined" && containerRef.current) {
        observer = new ResizeObserver(() => {
          if (!cancelled && mapRef.current) mapRef.current.invalidateSize();
        });
        observer.observe(containerRef.current);
      }

      setTimeout(() => {
        if (!cancelled && mapRef.current) mapRef.current.invalidateSize();
      }, 120);
      setTimeout(() => {
        if (!cancelled && mapRef.current) mapRef.current.invalidateSize();
      }, 360);
    }

    init().catch(() => undefined);

    return () => {
      cancelled = true;
      if (fallbackTimer !== null) window.clearTimeout(fallbackTimer);
      if (observer) {
        observer.disconnect();
        observer = null;
      }
      if (mapRef.current) {
        mapRef.current.remove();
        mapRef.current = null;
        markerRef.current = null;
      }
    };
    // Mount once; coordinate & pinLabel syncs run below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Sync external lat/lng or label changes (e.g. "Use my current location", search pick, or label typing).
  useEffect(() => {
    let cancelled = false;
    async function syncPin() {
      const map = mapRef.current;
      const marker = markerRef.current;
      if (!map || !marker) return;
      const L = await import("leaflet");
      if (cancelled || !mapRef.current || !markerRef.current) return;
      marker.setIcon(makePickerPinIcon(L, pinLabel));
      const current = marker.getLatLng();
      if (Math.abs(current.lat - lat) > 0.00001 || Math.abs(current.lng - lng) > 0.00001) {
        marker.setLatLng([lat, lng]);
        map.invalidateSize();
        map.setView([lat, lng], Math.max(map.getZoom(), 15), { animate: true });
      }
    }
    syncPin().catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [lat, lng, pinLabel]);

  // Debounced OpenStreetMap Nominatim search scoped to city (Lahore).
  useEffect(() => {
    const trimmed = query.trim();
    if (trimmed.length < 2) return;

    const controller = new AbortController();
    const timer = setTimeout(async () => {
      setSearching(true);
      try {
        const searchCity = city || "Lahore";
        const url = `https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(
          `${trimmed}, ${searchCity}, Pakistan`,
        )}&format=json&limit=5&addressdetails=0`;
        const res = await fetch(url, {
          signal: controller.signal,
          headers: { Accept: "application/json" },
        });
        if (!res.ok) throw new Error("Search failed");
        const data = (await res.json()) as Array<{
          lat?: string;
          lon?: string;
          display_name?: string;
        }>;
        const parsed: SearchResult[] = [];
        for (const item of data) {
          const itemLat = Number(item.lat);
          const itemLng = Number(item.lon);
          const name = (item.display_name ?? "").trim();
          if (Number.isFinite(itemLat) && Number.isFinite(itemLng) && name) {
            parsed.push({ name, lat: itemLat, lng: itemLng });
          }
        }
        setResults(parsed);
        setShowResults(true);
      } catch (err) {
        if ((err as Error).name !== "AbortError") {
          setResults([]);
        }
      } finally {
        setSearching(false);
      }
    }, 400);

    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [query, city]);

  function selectResult(r: SearchResult) {
    const shortName = r.name.split(",").slice(0, 2).join(", ").trim();
    setQuery(shortName);
    setShowResults(false);
    setResults([]);
    onChange({
      lat: r.lat.toFixed(6),
      lng: r.lng.toFixed(6),
      placeName: shortName,
    });
    if (mapRef.current && markerRef.current) {
      markerRef.current.setLatLng([r.lat, r.lng]);
      mapRef.current.setView([r.lat, r.lng], 16, { animate: true });
    }
  }

  function recenter() {
    if (!mapRef.current) return;
    mapRef.current.invalidateSize();
    mapRef.current.setView([lat, lng], Math.max(mapRef.current.getZoom(), 15), { animate: true });
  }

  return (
    <div className={`space-y-2 ${className ?? ""}`}>
      <div className="relative">
        <Search className="pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2 text-ink-400" />
        <input
          type="text"
          value={query}
          onChange={(e) => {
            const val = e.target.value;
            setQuery(val);
            if (val.trim().length < 2) {
              setResults([]);
              setSearching(false);
              setShowResults(false);
            } else {
              setShowResults(true);
            }
          }}
          onFocus={() => {
            if (results.length > 0) setShowResults(true);
          }}
          placeholder="Search DHA, Johar Town, Model Town, Gulberg…"
          className="h-10 w-full rounded-xl border border-ink-200 bg-white pe-9 ps-9 text-sm text-ink-900 placeholder:text-ink-400 focus:border-brand-600 focus:outline-none focus:ring-2 focus:ring-brand-600/20"
        />
        {searching ? (
          <Loader2 className="absolute end-3 top-1/2 size-4 -translate-y-1/2 animate-spin text-brand-600" />
        ) : query ? (
          <button
            type="button"
            onClick={() => {
              setQuery("");
              setResults([]);
              setSearching(false);
              setShowResults(false);
            }}
            aria-label="Clear search"
            className="absolute end-2.5 top-1/2 -translate-y-1/2 rounded-full p-1 text-ink-400 hover:bg-ink-100 hover:text-ink-700"
          >
            <X className="size-3.5" />
          </button>
        ) : null}

        {showResults && results.length > 0 && (
          <ul className="absolute z-[1000] mt-1 max-h-52 w-full overflow-y-auto rounded-xl border border-ink-200 bg-white py-1 shadow-lg">
            {results.map((r, idx) => (
              <li key={`${r.lat}-${r.lng}-${idx}`}>
                <button
                  type="button"
                  onClick={() => selectResult(r)}
                  className="flex w-full items-start gap-2.5 px-3 py-2 text-start text-sm text-ink-800 hover:bg-brand-50"
                >
                  <MapPin className="mt-0.5 size-4 shrink-0 text-brand-600" />
                  <span className="line-clamp-2">{r.name}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="relative z-0 overflow-hidden rounded-xl border border-ink-200 bg-ink-50">
        <div ref={containerRef} className="h-60 w-full" />
        {!tilesLoaded && (
          <div className="pointer-events-none absolute inset-0 z-[350] flex items-end justify-start bg-ink-50/40 p-2.5">
            <span className="rounded-full bg-white/90 px-2.5 py-1 text-[11px] font-semibold text-ink-600 shadow-xs ring-1 ring-ink-200">
              Loading map…
            </span>
          </div>
        )}
        <button
          type="button"
          onClick={recenter}
          aria-label="Recenter map"
          className="absolute bottom-2.5 end-2.5 z-[400] inline-flex items-center gap-1 rounded-lg bg-white/95 px-2.5 py-1.5 text-xs font-bold text-ink-800 shadow-sm ring-1 ring-ink-200 hover:bg-brand-50 hover:text-brand-800"
        >
          <Crosshair className="size-3.5 text-brand-700" />
          <span>Recenter</span>
        </button>
      </div>

      <p className="text-xs text-ink-500">
        Search an area above, click anywhere on the map, or drag the pin to set the exact location.
      </p>
    </div>
  );
}

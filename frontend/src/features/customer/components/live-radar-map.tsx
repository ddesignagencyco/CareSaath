"use client";

import { Crosshair, Radio } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type * as Leaflet from "leaflet";
import "leaflet/dist/leaflet.css";
import type { NearbyCaregiver } from "@shared/customer-types";
import { formatCompactMoney } from "@shared/lib/format";

interface LiveRadarMapProps {
  lat: number;
  lng: number;
  customerLabel?: string;
  radiusMeters: number;
  broadcastActive?: boolean;
  caregivers: NearbyCaregiver[];
  onlineLabel: string;
  radiusLabel: string;
  recenterLabel?: string;
  className?: string;
}

function makeCustomerIcon(L: typeof Leaflet, label: string) {
  const safe = label.replace(/[<>&"']/g, "");
  return L.divIcon({
    className: "caresaath-radar-pin",
    html: `<div style="display:flex;flex-direction:column;align-items:center;transform:translate(-50%,-100%);pointer-events:none;">
      <div style="background:#0f172a;color:#fff;font-size:11px;font-weight:700;padding:2px 8px;border-radius:9999px;white-space:nowrap;box-shadow:0 2px 8px rgba(0,0,0,0.28);margin-bottom:4px;border:1.5px solid #fff;">${safe}</div>
      <div style="width:16px;height:16px;border-radius:9999px;background:#0f172a;border:3px solid #fff;box-shadow:0 2px 8px rgba(0,0,0,0.35);"></div>
    </div>`,
    iconSize: [0, 0],
    iconAnchor: [0, 0],
  });
}

function makeCaregiverIcon(L: typeof Leaflet, c: NearbyCaregiver) {
  const first = (c.user.fullName || "Caregiver").split(" ")[0]!.replace(/[<>&"']/g, "");
  const price = formatCompactMoney(c.ratePerVisit);
  return L.divIcon({
    className: "caresaath-radar-cg",
    html: `<div style="display:flex;flex-direction:column;align-items:center;transform:translate(-50%,-100%);">
      <div style="background:#0f766e;color:#fff;font-size:11px;font-weight:700;padding:3px 9px;border-radius:9999px;white-space:nowrap;box-shadow:0 3px 10px rgba(15,118,110,0.35);margin-bottom:4px;border:1.5px solid #fff;">${first} · ${price}</div>
      <div style="width:14px;height:14px;border-radius:9999px;background:#10b981;border:2.5px solid #fff;box-shadow:0 2px 6px rgba(0,0,0,0.3);"></div>
    </div>`,
    iconSize: [0, 0],
    iconAnchor: [0, 0],
  });
}

/**
 * Interactive Leaflet radar showing the customer pin, expanding search ring,
 * and every currently online caregiver pin in real time.
 */
export function LiveRadarMap({
  lat,
  lng,
  customerLabel = "You",
  radiusMeters,
  broadcastActive = false,
  caregivers,
  onlineLabel,
  radiusLabel,
  recenterLabel = "Recenter",
  className,
}: LiveRadarMapProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<Leaflet.Map | null>(null);
  const leafletRef = useRef<typeof Leaflet | null>(null);
  const customerMarkerRef = useRef<Leaflet.Marker | null>(null);
  const circleRef = useRef<Leaflet.Circle | null>(null);
  const caregiverLayerRef = useRef<Leaflet.LayerGroup | null>(null);
  const [tilesLoaded, setTilesLoaded] = useState(false);

  useEffect(() => {
    let cancelled = false;
    let observer: ResizeObserver | null = null;
    let fallbackTimer: number | null = null;

    async function init() {
      if (!containerRef.current || mapRef.current) return;
      const L = await import("leaflet");
      if (cancelled || !containerRef.current) return;
      leafletRef.current = L;

      const map = L.map(containerRef.current, {
        center: [lat, lng],
        zoom: 12,
        zoomControl: false,
        attributionControl: false,
      });
      L.control.zoom({ position: "bottomleft" }).addTo(map);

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

      const primary = L.tileLayer(
        "https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}",
        { maxZoom: 19 },
      );
      primary.on("tileload", () => {
        anyTileLoaded = true;
        if (!cancelled) setTilesLoaded(true);
      });
      primary.on("tileerror", addFallback);
      primary.addTo(map);
      fallbackTimer = window.setTimeout(() => {
        if (!anyTileLoaded) addFallback();
      }, 4000);

      customerMarkerRef.current = L.marker([lat, lng], {
        icon: makeCustomerIcon(L, customerLabel),
        zIndexOffset: 500,
      }).addTo(map);

      circleRef.current = L.circle([lat, lng], {
        radius: radiusMeters,
        color: "#0f766e",
        weight: 2,
        dashArray: broadcastActive ? undefined : "6 6",
        fillColor: "#14b8a6",
        fillOpacity: broadcastActive ? 0.14 : 0.08,
      }).addTo(map);

      caregiverLayerRef.current = L.layerGroup().addTo(map);
      mapRef.current = map;

      observer = new ResizeObserver(() => map.invalidateSize());
      observer.observe(containerRef.current);
      requestAnimationFrame(() => map.invalidateSize());
    }

    void init();
    return () => {
      cancelled = true;
      if (fallbackTimer) window.clearTimeout(fallbackTimer);
      observer?.disconnect();
      mapRef.current?.remove();
      mapRef.current = null;
      customerMarkerRef.current = null;
      circleRef.current = null;
      caregiverLayerRef.current = null;
    };
    // Initialize map once; subsequent prop updates sync via the second effect below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const map = mapRef.current;
    const L = leafletRef.current;
    if (!map || !L) return;

    customerMarkerRef.current?.setLatLng([lat, lng]).setIcon(makeCustomerIcon(L, customerLabel));
    circleRef.current
      ?.setLatLng([lat, lng])
      .setRadius(radiusMeters)
      .setStyle({
        dashArray: broadcastActive ? undefined : "6 6",
        fillOpacity: broadcastActive ? 0.15 : 0.08,
      });

    const layer = caregiverLayerRef.current;
    if (layer) {
      layer.clearLayers();
      for (const c of caregivers) {
        if (typeof c.lat !== "number" || typeof c.lng !== "number") continue;
        if (!Number.isFinite(c.lat) || !Number.isFinite(c.lng)) continue;
        L.marker([c.lat, c.lng], { icon: makeCaregiverIcon(L, c) })
          .bindTooltip(`${c.user.fullName} · ${(c.distanceMeters / 1000).toFixed(1)} km (~${c.etaMinutes} min)`, {
            direction: "top",
          })
          .addTo(layer);
      }
    }

    const zoom = radiusMeters <= 5_000 ? 13 : radiusMeters <= 10_000 ? 12 : radiusMeters <= 15_000 ? 11 : 10;
    map.setView([lat, lng], zoom, { animate: true });
  }, [lat, lng, customerLabel, radiusMeters, broadcastActive, caregivers]);

  return (
    <div className={`relative overflow-hidden rounded-2xl border border-ink-100 bg-ink-50 ${className ?? "h-80 sm:h-96"}`}>
      <div ref={containerRef} className="h-full w-full" />
      {!tilesLoaded && (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-ink-50/75 text-xs font-medium text-ink-500">
          Loading map…
        </div>
      )}
      <div className="pointer-events-none absolute start-3 top-3 z-[400] flex flex-wrap items-center gap-2">
        <span className="inline-flex items-center gap-1.5 rounded-full bg-white/95 px-3 py-1.5 text-xs font-extrabold text-ink-900 shadow-card ring-1 ring-ink-100 backdrop-blur">
          <span className="relative flex size-2">
            <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-success-500 opacity-75" />
            <span className="relative inline-flex size-2 rounded-full bg-success-500" />
          </span>
          {onlineLabel}
        </span>
        <span className="inline-flex items-center gap-1 rounded-full bg-brand-700/95 px-3 py-1.5 text-xs font-bold text-white shadow-card backdrop-blur">
          <Radio className="size-3" /> {radiusLabel}
        </span>
      </div>
      <button
        type="button"
        aria-label={recenterLabel}
        onClick={() => mapRef.current?.setView([lat, lng], radiusMeters <= 5_000 ? 13 : 12, { animate: true })}
        className="absolute end-3 bottom-3 z-[400] inline-flex size-9 items-center justify-center rounded-full bg-white/95 text-ink-700 shadow-card ring-1 ring-ink-200 hover:bg-white hover:text-brand-700"
      >
        <Crosshair className="size-4" />
      </button>
    </div>
  );
}

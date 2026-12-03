"use client";

import { Crosshair, Radio } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type * as Leaflet from "leaflet";
import "leaflet/dist/leaflet.css";
import { formatCompactMoney } from "@shared/lib/format";

export interface CaregiverMapPin {
  id: string;
  lat: number;
  lng: number;
  title: string;
  offeredRate: number;
  kind: "urgent" | "scheduled" | "regular" | "direct";
}

interface CaregiverRadarMapProps {
  caregiverLat: number;
  caregiverLng: number;
  youLabel: string;
  pins: CaregiverMapPin[];
  selectedId?: string | null;
  onSelectPin?: (id: string) => void;
  summaryLabel: string;
  emptyHint?: string;
  recenterLabel?: string;
  className?: string;
}

const PIN_COLOR: Record<CaregiverMapPin["kind"], { bg: string; dot: string }> = {
  urgent: { bg: "#b45309", dot: "#f59e0b" },
  scheduled: { bg: "#0f766e", dot: "#10b981" },
  regular: { bg: "#1d4ed8", dot: "#3b82f6" },
  direct: { bg: "#334155", dot: "#64748b" },
};

function makeSelfIcon(L: typeof Leaflet, label: string) {
  const safe = label.replace(/[<>&"']/g, "");
  return L.divIcon({
    className: "caresaath-cg-self-pin",
    html: `<div style="display:flex;flex-direction:column;align-items:center;transform:translate(-50%,-100%);pointer-events:none;">
      <div style="background:#0f172a;color:#fff;font-size:11px;font-weight:700;padding:2px 8px;border-radius:9999px;white-space:nowrap;box-shadow:0 2px 8px rgba(0,0,0,0.28);margin-bottom:4px;border:1.5px solid #fff;">${safe}</div>
      <div style="width:16px;height:16px;border-radius:9999px;background:#0f172a;border:3px solid #fff;box-shadow:0 2px 8px rgba(0,0,0,0.35);"></div>
    </div>`,
    iconSize: [0, 0],
    iconAnchor: [0, 0],
  });
}

function makeRequestIcon(L: typeof Leaflet, pin: CaregiverMapPin, selected: boolean) {
  const safeName = (pin.title || "Patient").split(" ")[0]!.replace(/[<>&"']/g, "");
  const price = formatCompactMoney(pin.offeredRate);
  const colors = PIN_COLOR[pin.kind];
  const prefix = pin.kind === "urgent" ? "Urgent · " : pin.kind === "regular" ? "Regular · " : "";
  const ring = selected ? "box-shadow:0 0 0 3px #14b8a6,0 4px 12px rgba(0,0,0,0.35);" : "box-shadow:0 3px 10px rgba(0,0,0,0.28);";
  return L.divIcon({
    className: "caresaath-cg-req-pin",
    html: `<div style="display:flex;flex-direction:column;align-items:center;transform:translate(-50%,-100%);cursor:pointer;">
      <div style="background:${colors.bg};color:#fff;font-size:11px;font-weight:700;padding:3px 9px;border-radius:9999px;white-space:nowrap;margin-bottom:4px;border:1.5px solid #fff;${ring}">${prefix}${safeName} · ${price}</div>
      <div style="width:14px;height:14px;border-radius:9999px;background:${colors.dot};border:2.5px solid #fff;box-shadow:0 2px 6px rgba(0,0,0,0.3);"></div>
    </div>`,
    iconSize: [0, 0],
    iconAnchor: [0, 0],
  });
}

/**
 * Interactive Leaflet map for online caregivers showing their live pin alongside
 * incoming broadcast requests (urgent, scheduled, regular) and direct bookings.
 */
export function CaregiverRadarMap({
  caregiverLat,
  caregiverLng,
  youLabel,
  pins,
  selectedId,
  onSelectPin,
  summaryLabel,
  emptyHint,
  recenterLabel = "Recenter",
  className,
}: CaregiverRadarMapProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<Leaflet.Map | null>(null);
  const leafletRef = useRef<typeof Leaflet | null>(null);
  const selfMarkerRef = useRef<Leaflet.Marker | null>(null);
  const circleRef = useRef<Leaflet.Circle | null>(null);
  const pinsLayerRef = useRef<Leaflet.LayerGroup | null>(null);
  const onSelectRef = useRef(onSelectPin);
  const initViewRef = useRef({ caregiverLat, caregiverLng, youLabel });
  const [tilesLoaded, setTilesLoaded] = useState(false);

  useEffect(() => {
    onSelectRef.current = onSelectPin;
  }, [onSelectPin]);

  useEffect(() => {
    let cancelled = false;
    let observer: ResizeObserver | null = null;
    let fallbackTimer: number | null = null;

    async function init() {
      if (!containerRef.current || mapRef.current) return;
      const L = await import("leaflet");
      if (cancelled || !containerRef.current) return;
      leafletRef.current = L;

      const initial = initViewRef.current;
      const map = L.map(containerRef.current, {
        center: [initial.caregiverLat, initial.caregiverLng],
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

      selfMarkerRef.current = L.marker([initial.caregiverLat, initial.caregiverLng], {
        icon: makeSelfIcon(L, initial.youLabel),
        zIndexOffset: 500,
      }).addTo(map);

      circleRef.current = L.circle([initial.caregiverLat, initial.caregiverLng], {
        radius: 10_000,
        color: "#0f766e",
        weight: 2,
        dashArray: "6 6",
        fillColor: "#14b8a6",
        fillOpacity: 0.08,
      }).addTo(map);

      pinsLayerRef.current = L.layerGroup().addTo(map);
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
      selfMarkerRef.current = null;
      circleRef.current = null;
      pinsLayerRef.current = null;
    };
  }, []);

  useEffect(() => {
    const map = mapRef.current;
    const L = leafletRef.current;
    if (!map || !L) return;

    selfMarkerRef.current?.setLatLng([caregiverLat, caregiverLng]).setIcon(makeSelfIcon(L, youLabel));
    circleRef.current?.setLatLng([caregiverLat, caregiverLng]);

    const group = pinsLayerRef.current;
    if (group) {
      group.clearLayers();
      for (const pin of pins) {
        if (!Number.isFinite(pin.lat) || !Number.isFinite(pin.lng)) continue;
        const marker = L.marker([pin.lat, pin.lng], {
          icon: makeRequestIcon(L, pin, pin.id === selectedId),
        });
        marker.on("click", () => onSelectRef.current?.(pin.id));
        marker.addTo(group);
      }
    }

    if (pins.length > 0) {
      const bounds = L.latLngBounds([[caregiverLat, caregiverLng]]);
      for (const pin of pins) {
        if (Number.isFinite(pin.lat) && Number.isFinite(pin.lng)) {
          bounds.extend([pin.lat, pin.lng]);
        }
      }
      map.fitBounds(bounds, { padding: [36, 36], maxZoom: 13 });
    } else {
      map.setView([caregiverLat, caregiverLng], 12);
    }
  }, [caregiverLat, caregiverLng, youLabel, pins, selectedId]);

  const handleRecenter = () => {
    const map = mapRef.current;
    if (!map) return;
    map.setView([caregiverLat, caregiverLng], 12);
  };

  return (
    <div className={`relative overflow-hidden rounded-2xl border border-ink-100 bg-ink-50 ${className ?? "h-64 sm:h-72"}`}>
      <div ref={containerRef} className="h-full w-full" />

      <div className="pointer-events-none absolute top-3 right-3 left-3 z-[400] flex flex-wrap items-center justify-between gap-2">
        <span className="pointer-events-auto inline-flex items-center gap-1.5 rounded-full bg-white/95 px-3 py-1 text-xs font-bold text-ink-900 shadow-card backdrop-blur-sm">
          <Radio className="size-3.5 text-brand-600" />
          {summaryLabel}
        </span>
        <button
          type="button"
          onClick={handleRecenter}
          aria-label={recenterLabel}
          className="pointer-events-auto inline-flex items-center gap-1 rounded-full bg-white/95 px-2.5 py-1 text-xs font-semibold text-ink-700 shadow-card backdrop-blur-sm hover:text-brand-700"
        >
          <Crosshair className="size-3.5" />
          {recenterLabel}
        </button>
      </div>

      {pins.length === 0 && emptyHint && (
        <div className="pointer-events-none absolute bottom-3 left-1/2 z-[400] -translate-x-1/2 rounded-full bg-white/95 px-3 py-1 text-[11px] font-semibold text-ink-600 shadow-card backdrop-blur-sm">
          {emptyHint}
        </div>
      )}

      {!tilesLoaded && (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-ink-50/50 text-xs font-semibold text-ink-500">
          Loading radar map…
        </div>
      )}
    </div>
  );
}

"use client";

import { Crosshair } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type * as Leaflet from "leaflet";
import "leaflet/dist/leaflet.css";
import { attachMapTiles } from "@shared/ui/map-tiles";

function formatPinPkr(paisa: number): string {
  return `PKR ${Math.round(paisa / 100).toLocaleString("en-PK")}`;
}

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

const PIN_COLOR: Record<CaregiverMapPin["kind"], { dot: string; ring: string }> = {
  urgent: { dot: "#f59e0b", ring: "#fef3c7" },
  scheduled: { dot: "#10b981", ring: "#d1fae5" },
  regular: { dot: "#3b82f6", ring: "#dbeafe" },
  direct: { dot: "#64748b", ring: "#e2e8f0" },
};

function makeSelfIcon(L: typeof Leaflet, label: string) {
  const safe = label.replace(/[<>&"']/g, "");
  return L.divIcon({
    className: "caresaath-cg-self-pin",
    html: `<div style="display:flex;flex-direction:column;align-items:center;transform:translate(-50%,-50%);pointer-events:none;" title="${safe}">
      <div style="width:26px;height:26px;border-radius:9999px;background:rgba(16,185,129,0.22);display:flex;align-items:center;justify-content:center;">
        <div style="width:14px;height:14px;border-radius:9999px;background:#0b5d4b;border:2.5px solid #ffffff;box-shadow:0 2px 8px rgba(0,0,0,0.3);"></div>
      </div>
    </div>`,
    iconSize: [0, 0],
    iconAnchor: [0, 0],
  });
}

function makeRequestIcon(L: typeof Leaflet, pin: CaregiverMapPin, selected: boolean) {
  const price = formatPinPkr(pin.offeredRate);
  const colors = PIN_COLOR[pin.kind];
  const pillStyle = selected
    ? "border:2px solid #0b5d4b;box-shadow:0 4px 14px rgba(11,93,75,0.28);"
    : "border:1px solid rgba(15,23,42,0.08);box-shadow:0 2px 10px rgba(0,0,0,0.18);";
  return L.divIcon({
    className: "caresaath-cg-req-pin",
    html: `<div style="display:flex;flex-direction:column;align-items:center;transform:translate(-50%,-100%);cursor:pointer;">
      <div style="background:#ffffff;color:#0f172a;font-size:11px;font-weight:700;padding:3px 9px;border-radius:9999px;white-space:nowrap;margin-bottom:5px;${pillStyle}">${price}</div>
      <div style="width:12px;height:12px;border-radius:9999px;background:${colors.dot};border:2px solid #ffffff;box-shadow:0 2px 6px rgba(0,0,0,0.25);"></div>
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
    let cleanupTiles: (() => void) | null = null;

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

      cleanupTiles = attachMapTiles(L, map, () => cancelled, () => setTilesLoaded(true));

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
      cleanupTiles?.();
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
    <div className={`relative z-0 isolate overflow-hidden rounded-2xl border border-ink-200/80 bg-ink-50 shadow-xs ${className ?? "h-64 sm:h-[268px]"}`}>
      <div ref={containerRef} className="h-full w-full" />

      <div className="pointer-events-none absolute top-3 right-3 left-3 z-[400] flex flex-wrap items-center justify-between gap-2">
        <span className="pointer-events-auto inline-flex items-center gap-1.5 rounded-full bg-[#0F1F1B]/85 px-3 py-1.5 text-xs font-bold text-white shadow-card backdrop-blur-sm">
          {summaryLabel}
        </span>
        <button
          type="button"
          onClick={handleRecenter}
          aria-label={recenterLabel}
          className="pointer-events-auto inline-flex items-center gap-1.5 rounded-lg bg-white/95 px-3 py-1.5 text-xs font-bold text-ink-800 shadow-card backdrop-blur-sm hover:text-brand-700"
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

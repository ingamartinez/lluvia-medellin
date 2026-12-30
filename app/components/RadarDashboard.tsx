'use client';

import 'leaflet/dist/leaflet.css';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type * as LeafletNS from 'leaflet';

import {
  ABURRA_CENTER,
  ELEVATIONS,
  INTERVALS,
  RADAR_ELEVATIONS,
  type Elevation,
  type Interval,
  type RadarSnapshot,
  type Source,
} from '@/lib/siata';
import type { PluvioSnapshot, PluvioStation } from '@/lib/pluvio';
import RadarLegend from './RadarLegend';
import RadarSummary from './RadarSummary';

const FRAME_DELAY_MS = 550;
const POLL_MS = 60_000;

/** El radar no gana detalle por debajo de este zoom (~400 m/px). */
const RADAR_MIN_ZOOM = 6;
/**
 * El satélite es una vista de país (19° de latitud): con el `minZoom` del radar
 * `fitBounds` no puede encuadrar Colombia y el overlay se cortaría.
 */
const GOES_MIN_ZOOM = 4;

const BASE_TILES =
  'https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}';

const LABEL_TILES =
  'https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Reference/MapServer/tile/{z}/{y}/{x}';

const BASE_ATTRIBUTION =
  'Esri, HERE, Garmin · © <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> · ' +
  'Datos: <a href="https://siata.gov.co">SIATA</a> / <a href="https://www.nesdis.noaa.gov">NOAA</a> · ' +
  'Frescura validada en servidor';

/** Color del marcador de pluviómetro según el acumulado de las últimas 3 h (mm). */
function pluvioColor(last3h: number | null): string {
  if (last3h === null) return '#6b7280';
  if (last3h <= 0) return '#64748b';
  if (last3h < 1) return '#38bdf8';
  if (last3h < 5) return '#22c55e';
  if (last3h < 15) return '#eab308';
  if (last3h < 30) return '#f97316';
  return '#ef4444';
}

function pluvioRadius(last3h: number | null): number {
  if (last3h === null || last3h <= 0) return 3;
  if (last3h < 1) return 4;
  if (last3h < 5) return 4.5;
  return 5.5;
}

function formatMm(value: number | null): string {
  if (value === null) return '—';
  return String(Math.round(value * 100) / 100);
}

function pluvioTooltipElement(station: PluvioStation): HTMLElement {
  const root = document.createElement('div');
  root.className = 'pluvio-tip';

  const title = document.createElement('strong');
  title.className = 'pluvio-tip-title';
  title.textContent = station.name;
  root.appendChild(title);

  const place = document.createElement('div');
  place.className = 'pluvio-tip-place';
  place.textContent = [station.municipio, station.vereda].filter(Boolean).join(' · ');
  if (place.textContent) root.appendChild(place);

  const values = document.createElement('div');
  values.textContent = `3 h: ${formatMm(station.last3h)} mm · 1 h: ${formatMm(station.last1h)} mm`;
  root.appendChild(values);

  const sub = document.createElement('div');
  sub.className = 'pluvio-tip-sub';
  sub.textContent = station.updatedAt ? `Actualizado ${station.updatedAt}` : 'Sin fecha de actualización';
  root.appendChild(sub);

  return root;
}

function pluvioPopupElement(station: PluvioStation): HTMLElement {
  const root = document.createElement('div');
  root.className = 'pluvio-popup';

  const title = document.createElement('strong');
  title.className = 'pluvio-popup-title';
  title.textContent = station.name;
  root.appendChild(title);

  const place = document.createElement('div');
  place.className = 'pluvio-popup-place';
  place.textContent = [station.municipio, station.vereda, `Cód. ${station.code}`]
    .filter(Boolean)
    .join(' · ');
  root.appendChild(place);

  const rows: [string, number | null][] = [
    ['5 min', station.last5m],
    ['30 min', station.last30m],
    ['1 h', station.last1h],
    ['3 h', station.last3h],
    ['24 h', station.last24h],
    ['72 h', station.last72h],
    ['30 días', station.last30d],
  ];
  for (const [label, value] of rows) {
    const row = document.createElement('div');
    row.className = 'pluvio-row';
    const key = document.createElement('span');
    key.textContent = label;
    const val = document.createElement('strong');
    val.textContent = `${formatMm(value)} mm`;
    row.append(key, val);
    root.appendChild(row);
  }

  const updated = document.createElement('div');
  updated.className = 'pluvio-popup-updated';
  updated.textContent = station.updatedAt
    ? `Actualizado ${station.updatedAt}`
    : 'Sin fecha de actualización';
  root.appendChild(updated);

  return root;
}

export default function RadarDashboard() {
  const [source, setSource] = useState<Source>('radar');
  const [elevation, setElevation] = useState<Elevation>('05');
  const [interval, setIntervalHours] = useState<Interval>(3);
  const [snapshot, setSnapshot] = useState<RadarSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [frameIndex, setFrameIndex] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pluvio, setPluvio] = useState<PluvioSnapshot | null>(null);
  const [showPluvio, setShowPluvio] = useState(true);
  const [mapEpoch, setMapEpoch] = useState(0);

  /** El usuario tocó el timeline: dejamos de forzar el frame más reciente. */
  const userTouched = useRef(false);

  const mapEl = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<LeafletNS.Map | null>(null);
  const overlayRef = useRef<LeafletNS.ImageOverlay | null>(null);
  const pluvioLayerRef = useRef<LeafletNS.LayerGroup | null>(null);
  const leafletRef = useRef<typeof LeafletNS | null>(null);
  const fittedFor = useRef<string | null>(null);

  // Identidad estable por snapshot: evita re-analizar el resumen en cada render.
  const frames = useMemo(() => snapshot?.frames ?? [], [snapshot]);
  const current = frames.length > 0 ? frames[Math.min(frameIndex, frames.length - 1)] : null;
  const status = snapshot?.status ?? 'unavailable';
  /**
   * Fuente de lo que hay EN PANTALLA, no de lo seleccionado: mientras llega el
   * snapshot nuevo, el mapa todavía muestra los frames anteriores y la leyenda
   * y el resumen deben seguir describiéndolos.
   */
  const activeSource: Source = snapshot?.source ?? source;

  /* ---------------------------------------------------------------- fetch */

  const load = useCallback(
    async (signal?: AbortSignal) => {
      const endpoint =
        source === 'goes'
          ? `/api/goes?interval=${interval}`
          : `/api/radar?elevation=${elevation}&interval=${interval}`;
      try {
        const response = await fetch(endpoint, { signal, cache: 'no-store' });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const data = (await response.json()) as RadarSnapshot;
        setSnapshot(data);
        // Si el servidor cayó a otra elevación (la pedida no trae frames),
        // reflejarlo en el selector para que no quede mostrando una elevación
        // distinta de la que realmente se está dibujando.
        if (data.source === 'radar' && data.elevation !== elevation) {
          setElevation(data.elevation);
        }
        setError(null);
        setFrameIndex((previous) => {
          const max = Math.max(data.frames.length - 1, 0);
          // Al abrir, mostramos el barrido más reciente (el estado "ahora").
          // Después de que el usuario mueve el slider, respetamos su elección.
          return userTouched.current ? Math.min(previous, max) : max;
        });
      } catch (cause) {
        if (signal?.aborted) return;
        setError(cause instanceof Error ? cause.message : 'Error consultando el radar');
      } finally {
        if (!signal?.aborted) setLoading(false);
      }
    },
    [source, elevation, interval],
  );

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    void load(controller.signal);
    const timer = window.setInterval(() => void load(controller.signal), POLL_MS);
    return () => {
      controller.abort();
      window.clearInterval(timer);
    };
  }, [load]);

  /* ------------------------------------------------------------ pluvio */

  useEffect(() => {
    const controller = new AbortController();
    const loadPluvio = async () => {
      try {
        const response = await fetch('/api/pluvio', {
          signal: controller.signal,
          cache: 'no-store',
        });
        if (!response.ok) return;
        setPluvio((await response.json()) as PluvioSnapshot);
      } catch {
        // El fallo de los pluviómetros no debe tumbar el radar.
      }
    };
    void loadPluvio();
    const timer = window.setInterval(() => void loadPluvio(), POLL_MS);
    return () => {
      controller.abort();
      window.clearInterval(timer);
    };
  }, []);

  /* ------------------------------------------------------------------ map */

  useEffect(() => {
    let cancelled = false;

    void (async () => {
      const leaflet = await import('leaflet');
      if (cancelled || !mapEl.current) return;

      const L = leaflet.default;
      leafletRef.current = leaflet;

      const map = L.map(mapEl.current, {
        center: ABURRA_CENTER,
        zoom: ELEVATIONS['05'].zoom,
        zoomControl: true,
        attributionControl: true,
        minZoom: RADAR_MIN_ZOOM,
        // La fuente resuelve ~400 m/px: más zoom solo amplía sin agregar detalle.
        maxZoom: 12,
        preferCanvas: true,
      });

      // Los pluviómetros van por encima del overlay (400) y siguen siendo
      // interactivos para tooltip/popup.
      map.createPane('pluvioPane').style.zIndex = '450';

      L.tileLayer(BASE_TILES, {
        attribution: BASE_ATTRIBUTION,
        maxZoom: 16,
        zIndex: 1,
      }).addTo(map);

      L.tileLayer(LABEL_TILES, {
        maxZoom: 16,
        zIndex: 2,
        opacity: 0.7,
      }).addTo(map);

      // Punto de referencia: centro de Medellín.
      L.circleMarker(ABURRA_CENTER, {
        radius: 3,
        color: '#4ec9b0',
        weight: 1.5,
        fillColor: '#4ec9b0',
        fillOpacity: 0.9,
      })
        .bindTooltip('Medellín · centro', { direction: 'top', offset: [0, -6] })
        .addTo(map);

      mapRef.current = map;
      setMapEpoch((value) => value + 1);
    })();

    return () => {
      cancelled = true;
      overlayRef.current?.remove();
      overlayRef.current = null;
      pluvioLayerRef.current = null;
      mapRef.current?.remove();
      mapRef.current = null;
    };
  }, []);

  /* ------------------------------------------------------ pluvio layer */

  useEffect(() => {
    const map = mapRef.current;
    const L = leafletRef.current;
    if (!map || !L || mapEpoch === 0) return;

    let layer = pluvioLayerRef.current;
    if (!layer) {
      layer = L.layerGroup().addTo(map);
      pluvioLayerRef.current = layer;
    }
    layer.clearLayers();
    if (!showPluvio || !pluvio) return;

    for (const station of pluvio.stations) {
      const last3h = station.last3h;
      const marker = L.circleMarker([station.lat, station.lon], {
        pane: 'pluvioPane',
        radius: pluvioRadius(last3h),
        color: '#0b1017',
        weight: 1,
        fillColor: pluvioColor(last3h),
        fillOpacity: last3h !== null && last3h > 0 ? 0.9 : 0.55,
      });
      marker.bindTooltip(() => pluvioTooltipElement(station), {
        direction: 'top',
        offset: [0, -4],
        opacity: 0.98,
        className: 'pluvio-tip-wrap',
      });
      marker.bindPopup(() => pluvioPopupElement(station), {
        maxWidth: 240,
        className: 'pluvio-popup-wrap',
      });
      marker.addTo(layer);
    }
  }, [pluvio, showPluvio, mapEpoch]);

  /* -------------------------------------------------------- overlay sync */

  useEffect(() => {
    const map = mapRef.current;
    const L = leafletRef.current;
    if (!map || !L || !snapshot) return;

    const bounds = snapshot.bounds;

    if (!overlayRef.current) {
      overlayRef.current = L.imageOverlay('', bounds, {
        opacity: 0.92,
        interactive: false,
        className: 'radar-overlay',
        zIndex: 400,
      }).addTo(map);
    } else {
      overlayRef.current.setBounds(L.latLngBounds(bounds));
    }

    // Encuadre por producto: mantiene el valle legible sin fingir detalle
    // que el barrido no tiene (~400 m/px). El satélite, en cambio, es la vista
    // de país: se encuadra con los bounds reales del overlay, sin zoom fijo.
    //
    // El encuadre vive en su PROPIO efecto (abajo), no acá: acoplarlo al
    // overlay hacía que al volver de Satélite a Radar el mapa se quedara con
    // el zoom de país, porque este efecto solo reacciona a cambios de
    // `snapshot` y la clave de vista podía quedar "sin cambios" en el medio
    // del cambio de fuente.
  }, [snapshot]);

  /* ------------------------------------------------------------- framing */

  const viewKey = snapshot ? `${snapshot.source}:${snapshot.elevation}` : null;

  useEffect(() => {
    const map = mapRef.current;
    const L = leafletRef.current;
    if (!map || !L || !snapshot || !viewKey) return;

    // Re-encuadrar solo cuando cambia el producto, nunca en cada refresco de
    // 60 s: si no, se resetea el zoom que el usuario eligió a mano.
    if (fittedFor.current === viewKey) return;
    fittedFor.current = viewKey;

    const bounds = L.latLngBounds(snapshot.bounds);
    if (snapshot.source === 'goes') {
      map.fitBounds(bounds, { animate: false, padding: [12, 12] });
      // minZoom DESPUÉS del encuadre: `setMinZoom` internamente hace un
      // `setZoom` animado cuando el zoom actual está por debajo del nuevo
      // mínimo, y esa animación pendiente termina después y pisa el encuadre.
      map.setMinZoom(GOES_MIN_ZOOM);
    } else {
      map.setView(ABURRA_CENTER, ELEVATIONS[snapshot.elevation].zoom, { animate: false });
      map.setMinZoom(RADAR_MIN_ZOOM);
    }
  }, [viewKey, snapshot]);

  // Cambiar la imagen del frame es barato: solo toca el src.
  useEffect(() => {
    const frame = current;
    const overlay = overlayRef.current;
    if (!overlay) return;
    overlay.setUrl(frame ? frame.url : '');
  }, [current]);

  /* -------------------------------------------------------------- preload */

  useEffect(() => {
    if (frames.length === 0) return;
    for (const frame of frames) {
      const image = new Image();
      image.src = frame.url;
    }
  }, [frames]);

  /* ------------------------------------------------------------ playback */

  useEffect(() => {
    if (!playing || frames.length < 2) return;
    const timer = window.setTimeout(() => {
      setFrameIndex((index) => (index + 1) % frames.length);
    }, FRAME_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [playing, frameIndex, frames.length]);

  /* ---------------------------------------------------------------- view */

  const tickLabels = useMemo(() => {
    if (frames.length === 0) return null;
    return { first: frames[0].label, last: frames[frames.length - 1].label };
  }, [frames]);

  const stale = status === 'stale' || status === 'unavailable';

  // Elevaciones con frames en la última respuesta del radar. La elevación
  // seleccionada se mantiene visible aunque la lista aún no haya llegado.
  const availableElevations = snapshot?.source === 'radar' ? snapshot.availableElevations : undefined;
  const elevationOptions = RADAR_ELEVATIONS.filter((key) => {
    if (key === elevation) return true;
    if (!availableElevations || availableElevations.length === 0) return true;
    return availableElevations.includes(key);
  });

  return (
    <main className="shell">
      <header className="topbar">
        <div className="brand">
          <strong>Lluvia Medellín</strong>
          <span>
            {source === 'goes'
              ? snapshot?.source === 'goes' && snapshot.provider === 'noaa-gibs'
                ? 'Satélite GOES-19 IR · Colombia · NOAA (respaldo)'
                : 'Satélite GOES-16 IR · Colombia · SIATA'
              : 'Radar del Valle de Aburrá · SIATA'}
          </span>
        </div>

        <div className="status" data-status={status} title={snapshot?.message ?? ''}>
          <span className="dot" aria-hidden />
          <span>{describeStatus(status, snapshot)}</span>
          <button
            type="button"
            className="refresh"
            onClick={() => {
              setLoading(true);
              void load();
            }}
            disabled={loading}
          >
            {loading ? '…' : 'actualizar'}
          </button>
        </div>
      </header>

      {activeSource === 'goes' ? (
        // El resumen textual traduce color a dBZ y corrobora contra otro barrido:
        // sobre una imagen IR daría cifras falsas. Se reemplaza por esta línea.
        <p className="summary" data-state="ready">
          {snapshot?.provider === 'noaa-gibs'
            ? 'Vista satelital GOES-19 (respaldo NOAA · NASA GIBS) — convección de gran escala.'
            : 'Vista satelital GOES-16 (Colombia) — convección de gran escala.'}
        </p>
      ) : (
        snapshot && <RadarSummary frames={frames} bounds={snapshot.bounds} frameIndex={frameIndex} />
      )}

      <div className="mapwrap">
        <div
          ref={mapEl}
          className={`map${stale ? ' dimmed' : ''}`}
          data-source={activeSource}
          role="application"
          aria-label={
            activeSource === 'goes'
              ? 'Mapa del satélite GOES-16 sobre Colombia'
              : 'Mapa de radar de precipitación del Valle de Aburrá'
          }
        />

        {stale && snapshot && (
          <div className="warning" role="alert">
            <strong>Dato no confiable.</strong> {snapshot.message}
          </div>
        )}

        {current && !stale && (
          <div className="frame-tag">
            {current.label} · hace {Math.max(0, Math.round((Date.now() - current.time) / 60_000))} min
          </div>
        )}

        {error && (
          <div className="warning" role="alert">
            No se pudo leer {source === 'goes' ? '/api/goes' : '/api/radar'} ({error}).
          </div>
        )}

        <RadarLegend source={activeSource} />
      </div>

      <footer className="controls">
        <button
          type="button"
          className="play"
          onClick={() => setPlaying((value) => !value)}
          disabled={frames.length < 2}
          aria-label={playing ? 'Pausar animación' : 'Reproducir animación'}
        >
          {playing ? (
            <svg viewBox="0 0 16 16" aria-hidden>
              <rect x="3" y="2" width="4" height="12" rx="1" />
              <rect x="9" y="2" width="4" height="12" rx="1" />
            </svg>
          ) : (
            <svg viewBox="0 0 16 16" aria-hidden>
              <path d="M4 2.5v11l9-5.5z" />
            </svg>
          )}
        </button>

        <div className="timeline">
          <input
            type="range"
            min={0}
            max={Math.max(frames.length - 1, 0)}
            value={Math.min(frameIndex, Math.max(frames.length - 1, 0))}
            onChange={(event) => {
              userTouched.current = true;
              setPlaying(false);
              setFrameIndex(Number(event.target.value));
            }}
            disabled={frames.length < 2}
            aria-label="Frame de la animación"
          />
          <div className="ticks">
            <span>{tickLabels?.first ?? '--:--'}</span>
            <span>{tickLabels?.last ?? '--:--'}</span>
          </div>
        </div>

        <div className="field">
          <label htmlFor="source">Fuente</label>
          <select
            id="source"
            value={source}
            onChange={(event) => {
              // Fuente nueva: volvemos a mostrar su frame más reciente.
              userTouched.current = false;
              setSource(event.target.value as Source);
            }}
          >
            <option value="radar">Radar</option>
            <option value="goes">Satélite</option>
          </select>
        </div>

        {/* La elevación es un concepto del radar de barrido: no aplica al satélite. */}
        {source === 'radar' && (
          <div className="field">
            <label htmlFor="elevation">Elevación</label>
            <select
              id="elevation"
              value={elevation}
              onChange={(event) => {
                // Producto nuevo: volvemos a mostrar su barrido más reciente.
                userTouched.current = false;
                setElevation(event.target.value as Elevation);
              }}
            >
              {/* `RADAR_ELEVATIONS` deja fuera `CMP`: SIATA ya no lo sirve.
                  También se ocultan las elevaciones sin frames (p. ej. si
                  SIATA deja de publicar 0.5°), para no elegir una vacía. */}
              {elevationOptions.map((key) => (
                <option key={key} value={key}>
                  {ELEVATIONS[key].label}
                </option>
              ))}
            </select>
          </div>
        )}

        <div className="field">
          <label htmlFor="interval">Ventana</label>
          <select
            id="interval"
            value={interval}
            onChange={(event) => {
              userTouched.current = false;
              setIntervalHours(Number(event.target.value) as Interval);
            }}
          >
            {INTERVALS.map((hours) => (
              <option key={hours} value={hours}>
                {hours} h
              </option>
            ))}
          </select>
        </div>

        <label
          className="pluvio-toggle"
          title={
            (pluvio?.message ?? 'Estaciones pluviométricas de SIATA') +
            ' · color según acumulado de 3 h: azul <1, verde 1–5, amarillo 5–15, naranja 15–30, rojo ≥30 mm'
          }
        >
          <input
            type="checkbox"
            checked={showPluvio}
            onChange={(event) => setShowPluvio(event.target.checked)}
          />
          Pluviómetros{pluvio ? ` (${pluvio.stations.length})` : ''}
        </label>

        <div className="meta">
          {frames.length} frames
          {snapshot && snapshot.latencyMs >= 5 ? ` · ${snapshot.latencyMs} ms` : ''}
          <br />
          {snapshot ? `resuelto ${new Date(snapshot.fetchedAt).toLocaleTimeString('es-CO')}` : '—'}
        </div>
      </footer>
    </main>
  );
}

function describeStatus(status: RadarSnapshot['status'], snapshot: RadarSnapshot | null): string {
  if (!snapshot) return 'consultando SIATA…';
  let text: string;
  switch (status) {
    case 'ok':
      text = `al día · ${Math.round(snapshot.ageMinutes ?? 0)} min`;
      break;
    case 'degraded':
      text = `con retraso · ${Math.round(snapshot.ageMinutes ?? 0)} min`;
      break;
    case 'stale':
      text = `congelado · ${Math.round(snapshot.ageMinutes ?? 0)} min`;
      break;
    default:
      text = 'sin datos';
  }
  if (status !== 'unavailable' && snapshot.source === 'radar' && snapshot.fallbackFrom) {
    text += ` · ${ELEVATIONS[snapshot.fallbackFrom].label} sin datos`;
  }
  return text;
}

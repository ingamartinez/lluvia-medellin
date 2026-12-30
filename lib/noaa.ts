/**
 * Respaldo satelital de NOAA GOES-19 para cuando SIATA no entrega su GOES.
 *
 * Se usa el WMS de NASA GIBS, capa `GOES-East_ABI_Band13_Clean_Infrared`
 * (GOES-East hoy es GOES-19). GIBS permite pedir exactamente el mismo bbox y
 * tamaño que el overlay GOES de SIATA (`GOES_BOUNDS`, 817×1037), así que la
 * georreferenciación es exacta y el snapshot resultante es intercambiable.
 *
 * La lista de imágenes disponibles se obtiene de `GetCapabilities` (la
 * dimensión `time` del layer). GIBS responde 200 con un PNG vacío si se pide
 * una hora inexistente: por eso solo se ofrecen marcas listadas por el
 * catálogo, nunca horas adivinadas.
 */

import {
  GOES_BOUNDS,
  GOES_FRESH_DEGRADED_MINUTES,
  GOES_FRESH_OK_MINUTES,
  INTERVALS,
  formatFrameTime,
  type RadarFrame,
  type RadarSnapshot,
  type RadarStatus,
} from './siata';

export const NOAA_PROVIDER = 'noaa-gibs' as const;
export const NOAA_GOES_LAYER = 'GOES-East_ABI_Band13_Clean_Infrared';
const GIBS_WMS = 'https://gibs.earthdata.nasa.gov/wms/epsg4326/best/wms.cgi';

/**
 * Bbox proyectado (EPSG:3857 / Web Mercator) equivalente a `GOES_BOUNDS`.
 *
 * Leaflet dibuja un `imageOverlay` estirando la imagen linealmente en
 * Mercator; pedirle a GIBS la imagen en EPSG:3857 con este bbox garantiza que
 * el overlay coincida píxel a píxel con la proyección del mapa (pedirla en
 * EPSG:4326 introduce una distorsión vertical de ~1–2 %).
 */
const EARTH_RADIUS_M = 6_378_137;
function mercatorX(lon: number): number {
  return EARTH_RADIUS_M * ((lon * Math.PI) / 180);
}
function mercatorY(lat: number): number {
  return EARTH_RADIUS_M * Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360));
}
const X_MIN = mercatorX(GOES_BOUNDS[0][1]);
const X_MAX = mercatorX(GOES_BOUNDS[1][1]);
const Y_MIN = mercatorY(GOES_BOUNDS[0][0]);
const Y_MAX = mercatorY(GOES_BOUNDS[1][0]);
const WMS_BBOX = `${X_MIN.toFixed(3)},${Y_MIN.toFixed(3)},${X_MAX.toFixed(3)},${Y_MAX.toFixed(3)}`;
/** Media resolución del overlay de SIATA: suficiente para la vista de país y ~2.5× más liviano. */
const WMS_WIDTH = 640;
const WMS_HEIGHT = Math.round((WMS_WIDTH * (Y_MAX - Y_MIN)) / (X_MAX - X_MIN));

/** Capas del catálogo GIBS: se cachea 5 min para no descargar 2.5 MB por request. */
const CAPS_TTL_MS = 5 * 60_000;
/** Tope de frames del respaldo: 18 × 10 min = 3 h como máximo. */
const MAX_NOAA_FRAMES = 18;

const TIME_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

let capsCache: { expiresAt: number; times: number[] } | null = null;

export function isValidNoaaGoesTime(time: string): boolean {
  return TIME_PATTERN.test(time);
}

export function noaaGoesFrameUrl(time: string): string {
  return `/api/goes-noaa-frame?t=${encodeURIComponent(time)}`;
}

export function noaaGoesFramePath(time: string): string {
  return `noaa-gibs/${NOAA_GOES_LAYER}/${time}.png`;
}

/** URL del WMS de GIBS para una marca de tiempo ya validada del catálogo. */
export function buildNoaaGoesWmsUrl(time: string): string {
  // Sin URLSearchParams: GIBS rechaza `FORMAT=image%2Fpng` (exige el `/` literal).
  return (
    `${GIBS_WMS}?SERVICE=WMS&REQUEST=GetMap&VERSION=1.3.0` +
    `&LAYERS=${NOAA_GOES_LAYER}&CRS=EPSG:3857&BBOX=${WMS_BBOX}` +
    `&WIDTH=${WMS_WIDTH}&HEIGHT=${WMS_HEIGHT}` +
    `&TIME=${time}&FORMAT=image/png&TRANSPARENT=true`
  );
}

function parseIsoDurationMs(raw: string): number | null {
  const match = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(raw);
  if (!match) return null;
  const hours = Number(match[1] ?? 0);
  const minutes = Number(match[2] ?? 0);
  const seconds = Number(match[3] ?? 0);
  const total = ((hours * 60 + minutes) * 60 + seconds) * 1000;
  return total > 0 ? total : null;
}

/**
 * Extrae las marcas recientes de la dimensión `time` del layer en
 * `GetCapabilities`. Soporta listas de intervalos `inicio/fin/PT10M`.
 */
export function parseGibsTimes(xml: string, horizonMs: number): number[] {
  const now = Date.now();
  const from = now - horizonMs;
  const marker = `<Name>${NOAA_GOES_LAYER}</Name>`;
  const layerIndex = xml.indexOf(marker);
  if (layerIndex < 0) return [];

  const dimStart = xml.indexOf('<Dimension', layerIndex);
  if (dimStart < 0 || dimStart - layerIndex > 5_000) return [];
  const tagEnd = xml.indexOf('>', dimStart);
  const dimEnd = xml.indexOf('</Dimension>', tagEnd);
  if (tagEnd < 0 || dimEnd < 0) return [];
  const raw = xml.slice(tagEnd + 1, dimEnd).trim();

  const times = new Set<number>();
  for (const part of raw.split(',')) {
    const cleaned = part.trim();
    if (!cleaned) continue;
    const pieces = cleaned.split('/');
    if (pieces.length === 1) {
      const single = Date.parse(pieces[0]);
      if (Number.isFinite(single) && single >= from && single <= now + 60_000) {
        times.add(single);
      }
      continue;
    }
    if (pieces.length < 3) continue;

    const start = Date.parse(pieces[0]);
    const end = Date.parse(pieces[1]);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end < from || start > now) continue;
    const step = parseIsoDurationMs(pieces[2]) ?? 10 * 60_000;

    const firstWanted = Math.max(start, from);
    let t = start + Math.ceil((firstWanted - start) / step) * step;
    let guard = 0;
    while (t <= end && t <= now + 60_000 && guard < 10_000) {
      if (t >= from) times.add(t);
      t += step;
      guard += 1;
    }
  }

  return [...times].sort((a, b) => a - b);
}

async function loadAvailableTimes(signal?: AbortSignal): Promise<number[]> {
  if (capsCache && capsCache.expiresAt > Date.now()) return capsCache.times;
  const response = await fetch(
    `${GIBS_WMS}?SERVICE=WMS&REQUEST=GetCapabilities&VERSION=1.3.0`,
    { cache: 'no-store', signal },
  );
  if (!response.ok) {
    throw new Error(`NOAA GIBS respondió ${response.status} al consultar capacidades.`);
  }
  const xml = await response.text();
  const times = parseGibsTimes(xml, 26 * 3_600_000);
  capsCache = { expiresAt: Date.now() + CAPS_TTL_MS, times };
  return times;
}

function normalizeWindowHours(value: string | number | null | undefined): number {
  const parsed = Number(value);
  return (INTERVALS as readonly number[]).includes(parsed) ? parsed : 3;
}

function classify(ageMinutes: number | null): { status: RadarStatus; message: string } {
  if (ageMinutes === null) {
    return { status: 'unavailable', message: 'NOAA GIBS no devolvió imágenes del GOES-19.' };
  }
  if (ageMinutes <= GOES_FRESH_OK_MINUTES) {
    return {
      status: 'ok',
      message: `Respaldo NOAA GOES-19 al día: última imagen hace ${Math.round(ageMinutes)} min.`,
    };
  }
  if (ageMinutes <= GOES_FRESH_DEGRADED_MINUTES) {
    return {
      status: 'degraded',
      message: `Respaldo NOAA GOES-19 con retraso: última imagen hace ${Math.round(ageMinutes)} min.`,
    };
  }
  return {
    status: 'stale',
    message: `Respaldo NOAA GOES-19 congelado: la última imagen tiene ${Math.round(ageMinutes)} min.`,
  };
}

/** Snapshot GOES-19 vía NASA GIBS con la misma forma que el snapshot de SIATA. */
export async function fetchNoaaGoesSnapshot(options: {
  interval?: string | number | null;
  signal?: AbortSignal;
}): Promise<RadarSnapshot> {
  const started = performance.now();
  const now = Date.now();
  const windowHours = normalizeWindowHours(options.interval);

  let times: number[];
  try {
    times = await loadAvailableTimes(options.signal);
  } catch (error) {
    const detail = error instanceof Error ? error.message : 'error desconocido';
    return {
      source: 'goes',
      provider: NOAA_PROVIDER,
      elevation: 'CMP',
      bounds: GOES_BOUNDS,
      frames: [],
      latest: null,
      ageMinutes: null,
      status: 'unavailable',
      message: `No se pudo consultar el respaldo NOAA GOES-19: ${detail}`,
      fetchedAt: new Date(now).toISOString(),
      latencyMs: Math.round(performance.now() - started),
    };
  }

  let selected = times.filter((time) => time <= now);
  const latestTime = selected[selected.length - 1];
  if (latestTime !== undefined) {
    const windowStart = latestTime - windowHours * 3_600_000;
    selected = selected.filter((time) => time >= windowStart).slice(-MAX_NOAA_FRAMES);
  }
  if (latestTime === undefined) selected = [];

  const frames: RadarFrame[] = selected.map((time) => {
    const iso = new Date(time).toISOString().replace(/\.\d{3}Z$/, 'Z');
    return {
      path: noaaGoesFramePath(iso),
      url: noaaGoesFrameUrl(iso),
      time,
      label: formatFrameTime(time),
    };
  });

  const latest = frames.length > 0 ? frames[frames.length - 1] ?? null : null;
  const ageMinutes = latest ? (now - latest.time) / 60_000 : null;
  const { status, message } = classify(ageMinutes);

  return {
    source: 'goes',
    provider: NOAA_PROVIDER,
    elevation: 'CMP',
    bounds: GOES_BOUNDS,
    frames,
    latest,
    ageMinutes,
    status: ageMinutes === null ? 'unavailable' : status,
    message,
    fetchedAt: new Date(now).toISOString(),
    latencyMs: Math.round(performance.now() - started),
  };
}

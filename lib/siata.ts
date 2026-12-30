/**
 * Cliente del radar de SIATA.
 *
 * Descubrimiento clave (2026-11-09): el radar real del visor NO es
 * `CalidadAire/Imagen_Radar/Radar.webp` (ese sí está congelado), sino el
 * endpoint `newpage/widget-animacion_radar-getRadarImages1.php`, que entrega
 * frames PNG cada ~5 minutos.
 *
 * Todo esto se consulta desde el servidor: el endpoint no publica CORS y
 * queremos controlar caché y validación de frescura.
 */

export const SIATA_ORIGIN = 'https://siata.gov.co';
export const SIATA_DATA_BASE = `${SIATA_ORIGIN}/data/`;

const RADAR_LIST_ENDPOINT = `${SIATA_ORIGIN}/newpage/widget-animacion_radar-getRadarImages1.php`;

/**
 * Producto de radar. `CMP` (Composición) sigue en el tipo porque
 * `lib/radar-summary.ts` lo usa en su mapa de barridos de control, pero NO se
 * ofrece en la UI: SIATA devuelve `nameImages: null` para esa elevación (ver
 * `RADAR_ELEVATIONS`). En el snapshot satelital `CMP` es sólo el marcador de
 * "vista amplia".
 */
export type Elevation = '05' | '10' | '20' | '40' | 'CMP';

/** De dónde sale el frame que se anima. */
export type Source = 'radar' | 'goes';

/** Bounds derivados de `getBounds()` en widget-animacion_radar-behavior.js */
export const ELEVATIONS: Record<
  Elevation,
  { label: string; hint: string; bounds: [[number, number], [number, number]]; zoom: number }
> = {
  '05': {
    label: '0.5°',
    hint: 'Barrido bajo, cobertura amplia',
    zoom: 9,
    bounds: [
      [4.2, -77.67],
      [8.3, -73.34],
    ],
  },
  '10': {
    label: '1°',
    hint: 'Vista del valle',
    zoom: 9,
    bounds: [
      [5.1, -76.6],
      [7.3, -74.3],
    ],
  },
  '20': {
    label: '2°',
    hint: 'Vista del valle',
    zoom: 9,
    bounds: [
      [5.1, -76.6],
      [7.3, -74.3],
    ],
  },
  '40': {
    label: '4°',
    hint: 'Vista del valle',
    zoom: 9,
    bounds: [
      [5.1, -76.6],
      [7.3, -74.3],
    ],
  },
  CMP: {
    // Roto en el origen: SIATA responde `nameImages: null` para toda fecha de
    // los últimos días. No se ofrece en la UI (ver `RADAR_ELEVATIONS`).
    label: 'Composición',
    hint: 'Composición nacional',
    zoom: 6,
    bounds: [
      [-0.7, -84.5],
      [15.3, -68.5],
    ],
  },
};

/**
 * Productos que el selector de radar ofrece. `CMP` queda fuera a propósito:
 * SIATA devuelve `nameImages: null` para todas las fechas (verificado hasta 2
 * días atrás), así que la opción mostraba "sin datos" sin explicar nada. La
 * vista amplia la cubre el satélite GOES-16 (ver `fetchGoesSnapshot`).
 */
export const RADAR_ELEVATIONS: readonly Elevation[] = ['05', '10', '20', '40'];

/** Horas hacia atrás que acepta SIATA en `interval`. */
export const INTERVALS = [1, 3, 6, 12, 24] as const;
export type Interval = (typeof INTERVALS)[number];

export const ABURRA_CENTER: [number, number] = [6.2442, -75.5812];

/**
 * Umbrales de frescura. El radar barre cada ~5 min, así que:
 *  - < 15 min  -> ok
 *  - < 45 min  -> degradado
 *  - si no      -> caído
 */
export const FRESH_OK_MINUTES = 15;
export const FRESH_DEGRADED_MINUTES = 45;

/* ---------------------------------------------------------------- GOES-16 */

/**
 * Satélite GOES-16 de SIATA (proxy de precipitación, banda infrarroja).
 *
 * Contexto: reemplaza a la composición `CMP` del radar, que SIATA dejó de
 * publicar. Alcance verificado y deliberadamente acotado: sólo región
 * `Colombia` y banda `IR`. Las otras regiones/bandas no tienen bounds ni
 * escala de color verificados, así que no se ofrecen.
 *
 * Cadencia real: 10 min (medido: `interval=3` devuelve 16 frames y el último
 * tenía entre 15 y 20 min de antigüedad).
 */
const GOES_LIST_ENDPOINT = `${SIATA_ORIGIN}/newpage/widget-animacion_radar-getImagesGOES2.php`;

/** Base de las imágenes: `../GOES_Operacional/...` resuelve contra la raíz. */
export const GOES_DATA_BASE = `${SIATA_ORIGIN}/`;

/** Bounds del overlay GOES (`GOES_overlay_bounds` en el JS del visor). */
export const GOES_BOUNDS: [[number, number], [number, number]] = [
  [-5, -80],
  [14, -65],
];

/**
 * Frescura del satélite. Su cadencia (10 min) es más lenta que la del radar
 * (~5 min), así que los umbrales son propios: reusar los del radar marcaría
 * como "degradado" un frame perfectamente normal.
 */
export const GOES_FRESH_OK_MINUTES = 20;
export const GOES_FRESH_DEGRADED_MINUTES = 45;

/**
 * Ruta válida de una imagen del satélite:
 * `GOES_Operacional/{Region}/{Banda}/{YYYYMM}/{archivo}.png`
 *
 * Se valida contra el string COMPLETO (sin prefijos `../`) porque también es
 * la lista blanca del proxy: sin esto `/api/goes-frame` sería un SSRF abierto.
 */
export const GOES_FRAME_PATH = /^GOES_Operacional\/[A-Za-z]+\/[A-Za-z]+\/\d{6}\/[A-Za-z0-9_-]+\.png$/;

/**
 * `../GOES_Operacional/Colombia/IR/202611/kml_202611100650.png`
 *   -> `GOES_Operacional/Colombia/IR/202611/kml_202611100650.png`
 * Devuelve null si la ruta no cumple el patrón (defensa contra entradas raras).
 */
export function normalizeGoesPath(raw: string): string | null {
  if (typeof raw !== 'string' || raw.length === 0) return null;
  const cleaned = raw.replace(/^\.\.\//, '').replace(/^\/+/, '');
  return GOES_FRAME_PATH.test(cleaned) ? cleaned : null;
}

export function goesFrameProxyUrl(relativePath: string): string {
  return `/api/goes-frame?u=${encodeURIComponent(relativePath)}`;
}

export type RadarStatus = 'ok' | 'degraded' | 'stale' | 'unavailable';

export interface RadarFrame {
  /** Ruta relativa al origen de datos, ej. radar/10/20261109/202611092341.png */
  path: string;
  /** URL same-origin que proxea la imagen. */
  url: string;
  /** Marca de tiempo del frame (epoch ms). */
  time: number;
  /** Hora local de Bogotá, ya formateada. */
  label: string;
}

export interface RadarSnapshot {
  /** Radar de barrido o satélite GOES-16/19. Manda la UI: leyenda, resumen y encuadre. */
  source: Source;
  /** Proveedor efectivo del snapshot: SIATA o el respaldo NOAA (GIBS). */
  provider?: 'siata' | 'noaa-gibs';
  /** Producto del radar; en el snapshot satelital es `'CMP'` (marcador de vista amplia). */
  elevation: Elevation;
  /** Elevación pedida por el cliente; puede diferir de `elevation` si hubo fallback. */
  requestedElevation?: Elevation;
  /** Elevación pedida que no tenía frames y provocó el fallback. */
  fallbackFrom?: Elevation;
  /** Elevaciones del radar con frames en la ventana pedida. */
  availableElevations?: Elevation[];
  bounds: [[number, number], [number, number]];
  frames: RadarFrame[];
  /** Frame más reciente, o null si no hay datos. */
  latest: RadarFrame | null;
  /** Edad en minutos del frame más reciente. */
  ageMinutes: number | null;
  status: RadarStatus;
  /** Explicación legible del estado. */
  message: string;
  /** Instante en que el servidor resolvió esta respuesta. */
  fetchedAt: string;
  /** Duración de la consulta a SIATA en ms. */
  latencyMs: number;
}

const BOGOTA_TZ = 'America/Bogota';

const timeFormatter = new Intl.DateTimeFormat('es-CO', {
  timeZone: BOGOTA_TZ,
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

const dateTimeFormatter = new Intl.DateTimeFormat('es-CO', {
  timeZone: BOGOTA_TZ,
  day: '2-digit',
  month: 'short',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

export function formatFrameTime(ms: number): string {
  return timeFormatter.format(new Date(ms));
}

export function formatDateTime(ms: number): string {
  return dateTimeFormatter.format(new Date(ms));
}

/**
 * `../data/radar/10/20261109/202611092341.png` -> `radar/10/20261109/202611092341.png`
 * Devuelve null si la ruta no es reconocible (defensa contra entradas raras).
 */
export function normalizeImagePath(raw: string): string | null {
  if (typeof raw !== 'string' || raw.length === 0) return null;
  const cleaned = raw.replace(/^\.\.\//, '').replace(/^\/+/, '');
  if (!cleaned.startsWith('data/')) return null;
  const relative = cleaned.slice('data/'.length);
  // Solo rutas del radar en formato esperado.
  if (!/^radar\/[A-Za-z0-9]+\/\d{8}\/\d{12}\.png$/.test(relative)) return null;
  return relative;
}

export function frameProxyUrl(relativePath: string): string {
  return `/api/frame?u=${encodeURIComponent(relativePath)}`;
}

/**
 * Respuesta del listado de SIATA. La comparten radar y satélite: mismo
 * endpoint de listado, misma forma de payload.
 */
interface SiataFrameList {
  nameImages: string[] | null;
  nameDates: number[] | null;
}

/**
 * Caché de proceso para el listado de frames.
 *
 * El radar barre cada ~5 min (el satélite cada 10), así que reutilizar la
 * respuesta 45 s evita martillar a SIATA sin afectar la frescura que ve el
 * usuario. Se implementa aquí y no con la caché de Next porque necesitamos
 * semántica explícita y verificable (cacheComponents cambia el comportamiento
 * por defecto).
 */
const LIST_TTL_MS = 45_000;
const listCache = new Map<string, { expiresAt: number; payload: SiataFrameList }>();

/**
 * Listado de frames con la caché de proceso. Único camino de lectura del
 * listado: radar y satélite comparten caché, política de errores y mensajes
 * en vez de tener dos copias que se desincronizan.
 */
async function fetchFrameList(
  cacheKey: string,
  endpoint: URL,
  signal?: AbortSignal,
): Promise<{ ok: true; payload: SiataFrameList } | { ok: false; message: string }> {
  const now = Date.now();
  const cached = listCache.get(cacheKey);
  if (cached && cached.expiresAt > now) return { ok: true, payload: cached.payload };

  try {
    const response = await fetch(endpoint, {
      signal,
      cache: 'no-store',
      headers: { Accept: 'application/json' },
    });

    if (!response.ok) {
      return { ok: false, message: `SIATA respondió ${response.status} al listar frames.` };
    }

    const payload = (await response.json()) as SiataFrameList;
    listCache.set(cacheKey, { expiresAt: now + LIST_TTL_MS, payload });
    return { ok: true, payload };
  } catch (error) {
    const detail = error instanceof Error ? error.message : 'error desconocido';
    return { ok: false, message: `No se pudo consultar SIATA: ${detail}` };
  }
}

/**
 * Construye los frames desde la respuesta de SIATA.
 * `normalize` y `proxyUrl` vienen de la fuente: radar y satélite validan rutas
 * distintas y las proxean por endpoints distintos.
 */
function toFrames(
  rawImages: string[] | null | undefined,
  rawDates: number[] | null | undefined,
  normalize: (raw: string) => string | null,
  proxyUrl: (path: string) => string,
): RadarFrame[] {
  const images = Array.isArray(rawImages) ? rawImages : [];
  const dates = Array.isArray(rawDates) ? rawDates : [];

  const frames: RadarFrame[] = [];
  for (let index = 0; index < images.length; index += 1) {
    const path = normalize(images[index]);
    if (!path) continue;
    const time = Number(dates[index]);
    if (!Number.isFinite(time)) continue;
    frames.push({
      path,
      url: proxyUrl(path),
      time,
      label: formatFrameTime(time),
    });
  }

  frames.sort((a, b) => a.time - b.time);
  return frames;
}

function normalizeElevation(value: string | null | undefined): Elevation {
  if (value && value in ELEVATIONS) return value as Elevation;
  return '05';
}

function normalizeInterval(value: string | number | null | undefined): Interval {
  const parsed = Number(value);
  if ((INTERVALS as readonly number[]).includes(parsed)) return parsed as Interval;
  return 3;
}

function classifyRadar(ageMinutes: number | null): { status: RadarStatus; message: string } {
  if (ageMinutes === null) {
    return {
      status: 'unavailable',
      message: 'SIATA no devolvió frames para esta elevación en la ventana pedida.',
    };
  }
  if (ageMinutes <= FRESH_OK_MINUTES) {
    return {
      status: 'ok',
      message: `Radar al día: último barrido hace ${Math.round(ageMinutes)} min.`,
    };
  }
  if (ageMinutes <= FRESH_DEGRADED_MINUTES) {
    return {
      status: 'degraded',
      message: `Radar con retraso: último barrido hace ${Math.round(ageMinutes)} min.`,
    };
  }
  return {
    status: 'stale',
    message: `Radar congelado: el último barrido tiene ${Math.round(ageMinutes)} min. No lo uses para decidir.`,
  };
}

/** Frescura del satélite con sus propios umbrales (cadencia 10 min). */
function classifyGoes(ageMinutes: number | null): { status: RadarStatus; message: string } {
  if (ageMinutes === null) {
    return {
      status: 'unavailable',
      message: 'SIATA no devolvió imágenes del satélite en la ventana pedida.',
    };
  }
  if (ageMinutes <= GOES_FRESH_OK_MINUTES) {
    return {
      status: 'ok',
      message: `Satélite al día: última imagen hace ${Math.round(ageMinutes)} min.`,
    };
  }
  if (ageMinutes <= GOES_FRESH_DEGRADED_MINUTES) {
    return {
      status: 'degraded',
      message: `Satélite con retraso: última imagen hace ${Math.round(ageMinutes)} min.`,
    };
  }
  return {
    status: 'stale',
    message: `Satélite congelado: la última imagen tiene ${Math.round(ageMinutes)} min. No lo uses para decidir.`,
  };
}

export async function fetchRadarSnapshot(options: {
  elevation?: string | null;
  interval?: string | number | null;
  signal?: AbortSignal;
  /** Si es false, no cae a otra elevación cuando la pedida no trae frames. */
  fallback?: boolean;
}): Promise<RadarSnapshot> {
  const requested = normalizeElevation(options.elevation);
  const interval = normalizeInterval(options.interval);
  const allowFallback = options.fallback !== false;
  const started = performance.now();
  const now = Date.now();
  const dateParam = String(Math.round(now / 1000));

  const endpointFor = (elevation: Elevation): URL => {
    const endpoint = new URL(RADAR_LIST_ENDPOINT);
    endpoint.searchParams.set('elevation', elevation);
    endpoint.searchParams.set('date', dateParam);
    endpoint.searchParams.set('interval', String(interval));
    endpoint.searchParams.set('nowcasting', 'false');
    return endpoint;
  };

  type ElevationResult =
    | { elevation: Elevation; frames: RadarFrame[] }
    | { elevation: Elevation; error: string };

  const probe = async (elevation: Elevation): Promise<ElevationResult> => {
    const list = await fetchFrameList(`${elevation}:${interval}`, endpointFor(elevation), options.signal);
    if (!list.ok) return { elevation, error: list.message };
    return {
      elevation,
      frames: toFrames(list.payload.nameImages, list.payload.nameDates, normalizeImagePath, frameProxyUrl),
    };
  };

  // La pedida siempre primero; si falla y hay fallback, el resto en el orden
  // de `RADAR_ELEVATIONS` (el barrido del valle 1° es el candidato natural).
  const targets: Elevation[] = allowFallback
    ? [requested, ...RADAR_ELEVATIONS.filter((elevation) => elevation !== requested)]
    : [requested];
  const results = await Promise.all(targets.map(probe));
  const byElevation = new Map(results.map((result) => [result.elevation, result]));

  const availableElevations = RADAR_ELEVATIONS.filter((elevation) => {
    const result = byElevation.get(elevation);
    return result !== undefined && 'frames' in result && result.frames.length > 0;
  });

  const chosen = results.find(
    (result): result is { elevation: Elevation; frames: RadarFrame[] } =>
      'frames' in result && result.frames.length > 0,
  );

  if (!chosen) {
    const requestedResult = byElevation.get(requested);
    const message =
      requestedResult && 'error' in requestedResult
        ? requestedResult.error
        : 'SIATA no devolvió frames para esta elevación en la ventana pedida.';
    return {
      source: 'radar',
      provider: 'siata',
      elevation: requested,
      requestedElevation: requested,
      availableElevations,
      bounds: ELEVATIONS[requested].bounds,
      frames: [],
      latest: null,
      ageMinutes: null,
      status: 'unavailable',
      message,
      fetchedAt: new Date(now).toISOString(),
      latencyMs: Math.round(performance.now() - started),
    };
  }

  const elevation = chosen.elevation;
  const frames = chosen.frames;
  const latest = frames[frames.length - 1] ?? null;
  const ageMinutes = latest ? (now - latest.time) / 60_000 : null;
  const { status, message } = classifyRadar(ageMinutes);
  const fallbackFrom = elevation !== requested ? requested : undefined;
  const finalMessage = fallbackFrom
    ? `${message} ${ELEVATIONS[fallbackFrom].label} sin frames; mostrando ${ELEVATIONS[elevation].label}.`
    : message;

  return {
    source: 'radar',
    provider: 'siata',
    elevation,
    requestedElevation: requested,
    ...(fallbackFrom ? { fallbackFrom } : {}),
    availableElevations,
    bounds: ELEVATIONS[elevation].bounds,
    frames,
    latest,
    ageMinutes,
    status,
    message: finalMessage,
    fetchedAt: new Date(now).toISOString(),
    latencyMs: Math.round(performance.now() - started),
  };
}

/**
 * Snapshot del satélite GOES-16 (banda IR, región Colombia) de SIATA.
 *
 * Devuelve el mismo `RadarSnapshot` que el radar -con `source: 'goes'`- para
 * que la UI reuse animación, frescura y proxy sin duplicar estado. `elevation`
 * queda como `'CMP'`: es el marcador de "vista amplia" que antes ocupaba la
 * composición rota del radar.
 */
export async function fetchGoesSnapshot(options: {
  interval?: string | number | null;
  signal?: AbortSignal;
}): Promise<RadarSnapshot> {
  const interval = normalizeInterval(options.interval);
  const started = performance.now();
  const now = Date.now();

  const endpoint = new URL(GOES_LIST_ENDPOINT);
  endpoint.searchParams.set('date', String(Math.round(now / 1000)));
  endpoint.searchParams.set('interval', String(interval));
  endpoint.searchParams.set('banda', 'IR');
  endpoint.searchParams.set('region', 'Colombia');

  const base: Omit<RadarSnapshot, 'frames' | 'latest' | 'ageMinutes' | 'status' | 'message' | 'latencyMs'> = {
    source: 'goes',
    provider: 'siata',
    elevation: 'CMP',
    bounds: GOES_BOUNDS,
    fetchedAt: new Date(now).toISOString(),
  };

  const finish = (partial: Partial<RadarSnapshot> & Pick<RadarSnapshot, 'frames' | 'latest' | 'ageMinutes' | 'status' | 'message'>): RadarSnapshot => ({
    ...base,
    latencyMs: Math.round(performance.now() - started),
    ...partial,
  });

  // La ventana forma parte de la clave: son listados distintos del mismo origen.
  const list = await fetchFrameList(`goes:${interval}`, endpoint, options.signal);
  if (!list.ok) {
    return finish({
      frames: [],
      latest: null,
      ageMinutes: null,
      status: 'unavailable',
      message: list.message,
    });
  }

  const frames = toFrames(list.payload.nameImages, list.payload.nameDates, normalizeGoesPath, goesFrameProxyUrl);

  const latest = frames.length > 0 ? frames[frames.length - 1] : null;
  const ageMinutes = latest ? (now - latest.time) / 60_000 : null;
  const { status, message } = classifyGoes(ageMinutes);

  return finish({ frames, latest, ageMinutes, status, message });
}

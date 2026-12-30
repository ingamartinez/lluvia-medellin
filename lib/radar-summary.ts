/**
 * Resumen textual del barrido de radar.
 *
 * Decodifica el PNG del frame con canvas (mismo origen, sin CORS) y traduce
 * los píxeles de eco a una frase corta en español. Sin dependencias nuevas.
 *
 * Los PNG de SIATA traen artefactos que NO son lluvia:
 *  - anillos de rango y radiales: negro opaco (alpha ~255, max(rgb) <= 40)
 *  - clutter oscuro de bajo alpha (residuo cerca de Rionegro)
 * Por eso la regla de eco exige color real (`max(rgb) > 40`) y alpha alto.
 *
 * ARTEFACTO DEL BARRIDO BAJO (medido el 2026-11-10 sobre la elevación 0.5°):
 * además de los radiales negros aparece un hilo de 2-10 px de ancho, dibujado
 * con los colores de la rampa, que sale del centro del radar hacia el sur. No
 * es precipitación: en frames secos aporta ~0.2-0.3 % de cobertura y su extremo
 * sur (naranja/rojo) gana el puesto de "núcleo".
 *
 * El artefacto NO se puede separar por forma ni por azimut (medido: desviación
 * circular del azimut 4.7° frente a 4.1°-8.6° de frames reales; fracción en
 * ventana de 15° 98 % frente a 90-95 % real; aparece partido en ~17
 * componentes). El discriminador que sí funciona es la CORROBORACIÓN ENTRE
 * BARRIDOS: el barrido pareja (0.5° <-> 1°) del mismo minuto no muestra el
 * artefacto, mientras que la lluvia real aparece en ambos. Ver
 * `corroborateFrame` y `buildSummarySentence`.
 */

import { ABURRA_CENTER, ELEVATIONS, type Elevation } from './siata';
import { REFLECTIVITY_STOPS, nearestStopIndex, stopDbz } from './radar-scale';
import {
  bearingDegrees,
  compassWord,
  haversineKm,
  nearestZone,
  type LatLon,
} from './zones';

/** Paso de muestreo en píxeles: no hace falta leer el millón de píxeles. */
export const SAMPLE_STEP = 5;
/** Un píxel con menos alpha que esto es ruido/clutter, no eco. */
export const ECHO_MIN_ALPHA = 200;
/** Un píxel con max(r,g,b) por debajo de esto es el negro de anillos/radiales. */
export const ECHO_MIN_MAX_RGB = 40;
/** Por debajo de este % de cobertura consideramos que no hay precipitación. */
export const MIN_COVERAGE_PCT = 0.1;
/** Por debajo de esta velocidad no afirmamos una dirección de desplazamiento. */
export const MIN_MOVEMENT_KMH = 5;
/**
 * Por encima de esto la estimación es físicamente imposible para una célula
 * convectiva: significa que el centroide salta entre dos manchas de ruido, no
 * que la lluvia viaje. Preferimos no afirmar nada.
 */
export const MAX_PLAUSIBLE_KMH = 120;
/** Radio en km para nombrar una zona cercana al núcleo. */
export const CORE_ZONE_KM = 12;
/** Radio en km para decir "sobre" en vez de "cerca de". */
export const CORE_ZONE_NEAR_KM = 6;
/** Cantidad de frames usados para estimar el desplazamiento. */
export const MOVEMENT_WINDOW = 5;
/**
 * Paso de la grilla de corroboración, en grados (~2.2 km en el valle).
 * Se consulta la celda y sus 8 vecinas: ~2 km de tolerancia.
 */
export const CORROBORATION_CELL_DEG = 0.02;
/** Un frame de control más lejano que esto no sirve para contrastar. */
export const CORROBORATION_MAX_DELTA_MS = 10 * 60_000;
/** Por debajo de este % de corroboración lo decimos en la frase. */
export const CORROBORATION_LOW_PCT = 30;
/**
 * Barrido de control de cada producto: el pareja en elevación. `CMP` es una
 * composición nacional, no tiene un barrido pareja comparable.
 */
export const CONTROL_ELEVATION: Record<Elevation, Elevation | null> = {
  '05': '10',
  '10': '05',
  '20': '10',
  '40': '20',
  CMP: null,
};

/** Bounds de un `imageOverlay`: [[lat_min, lon_min], [lat_max, lon_max]]. */
export type Bounds = [[number, number], [number, number]];

export interface FrameAnalysis {
  /** Porcentaje de píxeles muestreados que son eco. */
  coveragePct: number;
  echoSamples: number;
  sampledTotal: number;
  /** Centroide del eco (media de lat/lon), o null si no hay eco. */
  centroid: LatLon | null;
  /** Píxel de eco más intenso según el proxy de la rampa. */
  core: (LatLon & { stopIndex: number; dbz: number }) | null;
}

export interface Displacement {
  km: number;
  hours: number;
  kmh: number;
  bearing: number;
  direction: string;
}

export interface SummaryInput {
  current: FrameAnalysis;
  /** Hora local del frame analizado, ej. "18:27". */
  label: string;
  /** false cuando el usuario está viendo un frame viejo del timeline. */
  isLatest: boolean;
  movement: Displacement | null;
  /** Barrido del frame analizado, ej. "0.5°": se cita siempre en la frase. */
  elevationLabel?: string;
  /** Corroboración del barrido pareja; null/ausente cuando no hay control. */
  corroboration?: Corroboration | null;
}

/** ¿Este píxel (RGBA) es eco de precipitación y no un artefacto? */
export function isEchoPixel(r: number, g: number, b: number, alpha: number): boolean {
  if (alpha <= ECHO_MIN_ALPHA) return false;
  const max = Math.max(r, g, b);
  return max > ECHO_MIN_MAX_RGB;
}

/**
 * Latitud del centro de un píxel.
 *
 * Un `imageOverlay` de Leaflet estira la imagen sobre `bounds`, así que el
 * borde superior de la imagen es el borde NORTE (`lat_max`). Verificado con el
 * artefacto radial del barrido 0.5° del frame de las 22:46 (2026-11-10): sale
 * del centro del radar y cae entre lat 4.21 y 6.13 (sur de Medellín).
 */
function latFor(y: number, height: number, bounds: Bounds): number {
  const latMin = bounds[0][0];
  const latMax = bounds[1][0];
  return latMax - ((y + 0.5) / height) * (latMax - latMin);
}

function lonFor(x: number, width: number, bounds: Bounds): number {
  const lonMin = bounds[0][1];
  const lonMax = bounds[1][1];
  return lonMin + ((x + 0.5) / width) * (lonMax - lonMin);
}

/**
 * Analiza un buffer RGBA ya decodificado.
 *
 * El stretch del PNG es lineal sobre el bbox (`bounds`), así que la
 * interpolación píxel -> lat/lon también lo es.
 */
export function analyzePixels(
  data: Uint8ClampedArray,
  width: number,
  height: number,
  bounds: Bounds,
  step: number = SAMPLE_STEP,
): FrameAnalysis {
  const safeStep = Math.max(1, Math.floor(step));
  let sampledTotal = 0;
  let echoSamples = 0;
  let sumLat = 0;
  let sumLon = 0;

  let core: (LatLon & { stopIndex: number; dbz: number }) | null = null;
  let coreDistance = Number.POSITIVE_INFINITY;

  for (let y = 0; y < height; y += safeStep) {
    for (let x = 0; x < width; x += safeStep) {
      const offset = (y * width + x) * 4;
      const r = data[offset];
      const g = data[offset + 1];
      const b = data[offset + 2];
      const alpha = data[offset + 3];

      sampledTotal += 1;
      if (!isEchoPixel(r, g, b, alpha)) continue;

      echoSamples += 1;
      const lat = latFor(y, height, bounds);
      const lon = lonFor(x, width, bounds);
      sumLat += lat;
      sumLon += lon;

      const stopIndex = nearestStopIndex(r, g, b);
      // Desempate: si dos píxeles caen en el mismo stop, gana el que está más
      // cerca del color exacto de ese stop (mejor representante del núcleo).
      const rgbDistance = colorDistanceToStop(stopIndex, r, g, b);
      if (
        core === null ||
        stopIndex > core.stopIndex ||
        (stopIndex === core.stopIndex && rgbDistance < coreDistance)
      ) {
        core = { lat, lon, stopIndex, dbz: stopDbz(stopIndex) };
        coreDistance = rgbDistance;
      }
    }
  }

  return {
    coveragePct: sampledTotal === 0 ? 0 : (echoSamples / sampledTotal) * 100,
    echoSamples,
    sampledTotal,
    centroid: echoSamples === 0 ? null : { lat: sumLat / echoSamples, lon: sumLon / echoSamples },
    core,
  };
}

function colorDistanceToStop(index: number, r: number, g: number, b: number): number {
  const stop = REFLECTIVITY_STOPS[Math.min(Math.max(index, 0), REFLECTIVITY_STOPS.length - 1)];
  const hex = stop.color.slice(1);
  const sr = Number.parseInt(hex.slice(0, 2), 16);
  const sg = Number.parseInt(hex.slice(2, 4), 16);
  const sb = Number.parseInt(hex.slice(4, 6), 16);
  return (sr - r) ** 2 + (sg - g) ** 2 + (sb - b) ** 2;
}

/* ----------------------------------------------------------- decodificación */

const analysisCache = new Map<string, FrameAnalysis>();
const ANALYSIS_CACHE_LIMIT = 32;

interface LoadedSource {
  source: CanvasImageSource;
  width: number;
  height: number;
  release(): void;
}

async function blobToImage(blob: Blob): Promise<HTMLImageElement> {
  const objectUrl = URL.createObjectURL(blob);
  try {
    const image = new Image();
    image.src = objectUrl;
    await image.decode();
    return image;
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

async function loadSource(url: string, signal?: AbortSignal): Promise<LoadedSource> {
  const response = await fetch(url, { cache: 'force-cache', signal, credentials: 'same-origin' });
  if (!response.ok) throw new Error(`HTTP ${response.status} al leer el frame`);
  const blob = await response.blob();

  if (typeof createImageBitmap === 'function') {
    const bitmap = await createImageBitmap(blob);
    return {
      source: bitmap,
      width: bitmap.width,
      height: bitmap.height,
      release: () => bitmap.close(),
    };
  }

  const image = await blobToImage(blob);
  return {
    source: image,
    width: image.naturalWidth,
    height: image.naturalHeight,
    release: () => {},
  };
}

function readPixels(source: CanvasImageSource, width: number, height: number): Uint8ClampedArray {
  if (typeof OffscreenCanvas === 'function') {
    const canvas = new OffscreenCanvas(width, height);
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) throw new Error('Canvas 2D no disponible');
    context.drawImage(source, 0, 0);
    return context.getImageData(0, 0, width, height).data;
  }

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) throw new Error('Canvas 2D no disponible');
  context.drawImage(source, 0, 0);
  return context.getImageData(0, 0, width, height).data;
}

/** Decodifica y analiza un frame. Cachea por URL (los PNG son inmutables). */
export async function analyzeFrameUrl(
  url: string,
  bounds: Bounds,
  options: { signal?: AbortSignal; step?: number } = {},
): Promise<FrameAnalysis> {
  const step = options.step ?? SAMPLE_STEP;
  // Los bounds entran en la clave: el mismo PNG decodificado con otros bounds
  // es otro análisis (y cada barrido tiene los suyos).
  const cacheKey = `${step}:${bounds[0][0]},${bounds[0][1]},${bounds[1][0]},${bounds[1][1]}:${url}`;
  const cached = analysisCache.get(cacheKey);
  if (cached) return cached;

  const loaded = await loadSource(url, options.signal);
  try {
    const data = readPixels(loaded.source, loaded.width, loaded.height);
    const analysis = analyzePixels(data, loaded.width, loaded.height, bounds, step);
    analysisCache.set(cacheKey, analysis);
    if (analysisCache.size > ANALYSIS_CACHE_LIMIT) {
      const oldest = analysisCache.keys().next();
      if (!oldest.done) analysisCache.delete(oldest.value);
    }
    return analysis;
  } finally {
    loaded.release();
  }
}

/* ------------------------------------------------------ corroboración */

/**
 * Celdas de la grilla de corroboración (`CORROBORATION_CELL_DEG`) que tienen
 * al menos un píxel de eco, como claves enteras (ver `cellKey`).
 */
export type EchoCells = ReadonlySet<number>;

/**
 * Empaqueta los índices de celda (lat, lon) en una clave entera.
 *
 * `lonIdx` se mantiene dentro de ±500 000 para cualquier bounds del radar
 * (la composición nacional llega a ±4 225), así que el empaquetado no colisiona.
 */
const CELL_STRIDE = 1_000_000;

function cellKey(latIdx: number, lonIdx: number): number {
  return latIdx * CELL_STRIDE + lonIdx;
}

function unpackCell(key: number): [number, number] {
  const latIdx = Math.round(key / CELL_STRIDE);
  return [latIdx, key - latIdx * CELL_STRIDE];
}

/**
 * Grilla de celdas con eco, a resolución completa de píxeles.
 *
 * A diferencia de `analyzePixels` (que muestrea cada `SAMPLE_STEP` px para
 * estimar cobertura), acá no se puede saltar píxeles: una celda de 0.02° mide
 * ~5 px y el eco de un barrido lejano puede ser un puñado de píxeles.
 */
export function echoCellGrid(
  data: Uint8ClampedArray,
  width: number,
  height: number,
  bounds: Bounds,
  cellDeg: number = CORROBORATION_CELL_DEG,
): Set<number> {
  const cells = new Set<number>();
  for (let y = 0; y < height; y += 1) {
    const latIdx = Math.floor(latFor(y, height, bounds) / cellDeg);
    for (let x = 0; x < width; x += 1) {
      const offset = (y * width + x) * 4;
      if (!isEchoPixel(data[offset], data[offset + 1], data[offset + 2], data[offset + 3])) continue;
      cells.add(cellKey(latIdx, Math.floor(lonFor(x, width, bounds) / cellDeg)));
    }
  }
  return cells;
}

/**
 * Celdas de `shown` corroboradas: tienen eco del control en su vecindad 3x3
 * (~2 km). Un artefacto de un barrido no aparece en otro; la precipitación
 * real sí.
 */
export function countCorroboratedCells(shown: EchoCells, control: EchoCells): number {
  let corroborated = 0;
  for (const key of shown) {
    const [latIdx, lonIdx] = unpackCell(key);
    let found = false;
    for (let dLat = -1; dLat <= 1 && !found; dLat += 1) {
      for (let dLon = -1; dLon <= 1 && !found; dLon += 1) {
        if (control.has(cellKey(latIdx + dLat, lonIdx + dLon))) found = true;
      }
    }
    if (found) corroborated += 1;
  }
  return corroborated;
}

/** Frame del barrido de control, con lo mínimo para pedirlo y citarlo. */
export interface ControlFrame {
  url: string;
  time: number;
  label: string;
}

/**
 * Frame del barrido de control más cercano en tiempo al frame mostrado.
 * Devuelve null si el más cercano está a más de `CORROBORATION_MAX_DELTA_MS`:
 * a esa distancia ya no estamos comparando el mismo instante meteorológico.
 */
export function pickControlFrame(
  frames: readonly ControlFrame[],
  shownTime: number,
): ControlFrame | null {
  let best: ControlFrame | null = null;
  for (const frame of frames) {
    if (!Number.isFinite(frame.time)) continue;
    if (best === null || Math.abs(frame.time - shownTime) < Math.abs(best.time - shownTime)) {
      best = frame;
    }
  }
  if (!best) return null;
  return Math.abs(best.time - shownTime) <= CORROBORATION_MAX_DELTA_MS ? best : null;
}

export interface Corroboration {
  /** Barrido de control usado, ej. '10'. */
  controlElevation: Elevation;
  /** Etiqueta del barrido de control, ej. '1°'. */
  controlElevationLabel: string;
  /** Hora local del frame de control, ej. '22:45'. */
  controlFrameLabel: string;
  /** Diferencia absoluta entre los dos frames, en minutos. */
  deltaMinutes: number;
  /** Celdas de 0.02° con eco en el frame mostrado. */
  shownCells: number;
  corroboratedCells: number;
  /** Celdas corroboradas / celdas con eco del mostrado, en %. */
  corroborationPct: number;
}

const gridCache = new Map<string, Set<number>>();
const GRID_CACHE_LIMIT = 8;

/** Celdas de eco de un frame, cacheadas por URL + bounds (los PNG no cambian). */
async function loadEchoCells(url: string, bounds: Bounds, signal?: AbortSignal): Promise<Set<number>> {
  const cacheKey = `${bounds[0][0]},${bounds[0][1]},${bounds[1][0]},${bounds[1][1]}:${url}`;
  const cached = gridCache.get(cacheKey);
  if (cached) return cached;

  const loaded = await loadSource(url, signal);
  try {
    const data = readPixels(loaded.source, loaded.width, loaded.height);
    const cells = echoCellGrid(data, loaded.width, loaded.height, bounds);
    gridCache.set(cacheKey, cells);
    if (gridCache.size > GRID_CACHE_LIMIT) {
      const oldest = gridCache.keys().next();
      if (!oldest.done) gridCache.delete(oldest.value);
    }
    return cells;
  } finally {
    loaded.release();
  }
}

/** Listado de frames del barrido de control, por la misma API del radar. */
const CONTROL_LIST_TTL_MS = 45_000;
const controlListCache = new Map<string, { expiresAt: number; frames: ControlFrame[] }>();

async function fetchControlFrames(
  elevation: Elevation,
  interval: number,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<ControlFrame[]> {
  // La animación reevalúa el resumen en cada frame; sin esta caché pediríamos
  // el listado del control una vez por frame (~2 por segundo).
  const cacheKey = `${elevation}:${interval}`;
  const cached = controlListCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.frames;

  // `strict=1`: el listado del control debe ser el barrido pareja real. Si el
  // servidor aplicara su fallback, ambos lados podrían ser el mismo barrido y
  // la corroboración daría 100 % siempre.
  const response = await fetchImpl(
    `/api/radar?elevation=${elevation}&interval=${interval}&strict=1`,
    {
      signal,
      cache: 'no-store',
      credentials: 'same-origin',
    },
  );
  if (!response.ok) return [];

  const payload = (await response.json()) as { frames?: unknown };
  const list = Array.isArray(payload?.frames) ? payload.frames : [];
  const frames: ControlFrame[] = [];
  for (const item of list as { url?: unknown; time?: unknown; label?: unknown }[]) {
    // Solo URLs de nuestro proxy: evita decodificar algo que no sea del radar.
    if (typeof item?.url !== 'string' || !item.url.startsWith('/api/frame?')) continue;
    const time = Number(item.time);
    if (!Number.isFinite(time)) continue;
    frames.push({ url: item.url, time, label: typeof item.label === 'string' ? item.label : '' });
  }
  controlListCache.set(cacheKey, { expiresAt: Date.now() + CONTROL_LIST_TTL_MS, frames });
  return frames;
}

export interface CorroborateOptions {
  /** URL (proxy) del frame mostrado. */
  shownUrl: string;
  /** Bounds del barrido mostrado. */
  shownBounds: Bounds;
  /** Marca de tiempo del frame mostrado. */
  shownTime: number;
  /** Barrido mostrado: define cuál es su control (`CONTROL_ELEVATION`). */
  elevation: Elevation;
  /** Ventana del listado que ya se está viendo, en horas. */
  interval: number;
  signal?: AbortSignal;
  /** Inyectable para pruebas. */
  fetchImpl?: typeof fetch;
}

/**
 * Contrasta el frame mostrado con el del barrido pareja.
 *
 * Devuelve null ("sin control") cuando no hay con qué contrastar: producto sin
 * barrido pareja (CMP), listado vacío, frame de control a más de 10 min, o
 * fallo de red/decodificación. En esos casos el resumen mantiene su
 * comportamiento de siempre; nunca empeora por no poder corroborar.
 */
export async function corroborateFrame(options: CorroborateOptions): Promise<Corroboration | null> {
  const { elevation, shownTime, signal } = options;
  const controlElevation = CONTROL_ELEVATION[elevation];
  if (!controlElevation) return null;

  const fetchImpl = options.fetchImpl ?? fetch;
  try {
    const controlFrames = await fetchControlFrames(
      controlElevation,
      options.interval,
      fetchImpl,
      signal,
    );
    const control = pickControlFrame(controlFrames, shownTime);
    if (!control || signal?.aborted) return null;

    // El control tiene sus propios bounds: no son los del barrido mostrado.
    const controlBounds = ELEVATIONS[controlElevation].bounds;
    const [shownCells, controlCells] = await Promise.all([
      loadEchoCells(options.shownUrl, options.shownBounds, signal),
      loadEchoCells(control.url, controlBounds, signal),
    ]);
    if (shownCells.size === 0) return null;

    const corroboratedCells = countCorroboratedCells(shownCells, controlCells);
    return {
      controlElevation,
      controlElevationLabel: ELEVATIONS[controlElevation].label,
      controlFrameLabel: control.label,
      deltaMinutes: Math.abs(control.time - shownTime) / 60_000,
      shownCells: shownCells.size,
      corroboratedCells,
      corroborationPct: (corroboratedCells / shownCells.size) * 100,
    };
  } catch {
    // Sin red o PNG ilegible: preferimos el resumen de siempre antes que una
    // línea de error, porque esto es un control de calidad, no el dato.
    return null;
  }
}

/* -------------------------------------------------------- desplazamiento */

/**
 * Desplazamiento del eco entre dos análisis.
 *
 * Devuelve null cuando no hay base para afirmarlo:
 *  - algún frame no tiene eco suficiente (el centroide de 3 píxeles sueltos no
 *    es un centroide, es ruido)
 *  - las marcas de tiempo no permiten calcular horas positivas
 *  - la velocidad resultante es físicamente imposible (ver MAX_PLAUSIBLE_KMH)
 */
export function computeDisplacement(
  first: FrameAnalysis,
  last: FrameAnalysis,
  firstTime: number,
  lastTime: number,
): Displacement | null {
  if (!first.centroid || !last.centroid) return null;
  if (first.coveragePct < MIN_COVERAGE_PCT || last.coveragePct < MIN_COVERAGE_PCT) return null;

  const hours = (lastTime - firstTime) / 3_600_000;
  if (!Number.isFinite(hours) || hours <= 0) return null;

  const km = haversineKm(first.centroid, last.centroid);
  const kmh = km / hours;
  if (!Number.isFinite(kmh) || kmh > MAX_PLAUSIBLE_KMH) return null;

  const bearing = bearingDegrees(first.centroid, last.centroid);
  return {
    km,
    hours,
    kmh,
    bearing,
    direction: compassWord(bearing),
  };
}

/* ------------------------------------------------------------- redacción */

function intensityWord(dbz: number): string {
  if (dbz < 25) return 'Eco débil';
  if (dbz < 40) return 'Eco moderado';
  if (dbz < 55) return 'Eco fuerte';
  return 'Núcleo intenso';
}

function placePhrase(point: LatLon): string {
  const { zone, km } = nearestZone(point);
  if (km <= CORE_ZONE_NEAR_KM) return `sobre ${zone.name}`;
  if (km <= CORE_ZONE_KM) return `cerca de ${zone.name}`;
  const direction = compassWord(bearingDegrees({ lat: ABURRA_CENTER[0], lon: ABURRA_CENTER[1] }, point));
  return `al ${direction} de Medellín`;
}

/** Frase corta y honesta sobre el frame analizado. */
export function buildSummarySentence(input: SummaryInput): string {
  const sweep = input.elevationLabel ? `${input.elevationLabel} · ` : '';
  const prefix = `${sweep}${input.isLatest ? '' : `Frame de las ${input.label}: `}`;
  const corroboration = input.corroboration ?? null;

  if (input.current.coveragePct < MIN_COVERAGE_PCT) {
    return `${prefix}Sin precipitación detectada en el área del radar.`;
  }

  // Cero celdas corroboradas: el eco no está en el barrido pareja, así que es
  // un artefacto de este barrido. No nombramos zonas ni intensidad.
  if (corroboration && corroboration.corroborationPct === 0) {
    return (
      `${prefix}Eco no corroborado por el barrido de ${corroboration.controlElevationLabel} ` +
      '(posible artefacto del radar). No se reporta lluvia.'
    );
  }

  const anchor = input.current.core ?? input.current.centroid;
  const quality = input.current.core ? intensityWord(input.current.core.dbz) : 'Eco';
  const place = anchor ? placePhrase(anchor) : 'sobre el área del radar';

  // Corroboración baja pero no nula: la lluvia es real, pero hay que decirlo.
  const partiallyCorroborated =
    corroboration && corroboration.corroborationPct < CORROBORATION_LOW_PCT
      ? ` (eco parcialmente corroborado por el barrido de ${corroboration.controlElevationLabel})`
      : '';

  const movement = input.movement;
  const tail =
    movement && movement.kmh >= MIN_MOVEMENT_KMH
      ? `, desplazándose al ${movement.direction} a ~${Math.round(movement.kmh)} km/h.`
      : ', sin desplazamiento claro.';

  return `${prefix}${quality} ${place}${partiallyCorroborated}${tail}`;
}

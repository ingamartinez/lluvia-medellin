/**
 * Red pluviométrica de SIATA (capa `Pluviométrica`).
 *
 * El visor expone las estaciones vía el servicio interno `capa_service` de
 * `siata_nuevo` (POST, sin API key). La respuesta original pesa ~4.3 MB porque
 * cada feature trae HTML embebido; acá se parsea en servidor y se devuelve un
 * JSON compacto (~100 KB) con los acumulados y metadatos útiles.
 *
 * Frescura: las estaciones reportan cada ~5-10 min. Se usa el campo
 * `fecha_ultima_actualizacion` de cada estación (hora local de Colombia,
 * UTC-5) para validar; nunca se muestra el dato sin su edad.
 */

export const PLUVIO_LAYER_ID = 'C_00000000000000000000210';
const PLUVIO_ENDPOINT =
  'https://siata.gov.co/siata_nuevo/index.php/capa_service/consultar_capa_carga';

export const PLUVIO_FRESH_OK_MINUTES = 20;
export const PLUVIO_FRESH_DEGRADED_MINUTES = 60;

/** La capa cambia como mucho cada ~5 min; 2 min de caché evita 4.3 MB por request. */
const PLUVIO_CACHE_TTL_MS = 120_000;
/** Si falla el refresco y hay una copia previa, se sirve y se reintenta luego. */
const PLUVIO_ERROR_BACKOFF_MS = 30_000;

export type PluvioStatus = 'ok' | 'degraded' | 'stale' | 'unavailable';

export interface PluvioStation {
  code: string;
  name: string;
  municipio: string;
  vereda: string;
  lat: number;
  lon: number;
  /** Fecha local reportada por SIATA, ej. "2026-12-29 22:50:00". */
  updatedAt: string;
  /** Epoch ms de `updatedAt` (UTC-5), o null si no se pudo parsear. */
  updatedMs: number | null;
  last5m: number | null;
  last30m: number | null;
  last1h: number | null;
  last3h: number | null;
  last24h: number | null;
  last72h: number | null;
  last30d: number | null;
}

export interface PluvioSnapshot {
  source: 'siata';
  stations: PluvioStation[];
  fetchedAt: string;
  /** Fecha local de la actualización más reciente entre las estaciones. */
  latestUpdate: string | null;
  ageMinutes: number | null;
  status: PluvioStatus;
  message: string;
  latencyMs: number;
}

interface SiataAttribute {
  valor_alfanumerico?: unknown;
  valor_numerico?: unknown;
}

interface SiataFeature {
  geometry_text?: unknown;
  atributos?: {
    descripcion?: Record<string, SiataAttribute>;
    metadato?: { name?: SiataAttribute };
  };
}

/** "0.51 mm" -> 0.51; "No" / vacío -> null. */
function parseMm(raw: unknown): number | null {
  if (typeof raw !== 'string') return null;
  const match = /(-?\d+(?:[.,]\d+)?)\s*mm/i.exec(raw);
  if (!match) return null;
  const value = Number(match[1].replace(',', '.'));
  return Number.isFinite(value) ? value : null;
}

function textOf(attrs: Record<string, SiataAttribute>, key: string): string {
  const raw = attrs[key]?.valor_alfanumerico;
  return typeof raw === 'string' ? raw.trim() : '';
}

/** "2026-12-29 22:50:00" (hora Colombia, UTC-5) -> epoch ms. */
function parseColombiaTime(raw: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(raw)) return null;
  const ms = Date.parse(`${raw.replace(' ', 'T')}-05:00`);
  return Number.isFinite(ms) ? ms : null;
}

function parseFeature(feature: SiataFeature): PluvioStation | null {
  const desc = feature.atributos?.descripcion;
  if (!desc || typeof desc !== 'object') return null;

  const code = textOf(desc, 'Codigo');
  if (!code) return null;

  let lat = Number(textOf(desc, 'Latitud'));
  let lon = Number(textOf(desc, 'Longitud'));
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
    // Fallback: geometría GeoJSON "Point" con coordenadas [lon, lat].
    try {
      const geometry = JSON.parse(String(feature.geometry_text)) as {
        type?: string;
        coordinates?: unknown;
      };
      if (geometry?.type === 'Point' && Array.isArray(geometry.coordinates)) {
        lon = Number(geometry.coordinates[0]);
        lat = Number(geometry.coordinates[1]);
      }
    } catch {
      // sin coordenadas válidas: se descarta la estación
    }
  }
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;

  const updatedAt = textOf(desc, 'fecha_ultima_actualizacion');
  const updatedMs = parseColombiaTime(updatedAt);
  const name = feature.atributos?.metadato?.name?.valor_alfanumerico;

  return {
    code,
    name: typeof name === 'string' && name.trim() ? name.trim() : `Pluviómetro ${code}`,
    municipio: textOf(desc, 'Municipio'),
    vereda: textOf(desc, 'Vereda'),
    lat,
    lon,
    updatedAt,
    updatedMs,
    last5m: parseMm(desc['D_5_m']?.valor_alfanumerico),
    last30m: parseMm(desc['D_30_m']?.valor_alfanumerico),
    last1h: parseMm(desc['D_1_H']?.valor_alfanumerico),
    last3h: parseMm(desc['D_3_H']?.valor_alfanumerico),
    last24h: parseMm(desc['D_24_H']?.valor_alfanumerico),
    last72h: parseMm(desc['D_72_H']?.valor_alfanumerico),
    last30d: parseMm(desc['D_30_D']?.valor_alfanumerico),
  };
}

async function fetchStationsFromSiata(): Promise<PluvioStation[]> {
  const response = await fetch(PLUVIO_ENDPOINT, {
    method: 'POST',
    cache: 'no-store',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/x-www-form-urlencoded',
      'X-Requested-With': 'XMLHttpRequest',
    },
    body: `id_capa=${PLUVIO_LAYER_ID}`,
  });
  if (!response.ok) {
    throw new Error(`SIATA respondió ${response.status} al consultar pluviómetros.`);
  }

  const payload = (await response.json()) as { feature_vector?: unknown };
  if (!Array.isArray(payload.feature_vector)) {
    throw new Error('SIATA devolvió una capa de pluviómetros sin features.');
  }

  const stations: PluvioStation[] = [];
  for (const feature of payload.feature_vector as SiataFeature[]) {
    const station = parseFeature(feature);
    if (station) stations.push(station);
  }
  return stations;
}

interface PluvioCacheEntry {
  expiresAt: number;
  stations: PluvioStation[];
  fetchedAt: string;
}

let cache: PluvioCacheEntry | null = null;

function classify(ageMinutes: number | null, count: number): { status: PluvioStatus; message: string } {
  if (count === 0 || ageMinutes === null) {
    return { status: 'unavailable', message: 'SIATA no devolvió estaciones pluviométricas.' };
  }
  if (ageMinutes <= PLUVIO_FRESH_OK_MINUTES) {
    return {
      status: 'ok',
      message: `Pluviómetros al día: ${count} estaciones, última actualización hace ${Math.round(ageMinutes)} min.`,
    };
  }
  if (ageMinutes <= PLUVIO_FRESH_DEGRADED_MINUTES) {
    return {
      status: 'degraded',
      message: `Pluviómetros con retraso: última actualización hace ${Math.round(ageMinutes)} min.`,
    };
  }
  return {
    status: 'stale',
    message: `Pluviómetros congelados: la última actualización tiene ${Math.round(ageMinutes)} min.`,
  };
}

export async function fetchPluvioSnapshot(options: {
  signal?: AbortSignal;
} = {}): Promise<PluvioSnapshot> {
  const started = performance.now();
  const now = Date.now();

  let entry = cache;
  if (!entry || entry.expiresAt <= now) {
    try {
      const stations = await fetchStationsFromSiata();
      entry = {
        expiresAt: now + PLUVIO_CACHE_TTL_MS,
        stations,
        fetchedAt: new Date(now).toISOString(),
      };
      cache = entry;
    } catch (error) {
      if (cache) {
        // Servir la última copia conocida y espaciar reintentos.
        entry = { ...cache, expiresAt: now + PLUVIO_ERROR_BACKOFF_MS };
      } else {
        const detail = error instanceof Error ? error.message : 'error desconocido';
        return {
          source: 'siata',
          stations: [],
          fetchedAt: new Date(now).toISOString(),
          latestUpdate: null,
          ageMinutes: null,
          status: 'unavailable',
          message: `No se pudo consultar la red de pluviómetros: ${detail}`,
          latencyMs: Math.round(performance.now() - started),
        };
      }
    }
  }

  const stations = entry?.stations ?? [];
  let latestMs: number | null = null;
  let latestUpdate: string | null = null;
  for (const station of stations) {
    if (station.updatedMs === null) continue;
    if (latestMs === null || station.updatedMs > latestMs) {
      latestMs = station.updatedMs;
      latestUpdate = station.updatedAt;
    }
  }
  const ageMinutes = latestMs === null ? null : (now - latestMs) / 60_000;
  const { status, message } = classify(ageMinutes, stations.length);

  return {
    source: 'siata',
    stations,
    fetchedAt: entry?.fetchedAt ?? new Date(now).toISOString(),
    latestUpdate,
    ageMinutes,
    status,
    message,
    latencyMs: Math.round(performance.now() - started),
  };
}

/**
 * Escala de reflectividad del radar de SIATA.
 *
 * Los colores NO son inventados: fueron muestreados de los PNG reales del
 * radar (análisis de tono sobre varios frames). La rampa va de azul (eco
 * débil) a rojo (núcleo intenso).
 *
 * ADVERTENCIA: SIATA no publica los umbrales exactos de su paleta, así que
 * los dBZ son APROXIMADOS. Todo lo que se derive de aquí (leyenda, proxy de
 * intensidad del resumen textual) hereda esa imprecisión y por eso se
 * rotula como "aproximado" en la UI.
 */

// ORDEN: de menor a mayor reflectividad. Colores muestreados de los PNG
// de SIATA (no inventados). Los valores en dBZ son APROXIMADOS: SIATA no
// publica sus umbrales exactos.
export const REFLECTIVITY_STOPS = [
  { dbz: 10, color: '#4341c0' },
  { dbz: 15, color: '#3957be' },
  { dbz: 20, color: '#3782ba' },
  { dbz: 25, color: '#4892aa' },
  { dbz: 30, color: '#5fc5cb' },
  { dbz: 35, color: '#47b336' },
  { dbz: 40, color: '#86e543' },
  { dbz: 45, color: '#caf14d' },
  { dbz: 50, color: '#e7f652' },
  { dbz: 55, color: '#f9c62e' },
  { dbz: 60, color: '#f89812' },
  { dbz: 65, color: '#f6720f' },
  { dbz: 70, color: '#e61f07' },
] as const;

/** Extremos de la rampa, usados para normalizar posiciones. */
export const MIN_DBZ = REFLECTIVITY_STOPS[0].dbz;
export const MAX_DBZ = REFLECTIVITY_STOPS[REFLECTIVITY_STOPS.length - 1].dbz;

/** Marcas de la leyenda: los extremos y cada 20 dBZ. */
export const LEGEND_TICK_DBZ = [10, 30, 50, 70] as const;

export interface Rgb {
  r: number;
  g: number;
  b: number;
}

export function hexToRgb(hex: string): Rgb {
  const clean = hex.replace('#', '');
  return {
    r: Number.parseInt(clean.slice(0, 2), 16),
    g: Number.parseInt(clean.slice(2, 4), 16),
    b: Number.parseInt(clean.slice(4, 6), 16),
  };
}

const STOP_RGB: readonly Rgb[] = REFLECTIVITY_STOPS.map((stop) => hexToRgb(stop.color));

/** Posición (0-100) de un dBZ dentro de la rampa. */
export function dbzToPercent(dbz: number): number {
  const span = MAX_DBZ - MIN_DBZ;
  if (span <= 0) return 0;
  return ((dbz - MIN_DBZ) / span) * 100;
}

/**
 * Proxy de intensidad: índice del stop de `REFLECTIVITY_STOPS` más cercano en
 * RGB. Los dBZ de SIATA no son legibles desde el PNG, pero el orden de la
 * rampa sí lo es y basta para decir "débil" vs "intenso".
 */
export function nearestStopIndex(r: number, g: number, b: number): number {
  let best = 0;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (let index = 0; index < STOP_RGB.length; index += 1) {
    const stop = STOP_RGB[index];
    const dr = stop.r - r;
    const dg = stop.g - g;
    const db = stop.b - b;
    const distance = dr * dr + dg * dg + db * db;
    if (distance < bestDistance) {
      bestDistance = distance;
      best = index;
    }
  }
  return best;
}

export function stopDbz(index: number): number {
  const clamped = Math.min(Math.max(index, 0), REFLECTIVITY_STOPS.length - 1);
  return REFLECTIVITY_STOPS[clamped].dbz;
}

/** Gradiente CSS derivado de los stops (nunca hardcodeado aparte). */
export const REFLECTIVITY_GRADIENT = `linear-gradient(90deg, ${REFLECTIVITY_STOPS.map(
  (stop) => `${stop.color} ${dbzToPercent(stop.dbz).toFixed(2)}%`,
).join(', ')})`;

export interface LegendTick {
  dbz: number;
  leftPct: number;
  /** Anclaje horizontal para que las marcas de los extremos no se corten. */
  align: 'start' | 'center' | 'end';
  /** Las marcas intermedias se ocultan en pantallas angostas. */
  minor: boolean;
}

export const REFLECTIVITY_TICKS: readonly LegendTick[] = LEGEND_TICK_DBZ.map((dbz) => {
  const leftPct = dbzToPercent(dbz);
  return {
    dbz,
    leftPct,
    align: leftPct <= 2 ? 'start' : leftPct >= 98 ? 'end' : 'center',
    minor: dbz !== LEGEND_TICK_DBZ[0] && dbz !== LEGEND_TICK_DBZ[LEGEND_TICK_DBZ.length - 1] &&
      dbz !== LEGEND_TICK_DBZ[Math.floor(LEGEND_TICK_DBZ.length / 2)],
  };
});

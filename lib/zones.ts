/**
 * Zonas nombradas del área del radar y geometría básica.
 *
 * La lista es CERRADA a propósito: el resumen textual solo puede nombrar
 * sitios de aquí. Si un eco cae en un municipio que no está en la lista
 * preferimos decir la dirección ("al norte de Medellín") antes que inventar
 * un nombre o deducirlo mal a partir de un punto de radar con ~400 m/px.
 */

export interface LatLon {
  lat: number;
  lon: number;
}

export interface Zone extends LatLon {
  name: string;
}

export const ZONES: readonly Zone[] = [
  { name: 'Medellín centro', lat: 6.2442, lon: -75.5812 },
  { name: 'Bello', lat: 6.3373, lon: -75.5578 },
  { name: 'Itagüí', lat: 6.1846, lon: -75.5991 },
  { name: 'Envigado', lat: 6.1759, lon: -75.5876 },
  { name: 'Sabaneta', lat: 6.1515, lon: -75.6167 },
  { name: 'Caldas', lat: 6.09, lon: -75.635 },
  { name: 'La Estrella', lat: 6.1575, lon: -75.643 },
  { name: 'Copacabana', lat: 6.3464, lon: -75.5089 },
  { name: 'Girardota', lat: 6.3778, lon: -75.4467 },
  { name: 'Barbosa', lat: 6.4378, lon: -75.3317 },
  { name: 'Rionegro', lat: 6.1553, lon: -75.374 },
  { name: 'Guarne', lat: 6.2833, lon: -75.4439 },
  { name: 'Santa Fe de Antioquia', lat: 6.556, lon: -75.827 },
  { name: 'Yarumal', lat: 6.9636, lon: -75.4172 },
  { name: 'Cisneros', lat: 6.5383, lon: -75.0825 },
  { name: 'Sonsón', lat: 5.7153, lon: -75.3106 },
  { name: 'Urrao', lat: 6.3167, lon: -76.1333 },
  { name: 'Quibdó', lat: 5.6947, lon: -76.6611 },
  { name: 'Andes', lat: 5.6564, lon: -75.8789 },
  { name: 'Puerto Berrío', lat: 6.4917, lon: -74.4033 },
];

/** Radio medio terrestre en km (mismo orden que usa haversine). */
const EARTH_RADIUS_KM = 6371.0088;

function toRadians(degrees: number): number {
  return (degrees * Math.PI) / 180;
}

function toDegrees(radians: number): number {
  return (radians * 180) / Math.PI;
}

/** Distancia haversine en km. */
export function haversineKm(a: LatLon, b: LatLon): number {
  const dLat = toRadians(b.lat - a.lat);
  const dLon = toRadians(b.lon - a.lon);
  const lat1 = toRadians(a.lat);
  const lat2 = toRadians(b.lat);
  const h =
    Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Rumbo inicial (0-360, 0 = norte) desde `from` hacia `to`. */
export function bearingDegrees(from: LatLon, to: LatLon): number {
  const lat1 = toRadians(from.lat);
  const lat2 = toRadians(to.lat);
  const dLon = toRadians(to.lon - from.lon);
  const y = Math.sin(dLon) * Math.cos(lat2);
  const x = Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLon);
  return (toDegrees(Math.atan2(y, x)) + 360) % 360;
}

const COMPASS_WORDS = [
  'norte',
  'noreste',
  'este',
  'sureste',
  'sur',
  'suroeste',
  'oeste',
  'noroeste',
] as const;

export type CompassWord = (typeof COMPASS_WORDS)[number];

/** Palabra cardinal en español para un rumbo. */
export function compassWord(bearing: number): CompassWord {
  const normalized = ((bearing % 360) + 360) % 360;
  const index = Math.round(normalized / 45) % COMPASS_WORDS.length;
  return COMPASS_WORDS[index];
}

export interface NearestZone {
  zone: Zone;
  km: number;
}

/** Zona nombrada más cercana (la lista siempre tiene elementos). */
export function nearestZone(point: LatLon): NearestZone {
  let best = ZONES[0];
  let bestKm = haversineKm(point, best);
  for (let index = 1; index < ZONES.length; index += 1) {
    const km = haversineKm(point, ZONES[index]);
    if (km < bestKm) {
      bestKm = km;
      best = ZONES[index];
    }
  }
  return { zone: best, km: bestKm };
}

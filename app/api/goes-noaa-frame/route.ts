import { buildNoaaGoesWmsUrl, isValidNoaaGoesTime } from '@/lib/noaa';

/**
 * Proxy de las imágenes del respaldo NOAA GOES-19 (NASA GIBS WMS).
 *
 * Solo se acepta una marca de tiempo ISO estricta (`?t=YYYY-MM-DDTHH:MM:SSZ`):
 * la URL upstream es siempre el WMS fijo de GIBS con el bbox fijo de Colombia,
 * así que no hay SSRF posible. Cada `t` es inmutable, de ahí el caché largo.
 */
export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const time = searchParams.get('t');

  if (!time || !isValidNoaaGoesTime(time)) {
    return new Response('Marca de tiempo inválida', { status: 400 });
  }

  let upstream: Response;
  try {
    upstream = await fetch(buildNoaaGoesWmsUrl(time), { cache: 'no-store' });
  } catch {
    return new Response('No se pudo contactar NOAA GIBS', { status: 502 });
  }

  if (!upstream.ok || !upstream.body) {
    return new Response(`NOAA GIBS respondió ${upstream.status}`, { status: 502 });
  }

  const contentType = upstream.headers.get('Content-Type') ?? '';
  if (!contentType.startsWith('image/')) {
    return new Response('NOAA GIBS no devolvió una imagen', { status: 502 });
  }

  return new Response(upstream.body, {
    status: 200,
    headers: {
      'Content-Type': contentType,
      'Cache-Control': 'public, max-age=86400, immutable',
      'X-Goes-Frame': `noaa-gibs/${time}`,
    },
  });
}

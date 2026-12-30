import { GOES_DATA_BASE, GOES_FRAME_PATH } from '@/lib/siata';

/**
 * Proxy de las imágenes del satélite GOES-16 de SIATA.
 *
 * Mismos motivos que `/api/frame`: mismo origen, caché controlada y
 * validación estricta de la ruta. Sin la lista blanca este endpoint sería un
 * SSRF abierto, así que cualquier `u` que no matchee el patrón exacto de
 * `GOES_Operacional/{Region}/{Banda}/{YYYYMM}/{archivo}.png` se rechaza.
 */

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const target = searchParams.get('u');

  if (!target || !GOES_FRAME_PATH.test(target)) {
    return new Response('Ruta de frame inválida', { status: 400 });
  }

  let upstream: Response;
  try {
    upstream = await fetch(`${GOES_DATA_BASE}${target}`, {
      cache: 'no-store',
    });
  } catch {
    return new Response('No se pudo contactar SIATA', { status: 502 });
  }

  if (!upstream.ok || !upstream.body) {
    return new Response(`SIATA respondió ${upstream.status}`, { status: 502 });
  }

  return new Response(upstream.body, {
    status: 200,
    headers: {
      'Content-Type': upstream.headers.get('Content-Type') ?? 'image/png',
      'Cache-Control': 'public, max-age=86400, immutable',
      // La frescura real la expone /api/goes; esto ayuda a depurar.
      'X-Goes-Frame': target,
      'X-Upstream-Last-Modified': upstream.headers.get('Last-Modified') ?? 'desconocido',
    },
  });
}

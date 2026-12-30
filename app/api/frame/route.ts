import { SIATA_DATA_BASE } from '@/lib/siata';

/**
 * Proxy de los PNG de radar.
 *
 * Motivos para no enlazar las imágenes directo:
 *  - mismo origen: evita depender de headers de referer/hotlink de SIATA
 *  - caché controlada por nosotros
 *  - validación estricta de la ruta: sin esto el endpoint es un SSRF abierto
 */

const ALLOWED_PATH = /^radar\/[A-Za-z0-9]+\/\d{8}\/\d{12}\.png$/;

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const target = searchParams.get('u');

  if (!target || !ALLOWED_PATH.test(target)) {
    return new Response('Ruta de frame inválida', { status: 400 });
  }

  let upstream: Response;
  try {
    upstream = await fetch(`${SIATA_DATA_BASE}${target}`, {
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
      // La frescura real la expone /api/radar; esto ayuda a depurar.
      'X-Radar-Frame': target,
      'X-Upstream-Last-Modified': upstream.headers.get('Last-Modified') ?? 'desconocido',
    },
  });
}

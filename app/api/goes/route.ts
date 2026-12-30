import { NextResponse } from 'next/server';
import { fetchGoesSnapshot } from '@/lib/siata';
import { fetchNoaaGoesSnapshot } from '@/lib/noaa';

/**
 * Listado de frames del satélite (IR, Colombia).
 *
 * Fuente primaria: GOES-16 de SIATA. Si SIATA no entrega imágenes o las que
 * tiene están congeladas, se cae al respaldo NOAA GOES-19 vía NASA GIBS (mismo
 * bbox y misma forma de snapshot, así que la UI no cambia).
 *
 * Sin `export const dynamic`: con `cacheComponents` esa opción rompe el build.
 * El handler es dinámico por naturaleza (lee `request.url`), así que se
 * renderiza por request sin declararlo.
 */
export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const interval = searchParams.get('interval');
  // `?provider=noaa`: fuerza el respaldo, útil para probar el camino de
  // contingencia sin esperar a que SIATA falle.
  const forcedNoaa = searchParams.get('provider') === 'noaa';

  const siata = await fetchGoesSnapshot({ interval });
  let snapshot = siata;

  if (forcedNoaa || siata.frames.length === 0 || siata.status === 'stale') {
    const noaa = await fetchNoaaGoesSnapshot({ interval });
    const useNoaa =
      noaa.frames.length > 0 &&
      (forcedNoaa || siata.frames.length === 0 || noaa.status !== 'stale');
    if (useNoaa) {
      snapshot = {
        ...noaa,
        message: forcedNoaa ? noaa.message : `${siata.message} ${noaa.message}`,
      };
    }
  }

  return NextResponse.json(snapshot, {
    headers: {
      // La cadencia del satélite es 10 min: un caché corto en el borde alcanza.
      'Cache-Control': 'public, max-age=0, s-maxage=45, stale-while-revalidate=30',
    },
  });
}

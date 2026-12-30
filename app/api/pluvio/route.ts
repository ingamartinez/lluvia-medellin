import { NextResponse } from 'next/server';
import { fetchPluvioSnapshot } from '@/lib/pluvio';

/** Red pluviométrica de SIATA, compacta y validada por frescura. */
export async function GET() {
  const snapshot = await fetchPluvioSnapshot();
  return NextResponse.json(snapshot, {
    headers: {
      // Las estaciones reportan cada ~5-10 min; el proceso ya cachea 2 min.
      'Cache-Control': 'public, max-age=0, s-maxage=120, stale-while-revalidate=60',
    },
  });
}

import { NextResponse } from 'next/server';
import { fetchRadarSnapshot } from '@/lib/siata';

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);

  const snapshot = await fetchRadarSnapshot({
    elevation: searchParams.get('elevation'),
    interval: searchParams.get('interval'),
    // `strict=1`: devuelve la elevación pedida tal cual, sin fallback. Lo usa
    // la corroboración entre barridos para no comparar un barrido consigo mismo.
    fallback: searchParams.get('strict') !== '1',
  });

  return NextResponse.json(snapshot, {
    headers: {
      // Cache corto en el borde: el radar solo cambia cada ~5 min.
      'Cache-Control': 'public, max-age=0, s-maxage=45, stale-while-revalidate=30',
    },
  });
}

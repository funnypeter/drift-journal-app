import { NextRequest, NextResponse } from 'next/server'
import { requireFeedToken } from '@/lib/feedAuth'
import { cachedJson } from '@/lib/feedCache'
import { searchPlaces } from '@/lib/places'

// GET /api/feed/places?q=north bend wa   or   ?q=98045
// → [{label: "North Bend, WA", lat, lng}] (up to 8). Mapbox forward geocoding,
// Nominatim fallback. Cached 1 day. Auth: Authorization: Bearer <FEED_TOKEN>.

const CACHE_SECONDS = 86400

export async function GET(req: NextRequest) {
  const denied = await requireFeedToken(req)
  if (denied) return denied

  const { searchParams, origin } = new URL(req.url)
  const q = (searchParams.get('q') || '').trim().replace(/\s+/g, ' ').slice(0, 100)
  if (q.length < 2) {
    return NextResponse.json(
      { error: 'Bad request', message: 'q must be at least 2 characters' },
      { status: 400, headers: { 'Cache-Control': 'no-store' } },
    )
  }
  const key = `${origin}/api/feed/places?q=${encodeURIComponent(q.toLowerCase())}`
  try {
    return await cachedJson(key, CACHE_SECONDS, () => searchPlaces(q, 8))
  } catch (e: any) {
    return NextResponse.json(
      { error: 'Bad gateway', message: e?.message || 'Geocoding failed' },
      { status: 502, headers: { 'Cache-Control': 'no-store' } },
    )
  }
}

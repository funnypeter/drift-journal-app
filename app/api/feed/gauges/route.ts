import { NextRequest, NextResponse } from 'next/server'
import { requireFeedToken } from '@/lib/feedAuth'
import { cachedJson } from '@/lib/feedCache'
import { searchGauges } from '@/lib/usgs'

// GET /api/feed/gauges?q=snoqualmie   or   ?lat=47.49&lng=-121.78
// → [{site, name, lat, lng, has_flow, has_level}] (up to 20): active USGS
// stream gauges with 00060 and/or 00065. Name search ranks the hardcoded
// USGS_GAUGES table first; lat/lng sorts nearest first. Cached 1 hour.
// Auth: Authorization: Bearer <FEED_TOKEN>.

const CACHE_SECONDS = 3600
const bad = (message: string) =>
  NextResponse.json({ error: 'Bad request', message }, { status: 400, headers: { 'Cache-Control': 'no-store' } })

export async function GET(req: NextRequest) {
  const denied = await requireFeedToken(req)
  if (denied) return denied

  const { searchParams, origin } = new URL(req.url)
  const q = (searchParams.get('q') || '').trim().replace(/\s+/g, ' ').slice(0, 100)
  const latS = searchParams.get('lat'), lngS = searchParams.get('lng')
  let lat: number | undefined, lng: number | undefined
  if (latS != null || lngS != null) {
    lat = Number(latS); lng = Number(lngS)
    if (latS == null || lngS == null || !isFinite(lat) || !isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
      return bad('lat and lng must both be numbers')
    }
    lat = Math.round(lat * 1e4) / 1e4
    lng = Math.round(lng * 1e4) / 1e4
  }
  if (q.length < 2 && lat == null) return bad('pass q (at least 2 characters) or lat & lng')

  const key = `${origin}/api/feed/gauges?q=${encodeURIComponent(q.toLowerCase())}&lat=${lat ?? ''}&lng=${lng ?? ''}`
  try {
    return await cachedJson(key, CACHE_SECONDS, () => searchGauges({ q, lat, lng, limit: 20 }))
  } catch (e: any) {
    return NextResponse.json(
      { error: 'Bad gateway', message: e?.message || 'USGS request failed' },
      { status: 502, headers: { 'Cache-Control': 'no-store' } },
    )
  }
}

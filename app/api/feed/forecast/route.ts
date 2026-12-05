import { NextRequest, NextResponse } from 'next/server'
import { requireFeedToken } from '@/lib/feedAuth'
import { fetchForecast } from '@/lib/forecast'

// GET /api/feed/forecast?lat=47.4957&lng=-121.7868
// 7-day forecast + current temperature for any point (Screens' River & Weather
// app; the point is the user's chosen place, not a river). NWS for US points,
// Open-Meteo elsewhere or when NWS fails. Auth: Authorization: Bearer <FEED_TOKEN>.
// Cached 15 min in the Workers Cache API per lat/lng rounded to 2 decimals (~1 km).

const CACHE_SECONDS = 900

const json = (body: unknown, status: number) =>
  NextResponse.json(body, { status, headers: { 'Cache-Control': 'no-store' } })

function edgeCache(): Cache | null {
  try {
    return (globalThis as any).caches?.default ?? null
  } catch {
    return null
  }
}

function parseCoord(v: string | null, max: number): number | null {
  if (v == null || v.trim() === '') return null
  const n = Number(v)
  return Number.isFinite(n) && Math.abs(n) <= max ? n : null
}

export async function GET(req: NextRequest) {
  const denied = await requireFeedToken(req)
  if (denied) return denied

  const { searchParams, origin } = new URL(req.url)
  const latIn = parseCoord(searchParams.get('lat'), 90)
  const lngIn = parseCoord(searchParams.get('lng'), 180)
  if (latIn == null || lngIn == null) {
    return json({ error: 'Bad request', message: 'lat and lng must be decimal degrees, e.g. lat=47.4957&lng=-121.7868' }, 400)
  }
  // Round for the cache key and the upstream calls so nearby requests share one entry.
  const lat = Math.round(latIn * 100) / 100
  const lng = Math.round(lngIn * 100) / 100

  const cacheKey = new Request(`${origin}/api/feed/forecast?lat=${lat.toFixed(2)}&lng=${lng.toFixed(2)}`, { method: 'GET' })
  const cache = edgeCache()
  if (cache) {
    try {
      const hit = await cache.match(cacheKey)
      if (hit) {
        const res = new Response(hit.body, hit)
        res.headers.set('Cache-Control', `private, max-age=${CACHE_SECONDS}`)
        res.headers.set('X-Feed-Cache', 'HIT')
        return res
      }
    } catch { /* cache unavailable (local dev) — fetch live */ }
  }

  let body
  try {
    body = await fetchForecast(lat, lng)
  } catch (e: any) {
    return json({ error: 'Bad gateway', message: e?.message || 'Forecast request failed' }, 502)
  }

  const res = NextResponse.json(body, {
    headers: { 'Cache-Control': `private, max-age=${CACHE_SECONDS}`, 'X-Feed-Cache': 'MISS' },
  })
  if (cache) {
    try {
      const toStore = new Response(JSON.stringify(body), {
        headers: { 'Content-Type': 'application/json', 'Cache-Control': `public, max-age=${CACHE_SECONDS}` },
      })
      await cache.put(cacheKey, toStore)
    } catch { /* ignore cache write failures */ }
  }
  return res
}

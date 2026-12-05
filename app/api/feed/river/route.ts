import { NextRequest, NextResponse } from 'next/server'
import { requireFeedToken } from '@/lib/feedAuth'
import { fetchRiverSeries, UsgsNotFoundError } from '@/lib/usgs'

// GET /api/feed/river?site=12141300&days=7
// Read-only USGS river time series for other apps (screens.pmansour.com).
// Auth: Authorization: Bearer <FEED_TOKEN>. Responses are cached 10 min in the
// Workers Cache API, keyed on site + days (never on the token).

const CACHE_SECONDS = 600
const MAX_DAYS = 30

const json = (body: unknown, status: number) =>
  NextResponse.json(body, { status, headers: { 'Cache-Control': 'no-store' } })

function edgeCache(): Cache | null {
  try {
    return (globalThis as any).caches?.default ?? null
  } catch {
    return null
  }
}

export async function GET(req: NextRequest) {
  const denied = await requireFeedToken(req)
  if (denied) return denied

  const { searchParams, origin } = new URL(req.url)
  const site = (searchParams.get('site') || '').trim()
  if (!/^\d{8,15}$/.test(site)) {
    return json({ error: 'Bad request', message: 'site must be a USGS site number, e.g. 12141300' }, 400)
  }
  const daysParam = searchParams.get('days')
  const days = daysParam == null ? 7 : Number(daysParam)
  if (!Number.isInteger(days) || days < 1 || days > MAX_DAYS) {
    return json({ error: 'Bad request', message: `days must be an integer 1–${MAX_DAYS}` }, 400)
  }

  // Normalised cache key: no auth header, no stray params.
  const cacheKey = new Request(`${origin}/api/feed/river?site=${site}&days=${days}`, { method: 'GET' })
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

  let series
  try {
    series = await fetchRiverSeries(site, days)
  } catch (e: any) {
    if (e instanceof UsgsNotFoundError) return json({ error: 'Not found', message: e.message }, 404)
    return json({ error: 'Bad gateway', message: e?.message || 'USGS request failed' }, 502)
  }

  const latest =
    [...series.points].reverse().find(p => p.flow != null || p.level != null) ?? null
  const body = {
    site: series.site,
    name: series.name,
    lat: series.lat,
    lng: series.lng,
    unit_flow: 'cfs',
    unit_level: 'ft',
    points: series.points,
    latest,
    fetched_at: new Date().toISOString(),
    source: series.source,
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

// Small Workers Cache API helper for /api/feed/* JSON responses. The cache key
// is a normalised URL built by the route (never includes the auth header).

function edgeCache(): Cache | null {
  try {
    return (globalThis as any).caches?.default ?? null
  } catch {
    return null
  }
}

export async function cachedJson(
  keyUrl: string,
  ttlSeconds: number,
  produce: () => Promise<unknown>,
): Promise<Response> {
  const key = new Request(keyUrl, { method: 'GET' })
  const cache = edgeCache()
  if (cache) {
    try {
      const hit = await cache.match(key)
      if (hit) {
        const res = new Response(hit.body, hit)
        res.headers.set('Cache-Control', `private, max-age=${ttlSeconds}`)
        res.headers.set('X-Feed-Cache', 'HIT')
        return res
      }
    } catch { /* cache unavailable (local dev) */ }
  }
  const body = JSON.stringify(await produce())
  if (cache) {
    try {
      await cache.put(key, new Response(body, {
        headers: { 'Content-Type': 'application/json', 'Cache-Control': `public, max-age=${ttlSeconds}` },
      }))
    } catch { /* ignore */ }
  }
  return new Response(body, {
    headers: { 'Content-Type': 'application/json', 'Cache-Control': `private, max-age=${ttlSeconds}`, 'X-Feed-Cache': 'MISS' },
  })
}

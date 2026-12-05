// Forward geocoding for /api/feed/places (place pickers in other apps).
// Mapbox first (same public token the app's maps and resolve-location use),
// Nominatim as fallback when there's no token or Mapbox fails/finds nothing.

export interface PlaceHit { label: string; lat: number; lng: number }

const round = (n: number) => Math.round(n * 1e5) / 1e5

/** "US-WA" → "WA"; other countries keep the region's name. */
function regionPart(code: string | undefined, name: string | undefined): string | undefined {
  if (code && /^US-[A-Z]{2}$/i.test(code)) return code.slice(3).toUpperCase()
  return name || undefined
}

function dedupe(hits: PlaceHit[], limit: number): PlaceHit[] {
  const seen = new Set<string>()
  return hits.filter(h => {
    const k = h.label.toLowerCase()
    if (seen.has(k)) return false
    seen.add(k)
    return true
  }).slice(0, limit)
}

async function mapboxPlaces(q: string, limit: number): Promise<PlaceHit[] | null> {
  const token = process.env.NEXT_PUBLIC_MAPBOX_TOKEN
  if (!token) return null
  const url = `https://api.mapbox.com/geocoding/v5/mapbox.places/${encodeURIComponent(q)}.json` +
    `?access_token=${token}&types=postcode,place,locality,neighborhood,district,region,poi&limit=${Math.min(limit, 10)}&autocomplete=true`
  const resp = await fetch(url, { signal: AbortSignal.timeout(8000) })
  if (!resp.ok) throw new Error(`mapbox ${resp.status}`)
  const data: any = await resp.json()
  const hits: PlaceHit[] = []
  for (const f of data?.features || []) {
    const ctx: any[] = f.context || []
    const find = (p: string) => ctx.find(c => String(c.id).startsWith(`${p}.`))
    const type: string = f.place_type?.[0] || ''
    const region = type === 'region' ? undefined : find('region')
    const country = find('country')
    // A postcode reads better as its town: "98045" → "North Bend, WA".
    const placeName = type === 'postcode' ? (find('place')?.text || find('locality')?.text || f.text) : f.text
    const regionLabel = regionPart(region?.short_code, region?.text)
    const parts = [placeName, regionLabel]
    if (country && String(country.short_code).toLowerCase() !== 'us') parts.push(country.text)
    const [lng, lat] = f.center || []
    if (typeof lat !== 'number' || typeof lng !== 'number') continue
    hits.push({ label: parts.filter(Boolean).join(', '), lat: round(lat), lng: round(lng) })
  }
  return hits
}

async function nominatimPlaces(q: string, limit: number): Promise<PlaceHit[]> {
  const url = `https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(q)}&format=json&limit=${limit}&addressdetails=1`
  const resp = await fetch(url, {
    headers: { 'User-Agent': 'DriftJournal/2.0 (feed/places; driftjournal.pmansour.com)' },
    signal: AbortSignal.timeout(8000),
  })
  if (!resp.ok) throw new Error(`nominatim ${resp.status}`)
  const data: any[] = await resp.json()
  return data.map(p => {
    const a = p.address || {}
    const town = a.city || a.town || a.village || a.hamlet || a.municipality || a.county || p.name
    const parts = [town, regionPart(a['ISO3166-2-lvl4'], a.state)]
    if (a.country_code && a.country_code !== 'us') parts.push(a.country)
    return { label: parts.filter(Boolean).join(', '), lat: round(parseFloat(p.lat)), lng: round(parseFloat(p.lon)) }
  }).filter(h => h.label && isFinite(h.lat) && isFinite(h.lng))
}

export async function searchPlaces(q: string, limit = 8): Promise<PlaceHit[]> {
  let mapboxError: unknown = null
  try {
    const hits = await mapboxPlaces(q, limit)
    if (hits && hits.length) return dedupe(hits, limit)
  } catch (e) {
    mapboxError = e
    console.warn('[places] mapbox failed:', e)
  }
  try {
    return dedupe(await nominatimPlaces(q, limit), limit)
  } catch (e) {
    if (mapboxError) throw new Error(`geocoders unavailable (${String(mapboxError)}; ${String(e)})`)
    throw e
  }
}

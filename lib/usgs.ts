// Shared USGS helpers: used by /api/conditions (trip conditions) and
// /api/feed/river (server-to-server time series for other apps).

// USGS gauge lookup table (river name → site id)
export const USGS_GAUGES: Record<string, string> = {
  'Middle Fork Snoqualmie River': '12141300',
  'Snoqualmie River': '12149000',
  'Skykomish River': '12134500',
  'Yakima River': '12499000',
  'Cedar River': '12115000',
  'Sammamish River': '12125000',
  'Green River': '12106700',
  'Methow River': '12449950',
  'Skagit River': '12194000',
  'Madison River': '06043500',
  'Gallatin River': '06043000',
  'Yellowstone River': '06191500',
  'Snake River': '13037500',
  'Silver Creek': '13150800',
  'Salmon River': '13302500',
  'Deschutes River': '14076500',
  'Rogue River': '14358000',
  'Beaverkill River': '01421000',
  'Battenkill River': '01362500',
  'South Platte River': '09080000',
}

/** USGS uses -999999 (string or number) as "no data". */
export function usgsNumber(val: unknown): number | null {
  if (val == null || val === '') return null
  const n = typeof val === 'number' ? val : parseFloat(String(val))
  if (!isFinite(n) || n <= -999999) return null
  return n
}

export async function findNearestGauge(lat: number, lng: number): Promise<string | null> {
  try {
    const url = `https://waterservices.usgs.gov/nwis/site/?format=rdb&bBox=${(lng-0.5).toFixed(2)},${(lat-0.5).toFixed(2)},${(lng+0.5).toFixed(2)},${(lat+0.5).toFixed(2)}&parameterCd=00060&siteType=ST&siteStatus=active`
    const resp = await fetch(url, { signal: AbortSignal.timeout(10000) })
    if (!resp.ok) return null
    const text = await resp.text()
    const lines = text.split('\n').filter(l => /^\d/.test(l))
    if (!lines.length) return null
    let best: string | null = null, bestDist = Infinity
    for (const line of lines) {
      const cols = line.split('\t')
      if (cols.length < 6) continue
      const slat = parseFloat(cols[4]), slng = parseFloat(cols[5])
      if (!slat || !slng) continue
      const dist = Math.sqrt((slat-lat)**2 + (slng-lng)**2)
      if (dist < bestDist) { bestDist = dist; best = cols[1] }
    }
    return best
  } catch { return null }
}

// ─── River time series (flow 00060 cfs, gauge height 00065 ft) ───────────────

export interface RiverPoint { t: string; flow: number | null; level: number | null }
export interface RiverSeries {
  site: string
  name: string | null
  lat: number | null
  lng: number | null
  points: RiverPoint[]
  source: 'waterservices' | 'waterdata'
}

/** The site doesn't exist (or has no flow/level data at all). */
export class UsgsNotFoundError extends Error {}
/** Both USGS endpoints failed. */
export class UsgsUpstreamError extends Error {}

type Acc = Map<string, RiverPoint>

function addValue(acc: Acc, time: string, code: string, raw: unknown) {
  const v = usgsNumber(raw)
  if (v == null) return
  const d = new Date(time)
  if (isNaN(d.getTime())) return
  const t = d.toISOString()
  let p = acc.get(t)
  if (!p) { p = { t, flow: null, level: null }; acc.set(t, p) }
  if (code === '00060') p.flow = v
  else if (code === '00065') p.level = v
}

const sortPoints = (acc: Acc) => [...acc.values()].sort((a, b) => (a.t < b.t ? -1 : a.t > b.t ? 1 : 0))

/** Legacy NWIS instantaneous values. Returns null when USGS knows no such series. */
async function fetchLegacyIV(site: string, days: number): Promise<RiverSeries | null> {
  const url = `https://waterservices.usgs.gov/nwis/iv/?format=json&sites=${site}&parameterCd=00060,00065&period=P${days}D`
  const resp = await fetch(url, { signal: AbortSignal.timeout(15000) })
  // NWIS answers 404 / 400 for some unknown or malformed sites.
  if (resp.status === 404) return null
  if (!resp.ok) throw new Error(`waterservices.usgs.gov ${resp.status}`)
  const data: any = await resp.json()
  const series: any[] = data?.value?.timeSeries || []
  if (!series.length) return null
  const acc: Acc = new Map()
  let name: string | null = null, lat: number | null = null, lng: number | null = null
  for (const s of series) {
    const code = s?.variable?.variableCode?.[0]?.value
    const info = s?.sourceInfo
    if (info && name == null) {
      name = info.siteName ?? null
      lat = usgsNumber(info.geoLocation?.geogLocation?.latitude)
      lng = usgsNumber(info.geoLocation?.geogLocation?.longitude)
    }
    for (const block of s?.values || []) {
      for (const v of block?.value || []) addValue(acc, v?.dateTime, code, v?.value)
    }
  }
  return { site, name, lat, lng, points: sortPoints(acc), source: 'waterservices' }
}

const WATERDATA = 'https://api.waterdata.usgs.gov/ogcapi/v1'

/** New OGC API (api.waterdata.usgs.gov). Returns null for an unknown site. */
async function fetchWaterdata(site: string, days: number): Promise<RiverSeries | null> {
  const id = `USGS-${site}`
  const locResp = await fetch(`${WATERDATA}/collections/monitoring-locations/items/${id}?f=json`, {
    signal: AbortSignal.timeout(15000),
  })
  if (locResp.status === 404) return null
  if (!locResp.ok) throw new Error(`api.waterdata.usgs.gov ${locResp.status}`)
  const loc: any = await locResp.json()
  const coords = loc?.geometry?.coordinates

  const acc: Acc = new Map()
  let next: string | null =
    `${WATERDATA}/collections/continuous/items?f=json&monitoring_location_id=${id}` +
    `&parameter_code=00060,00065&time=P${days}D&limit=10000&skipGeometry=true&properties=time,value,parameter_code`
  for (let page = 0; next && page < 5; page++) {
    const resp: Response = await fetch(next, { signal: AbortSignal.timeout(20000) })
    if (!resp.ok) throw new Error(`api.waterdata.usgs.gov ${resp.status}`)
    const data: any = await resp.json()
    for (const f of data?.features || []) {
      const p = f?.properties || {}
      addValue(acc, p.time, p.parameter_code, p.value)
    }
    next = (data?.links || []).find((l: any) => l?.rel === 'next')?.href ?? null
  }
  return {
    site,
    name: loc?.properties?.monitoring_location_name ?? null,
    lat: Array.isArray(coords) ? usgsNumber(coords[1]) : null,
    lng: Array.isArray(coords) ? usgsNumber(coords[0]) : null,
    points: sortPoints(acc),
    source: 'waterdata',
  }
}

/**
 * Last `days` days of 15-minute provisional flow + gauge height for a USGS site.
 * Tries legacy waterservices first; if it errors (or knows nothing about the
 * site) falls back to api.waterdata.usgs.gov.
 */
export async function fetchRiverSeries(site: string, days: number): Promise<RiverSeries> {
  let legacyError: string | null = null
  try {
    const legacy = await fetchLegacyIV(site, days)
    if (legacy && legacy.points.length) return legacy
  } catch (e: any) {
    legacyError = e?.message || String(e)
  }
  let modern: RiverSeries | null
  try {
    modern = await fetchWaterdata(site, days)
  } catch (e: any) {
    const msg = e?.message || String(e)
    throw new UsgsUpstreamError(`USGS unavailable (${[legacyError, msg].filter(Boolean).join('; ')})`)
  }
  if (modern) return modern
  // The new API's monitoring-location lookup 404'd: the site doesn't exist.
  throw new UsgsNotFoundError(`Unknown USGS site ${site}`)
}

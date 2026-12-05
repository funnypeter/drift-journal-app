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

// ─── Gauge search (for /api/feed/gauges pickers) ─────────────────────────────

export interface GaugeHit {
  site: string
  name: string
  lat: number
  lng: number
  has_flow: boolean
  has_level: boolean
}

interface SiteInfo { site: string; name: string; lat: number; lng: number; params: Set<string> }

const SEARCH_STOPWORDS = new Set(['river', 'creek', 'the', 'at', 'near', 'nr', 'of', 'and', 'fork', 'r', 'cr'])
// Common USGS station-name abbreviations, so "middle fork snoqualmie" also
// matches "MF SNOQUALMIE RIVER …".
const TOKEN_ALIASES: Record<string, string[]> = {
  river: ['r'], creek: ['cr', 'c'], near: ['nr'], north: ['n', 'no'], south: ['s', 'so'],
  east: ['e'], west: ['w'], fork: ['fk', 'f'], middle: ['mid', 'm'],
}
const FORK_ABBR: Record<string, string> = { middle: 'MF', north: 'NF', south: 'SF', east: 'EF', west: 'WF' }

const tokenize = (s: string) =>
  s.toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').split(/\s+/).filter(Boolean)

/** 0..1: share of query tokens found (whole-word or alias) in a station name. */
function nameScore(qTokens: string[], name: string): number {
  if (!qTokens.length) return 0
  const words = new Set(tokenize(name))
  const upper = ` ${name.toUpperCase().replace(/[^A-Z0-9 ]+/g, ' ')} `
  let hit = 0
  for (let i = 0; i < qTokens.length; i++) {
    const t = qTokens[i]
    if (words.has(t) || (TOKEN_ALIASES[t] || []).some(a => words.has(a))) { hit++; continue }
    // "middle fork" ↔ "MF"
    if (FORK_ABBR[t] && qTokens[i + 1] === 'fork' && upper.includes(` ${FORK_ABBR[t]} `)) { hit += 2; i++; continue }
    if (t === 'fork' && i > 0 && FORK_ABBR[qTokens[i - 1]] && upper.includes(` ${FORK_ABBR[qTokens[i - 1]]} `)) { hit++; continue }
    if ([...words].some(w => w.startsWith(t) && t.length >= 4)) hit += 0.5
  }
  const base = Math.min(1, hit / qTokens.length)
  // Bonus when the query appears as a phrase ("MADISON RIVER" beats "OHIO RIVER AT MADISON").
  return base + (upper.includes(` ${qTokens.join(' ').toUpperCase()} `) ? 0.25 : 0)
}

export function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371, rad = Math.PI / 180
  const dLat = (lat2 - lat1) * rad, dLng = (lng2 - lng1) * rad
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLng / 2) ** 2
  return 2 * R * Math.asin(Math.sqrt(a))
}

/**
 * Active stream sites with instantaneous 00060/00065, via legacy NWIS site
 * service (seriesCatalogOutput lists each site's parameters). Pass either
 * site ids (≤100) or a bbox [w, s, e, n].
 */
async function nwisActiveSites(by: { sites: string[] } | { bbox: [number, number, number, number] }): Promise<Map<string, SiteInfo>> {
  const where = 'sites' in by
    ? `sites=${by.sites.join(',')}`
    : `bBox=${by.bbox.map(n => n.toFixed(4)).join(',')}`
  const url = `https://waterservices.usgs.gov/nwis/site/?format=rdb&${where}` +
    `&parameterCd=00060,00065&siteType=ST&siteStatus=active&hasDataTypeCd=iv&seriesCatalogOutput=true&outputDataTypeCd=iv`
  const resp = await fetch(url, { signal: AbortSignal.timeout(15000) })
  const out = new Map<string, SiteInfo>()
  // NWIS answers 404 when nothing matches.
  if (resp.status === 404) return out
  if (!resp.ok) throw new Error(`waterservices.usgs.gov ${resp.status}`)
  const lines = (await resp.text()).split('\n')
  const header = lines.find(l => l.startsWith('agency_cd'))?.split('\t') || []
  const col = (n: string) => header.indexOf(n)
  const [cSite, cName, cLat, cLng, cParm] = ['site_no', 'station_nm', 'dec_lat_va', 'dec_long_va', 'parm_cd'].map(col)
  if (cSite < 0) return out
  for (const line of lines) {
    if (!line.startsWith('USGS\t')) continue
    const c = line.split('\t')
    const parm = c[cParm]
    if (parm !== '00060' && parm !== '00065') continue
    const lat = parseFloat(c[cLat]), lng = parseFloat(c[cLng])
    if (!isFinite(lat) || !isFinite(lng)) continue
    let s = out.get(c[cSite])
    if (!s) { s = { site: c[cSite], name: c[cName], lat, lng, params: new Set() }; out.set(s.site, s) }
    s.params.add(parm)
  }
  return out
}

/** Fallback for the above via api.waterdata.usgs.gov (series ending in the last 30 days = active). */
async function waterdataActiveSites(by: { sites: string[] } | { bbox: [number, number, number, number] }): Promise<Map<string, SiteInfo>> {
  const out = new Map<string, SiteInfo>()
  let locs: any[] = []
  if ('bbox' in by) {
    const r = await fetch(`${WATERDATA}/collections/monitoring-locations/items?f=json&limit=500&site_type_code=ST` +
      `&bbox=${by.bbox.join(',')}&properties=monitoring_location_name,monitoring_location_number`, { signal: AbortSignal.timeout(15000) })
    if (!r.ok) throw new Error(`api.waterdata.usgs.gov ${r.status}`)
    locs = (await r.json())?.features || []
  } else {
    const r = await fetch(`${WATERDATA}/collections/monitoring-locations/items?f=json&limit=200` +
      `&monitoring_location_number=${by.sites.join(',')}&properties=monitoring_location_name,monitoring_location_number`, { signal: AbortSignal.timeout(15000) })
    if (!r.ok) throw new Error(`api.waterdata.usgs.gov ${r.status}`)
    locs = (await r.json())?.features || []
  }
  const info = new Map<string, { name: string; lat: number; lng: number }>()
  for (const f of locs) {
    const num = f?.properties?.monitoring_location_number, c = f?.geometry?.coordinates
    if (num && Array.isArray(c)) info.set(num, { name: f.properties.monitoring_location_name, lat: c[1], lng: c[0] })
  }
  const ids = [...info.keys()]
  const cutoff = Date.now() - 30 * 86400_000
  for (let i = 0; i < ids.length; i += 100) {
    const chunk = ids.slice(i, i + 100).map(s => `USGS-${s}`).join(',')
    const r = await fetch(`${WATERDATA}/collections/time-series-metadata/items?f=json&limit=1000&skipGeometry=true` +
      `&monitoring_location_id=${chunk}&parameter_code=00060,00065&computation_period_identifier=Points` +
      `&properties=monitoring_location_id,parameter_code,end`, { signal: AbortSignal.timeout(15000) })
    if (!r.ok) throw new Error(`api.waterdata.usgs.gov ${r.status}`)
    for (const f of (await r.json())?.features || []) {
      const p = f?.properties || {}
      const site = String(p.monitoring_location_id || '').replace(/^USGS-/, '')
      const meta = info.get(site)
      if (!meta || !(Date.parse(p.end) >= cutoff)) continue
      let s = out.get(site)
      if (!s) { s = { site, ...meta, params: new Set() }; out.set(site, s) }
      s.params.add(p.parameter_code)
    }
  }
  return out
}

async function activeSites(by: { sites: string[] } | { bbox: [number, number, number, number] }) {
  if ('sites' in by && !by.sites.length) return new Map<string, SiteInfo>()
  try {
    return await nwisActiveSites(by)
  } catch (e) {
    console.warn('[gauges] NWIS site service failed, trying waterdata:', e)
    return await waterdataActiveSites(by)
  }
}

const LIKE_SKIP = new Set(['the', 'at', 'near', 'nr', 'of', 'and', 'ab', 'bl'])

async function likeSearch(words: string[]): Promise<{ site: string; name: string }[]> {
  const filter = encodeURIComponent(words
    // Station names are mixed case ("Madison River bl …"), so compare lowercased.
    .map(w => `LOWER(monitoring_location_name) LIKE '%${w.toLowerCase().replace(/'/g, "''")}%'`).join(' AND '))
  const r = await fetch(`${WATERDATA}/collections/monitoring-locations/items?f=json&limit=1000&site_type_code=ST&skipGeometry=true` +
    `&filter-lang=cql-text&filter=${filter}&properties=monitoring_location_name,monitoring_location_number`, { signal: AbortSignal.timeout(15000) })
  if (!r.ok) throw new Error(`api.waterdata.usgs.gov ${r.status}`)
  return ((await r.json())?.features || [])
    .map((f: any) => ({ site: f?.properties?.monitoring_location_number, name: f?.properties?.monitoring_location_name || '' }))
    .filter((x: any) => x.site)
}

/**
 * Candidate stream sites by station name: one search requiring every query
 * word, one on just the most specific word (catches "MF" for "middle fork").
 */
async function nameCandidates(qTokens: string[]): Promise<{ site: string; name: string }[]> {
  const words = qTokens.filter(t => t.length >= 2 && !LIKE_SKIP.has(t) && !/^\d+$/.test(t))
  const keyword = words.filter(t => !SEARCH_STOPWORDS.has(t)).sort((a, b) => b.length - a.length)[0] || words[0]
  if (!keyword) return []
  const searches = [likeSearch([keyword])]
  if (words.length > 1) searches.push(likeSearch(words))
  const settled = await Promise.allSettled(searches)
  const ok = settled.filter((r): r is PromiseFulfilledResult<{ site: string; name: string }[]> => r.status === 'fulfilled')
  if (!ok.length) throw (settled[0] as PromiseRejectedResult).reason
  const seen = new Map<string, { site: string; name: string }>()
  for (const r of ok) for (const c of r.value) seen.set(c.site, c)
  return [...seen.values()]
}

const toHit = (s: SiteInfo): GaugeHit => ({
  site: s.site, name: s.name, lat: s.lat, lng: s.lng,
  has_flow: s.params.has('00060'), has_level: s.params.has('00065'),
})

/**
 * Search active USGS stream gauges by name (`q`) and/or position (`lat`,`lng`).
 * Seeds with the hardcoded USGS_GAUGES table (an exact table match ranks first),
 * then USGS site search. With lat/lng, results are sorted nearest first.
 */
export async function searchGauges(opts: { q?: string; lat?: number; lng?: number; limit?: number }): Promise<GaugeHit[]> {
  const limit = opts.limit ?? 20
  const qTokens = tokenize(opts.q || '')
  const hasPos = opts.lat != null && opts.lng != null

  if (hasPos && !qTokens.length) {
    const { lat, lng } = opts as { lat: number; lng: number }
    // Widen the box until there are enough gauges (NWIS caps a bBox at 25 deg²).
    let sites = new Map<string, SiteInfo>()
    for (const d of [0.25, 0.5, 1, 2.4]) {
      sites = await activeSites({ bbox: [lng - d, lat - d, lng + d, lat + d] })
      if (sites.size >= limit) break
    }
    return [...sites.values()]
      .map(s => ({ s, d: haversineKm(lat, lng, s.lat, s.lng) }))
      .sort((a, b) => a.d - b.d)
      .slice(0, limit)
      .map(({ s }) => toHit(s))
  }
  if (!qTokens.length) return []

  // Seeds: hardcoded table entries matching the query.
  const seeds = Object.entries(USGS_GAUGES)
    .map(([name, site]) => ({ site, score: nameScore(qTokens, name) + (name.toLowerCase().startsWith(qTokens.join(' ')) ? 0.5 : 0) }))
    .filter(x => x.score >= 1)
    .sort((a, b) => b.score - a.score)
  // A bare site number is a search too.
  const numeric = qTokens.filter(t => /^\d{8,15}$/.test(t))

  let named: { site: string; name: string }[] = []
  try { named = await nameCandidates(qTokens) } catch (e) { console.warn('[gauges] name search failed:', e) }
  const ranked = named
    .map(n => ({ site: n.site, score: nameScore(qTokens, n.name) }))
    .filter(n => n.score > 0)
    .sort((a, b) => b.score - a.score)

  const seedSet = new Set(seeds.map(s => s.site))
  const keywords = qTokens.filter(t => !SEARCH_STOPWORDS.has(t) && !LIKE_SKIP.has(t))
  const order: string[] = []
  for (const s of [...seeds.map(s => s.site), ...numeric, ...ranked.map(r => r.site)]) if (!order.includes(s)) order.push(s)

  // Check activity/parameters in chunks until we have enough.
  const results: GaugeHit[] = []
  for (let i = 0; i < order.length && results.length < limit && i < 400; i += 100) {
    const chunk = order.slice(i, i + 100)
    const active = await activeSites({ sites: chunk })
    for (const site of chunk) {
      const s = active.get(site)
      if (!s) continue
      // Table rows are only trusted if USGS's own name agrees with the query
      // (keeps a stale table row from outranking a real match).
      if (seedSet.has(site) && !keywords.some(k => tokenize(s.name).includes(k))) continue
      results.push(toHit(s))
    }
  }

  if (hasPos) {
    const { lat, lng } = opts as { lat: number; lng: number }
    const score = new Map([...seeds, ...ranked].map(x => [x.site, x.score]))
    results.sort((a, b) =>
      (score.get(b.site) ?? 1) - (score.get(a.site) ?? 1) ||
      haversineKm(lat, lng, a.lat, a.lng) - haversineKm(lat, lng, b.lat, b.lng))
  }
  return results.slice(0, limit)
}

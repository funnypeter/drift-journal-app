// 7-day forecast + current temperature for any lat/lng, for the read-only
// feed (GET /api/feed/forecast, used by Screens' River & Weather app).
//
// US points: NWS (api.weather.gov) 12-hour periods paired day→night, plus the
// latest observation from the point's first observation station.
// Elsewhere, or when NWS fails: Open-Meteo daily + current.
//
// Kept free of path-alias imports so `npm test` (node --test with type
// stripping) can load it directly.

export type ForecastIcon = 'cloud' | 'sun' | 'rain' | 'storm' | 'mix' | 'snow'

export interface ForecastDay {
  date: string // YYYY-MM-DD, local to the forecast point
  dow: string // SAT
  hi_f: number | null
  lo_f: number | null
  short: string
  icon: ForecastIcon
  precip_pct: number | null
}

export interface Forecast {
  place: string | null
  tz: string | null
  current: { temp_f: number; observed_at: string } | null
  days: ForecastDay[]
  source: 'nws' | 'open-meteo'
  fetched_at: string
}

export const FORECAST_DAYS = 7
const SHORT_MAX = 18
/** An observation older than this doesn't count as "current". */
export const OBS_MAX_AGE_MS = 2 * 60 * 60 * 1000
const UA = 'DriftJournal/1.0 (https://driftjournal.pmansour.com; forecast feed for screens.pmansour.com)'
const DOW = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT']

export function dowOf(date: string): string {
  return DOW[new Date(`${date}T12:00:00Z`).getUTCDay()]
}

/** Screens design brief: thunder → storm; rain+snow mix → mix; snow → snow;
 *  rain/showers → rain; sunny/partly sunny/clear → sun; else cloud. */
export function iconFor(text: string): ForecastIcon {
  const t = text.toLowerCase()
  if (/thunder|t-storm/.test(t)) return 'storm'
  const snowy = /snow|flurr|blizzard/.test(t)
  const rainy = /rain|shower|drizzle/.test(t)
  // Rain + snow (or sleet / freezing precip) is a mix; "Snow Showers" alone is snow.
  if (/sleet|freezing|wintry mix|ice pellets/.test(t) || (snowy && /rain|drizzle/.test(t))) return 'mix'
  if (snowy) return 'snow'
  if (rainy) return 'rain'
  if (/sunny|clear/.test(t)) return 'sun'
  return 'cloud'
}

function sentenceCase(s: string): string {
  const l = s.toLowerCase()
  return l.charAt(0).toUpperCase() + l.slice(1)
}

/** Condense an NWS shortForecast ("Partly Sunny then Patchy Fog",
 *  "Slight Chance Rain Showers") to ≤ ~18 chars, sentence case. */
export function shorten(text: string): string {
  let s = (text || '').split(/\s+then\s+/i)[0].trim()
  s = s
    .replace(/showers and thunderstorms/i, 'T-storms')
    .replace(/thunderstorms?/i, 'T-storms')
  if (s.length > SHORT_MAX) s = s.replace(/^(slight chance|chance|areas of|patchy|isolated|scattered)\s+/i, '')
  if (s.length > SHORT_MAX) s = s.replace(/\s+likely$/i, '')
  if (s.length > SHORT_MAX) s = s.replace(/^(light|heavy)\s+/i, '')
  if (s.length > SHORT_MAX) s = s.replace(/rain and snow( showers)?/i, 'Rain/snow')
  if (s.length > SHORT_MAX) {
    const words = s.split(/\s+/)
    let out = ''
    for (const w of words) {
      if ((out ? out.length + 1 : 0) + w.length > SHORT_MAX) break
      out = out ? `${out} ${w}` : w
    }
    s = out || s.slice(0, SHORT_MAX)
  }
  return sentenceCase(s).replace(/t-storms/i, 'T-storms')
}

// ---------- NWS ----------

export interface NwsPeriod {
  startTime: string // ISO with local offset, e.g. 2026-12-05T18:00:00-08:00
  isDaytime: boolean
  temperature: number | null
  temperatureUnit?: string
  shortForecast: string
  probabilityOfPrecipitation?: { value: number | null } | null
}

const toF = (t: number | null, unit?: string) =>
  t == null ? null : unit === 'C' ? Math.round((t * 9) / 5 + 32) : Math.round(t)

/** Pair each daytime period (high) with the following night (low). If the
 *  first period is a night (request made in the evening), day 1 has only a low. */
export function pairNwsPeriods(periods: NwsPeriod[], maxDays = FORECAST_DAYS): ForecastDay[] {
  const days: ForecastDay[] = []
  let i = 0
  while (i < periods.length && days.length < maxDays) {
    const p = periods[i]
    const date = p.startTime.slice(0, 10)
    if (p.isDaytime) {
      const night = periods[i + 1] && !periods[i + 1].isDaytime ? periods[i + 1] : null
      const pops = [p, night].map(x => x?.probabilityOfPrecipitation?.value).filter((v): v is number => v != null)
      days.push({
        date,
        dow: dowOf(date),
        hi_f: toF(p.temperature, p.temperatureUnit),
        lo_f: night ? toF(night.temperature, night.temperatureUnit) : null,
        short: shorten(p.shortForecast),
        icon: iconFor(p.shortForecast),
        precip_pct: pops.length ? Math.max(...pops) : null,
      })
      i += night ? 2 : 1
    } else {
      const pop = p.probabilityOfPrecipitation?.value ?? null
      days.push({
        date,
        dow: dowOf(date),
        hi_f: null,
        lo_f: toF(p.temperature, p.temperatureUnit),
        short: shorten(p.shortForecast),
        icon: iconFor(p.shortForecast),
        precip_pct: pop,
      })
      i += 1
    }
  }
  return days
}

async function getJson(url: string, timeoutMs = 8000): Promise<any> {
  const res = await fetch(url, {
    headers: { 'User-Agent': UA, Accept: 'application/geo+json, application/json' },
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!res.ok) throw new Error(`${new URL(url).host} ${res.status}`)
  return res.json()
}

/** Latest observation's temperature, or null when missing/stale. */
export function currentFromObservation(obs: any, now = Date.now()): Forecast['current'] {
  const p = obs?.properties
  const c = p?.temperature?.value
  const ts = p?.timestamp
  if (typeof c !== 'number' || !ts) return null
  const t = Date.parse(ts)
  if (!Number.isFinite(t) || now - t > OBS_MAX_AGE_MS) return null
  const unit = String(p.temperature.unitCode || '')
  const f = /degF/.test(unit) ? c : (c * 9) / 5 + 32
  return { temp_f: Math.round(f), observed_at: new Date(t).toISOString() }
}

export async function fetchNwsForecast(lat: number, lng: number): Promise<Forecast> {
  const point = await getJson(`https://api.weather.gov/points/${lat},${lng}`)
  const props = point?.properties
  if (!props?.forecast) throw new Error('NWS: no forecast for this point')

  const [fc, current] = await Promise.all([
    getJson(props.forecast),
    (async () => {
      try {
        if (!props.observationStations) return null
        const stations = await getJson(props.observationStations, 5000)
        const id = stations?.features?.[0]?.properties?.stationIdentifier
        if (!id) return null
        const obs = await getJson(`https://api.weather.gov/stations/${id}/observations/latest`, 5000)
        return currentFromObservation(obs)
      } catch {
        return null
      }
    })(),
  ])
  const periods: NwsPeriod[] = fc?.properties?.periods || []
  const days = pairNwsPeriods(periods)
  if (!days.length) throw new Error('NWS: empty forecast')

  const rel = props.relativeLocation?.properties
  const place = rel?.city ? (rel.state ? `${rel.city}, ${rel.state}` : rel.city) : null
  return {
    place,
    tz: props.timeZone ?? null,
    current,
    days,
    source: 'nws',
    fetched_at: new Date().toISOString(),
  }
}

// ---------- Open-Meteo ----------

/** WMO weather code → short text (the icon is derived from this text). */
export function wmoText(code: number | null | undefined): string {
  switch (code) {
    case 0: return 'Sunny'
    case 1: return 'Mostly sunny'
    case 2: return 'Partly cloudy'
    case 3: return 'Cloudy'
    case 45: case 48: return 'Fog'
    case 51: case 53: return 'Drizzle'
    case 55: return 'Heavy drizzle'
    case 56: case 57: return 'Freezing drizzle'
    case 61: return 'Light rain'
    case 63: return 'Rain'
    case 65: return 'Heavy rain'
    case 66: case 67: return 'Freezing rain'
    case 71: return 'Light snow'
    case 73: return 'Snow'
    case 75: return 'Heavy snow'
    case 77: return 'Snow grains'
    case 80: case 81: return 'Showers'
    case 82: return 'Heavy showers'
    case 85: case 86: return 'Snow showers'
    case 95: return 'T-storms'
    case 96: case 99: return 'T-storms, hail'
    default: return 'Cloudy'
  }
}

export function mapOpenMeteo(d: any): Omit<Forecast, 'place' | 'fetched_at' | 'source'> {
  const daily = d?.daily || {}
  const times: string[] = daily.time || []
  const r = (v: unknown) => (typeof v === 'number' ? Math.round(v) : null)
  const days: ForecastDay[] = times.slice(0, FORECAST_DAYS).map((date, i) => {
    const text = wmoText(daily.weather_code?.[i])
    return {
      date,
      dow: dowOf(date),
      hi_f: r(daily.temperature_2m_max?.[i]),
      lo_f: r(daily.temperature_2m_min?.[i]),
      short: text,
      icon: iconFor(text),
      precip_pct: r(daily.precipitation_probability_max?.[i]),
    }
  })
  let current: Forecast['current'] = null
  const ct = d?.current?.temperature_2m
  if (typeof ct === 'number' && d.current.time) {
    // current.time is local wall-clock (timezone=auto); shift by utc_offset_seconds.
    const t = Date.parse(`${d.current.time}:00Z`) - (d.utc_offset_seconds || 0) * 1000
    current = { temp_f: Math.round(ct), observed_at: Number.isFinite(t) ? new Date(t).toISOString() : new Date().toISOString() }
  }
  return { tz: d?.timezone ?? null, current, days }
}

async function reversePlace(lat: number, lng: number): Promise<string | null> {
  try {
    const j = await getJson(
      `https://nominatim.openstreetmap.org/reverse?format=jsonv2&zoom=10&lat=${lat}&lon=${lng}&accept-language=en`,
      4000,
    )
    const a = j?.address || {}
    const town = a.city || a.town || a.village || a.hamlet || a.municipality || a.county
    const region = a.state || a.country
    if (town && region && town !== region) return `${town}, ${region}`
    return town || region || null
  } catch {
    return null
  }
}

export async function fetchOpenMeteoForecast(lat: number, lng: number): Promise<Forecast> {
  const url =
    `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lng}` +
    '&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max' +
    `&current=temperature_2m&temperature_unit=fahrenheit&timezone=auto&forecast_days=${FORECAST_DAYS}`
  const [d, place] = await Promise.all([getJson(url), reversePlace(lat, lng)])
  const m = mapOpenMeteo(d)
  if (!m.days.length) throw new Error('Open-Meteo: empty forecast')
  return { place, ...m, source: 'open-meteo', fetched_at: new Date().toISOString() }
}

/** Rough "could NWS cover this" box: US states + territories in the western
 *  hemisphere (NWS answers 404 elsewhere, which also falls back). */
export function maybeNws(lat: number, lng: number): boolean {
  return lat >= 15 && lat <= 72 && lng >= -180 && lng <= -64
}

export async function fetchForecast(lat: number, lng: number): Promise<Forecast> {
  if (maybeNws(lat, lng)) {
    try {
      return await fetchNwsForecast(lat, lng)
    } catch {
      /* fall through to Open-Meteo */
    }
  }
  return fetchOpenMeteoForecast(lat, lng)
}

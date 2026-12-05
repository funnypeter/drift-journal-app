// Run with `npm test` (node --test; Node ≥22.18 strips the TS types itself).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { pairNwsPeriods, iconFor, shorten, currentFromObservation, mapOpenMeteo, dowOf } from '../lib/forecast.ts'

const P = (start, isDaytime, temperature, shortForecast, pop = 10) => ({
  startTime: start, isDaytime, temperature, temperatureUnit: 'F', shortForecast,
  probabilityOfPrecipitation: { value: pop },
})

function periods(firstIsNight) {
  const out = []
  const base = Date.UTC(2026, 11, 5)
  for (let d = 0; d < 8; d++) {
    const date = new Date(base + d * 86400000).toISOString().slice(0, 10)
    out.push(P(`${date}T06:00:00-08:00`, true, 40 + d, 'Mostly Cloudy', 20))
    out.push(P(`${date}T18:00:00-08:00`, false, 30 + d, 'Chance Rain', 60))
  }
  return firstIsNight ? out.slice(1, 15) : out.slice(0, 14)
}

test('morning request: 7 day/night pairs', () => {
  const days = pairNwsPeriods(periods(false))
  assert.equal(days.length, 7)
  assert.deepEqual(days[0], { date: '2026-12-05', dow: 'SAT', hi_f: 40, lo_f: 30, short: 'Mostly cloudy', icon: 'cloud', precip_pct: 60 })
  assert.equal(days[6].date, '2026-12-11')
  assert.equal(days[6].hi_f, 46)
  assert.equal(days[6].lo_f, 36)
})

test('evening request: day 1 has only a low, then pairs', () => {
  const days = pairNwsPeriods(periods(true))
  assert.equal(days.length, 7)
  assert.equal(days[0].date, '2026-12-05')
  assert.equal(days[0].hi_f, null)
  assert.equal(days[0].lo_f, 30)
  assert.equal(days[1].date, '2026-12-06')
  assert.equal(days[1].hi_f, 41)
  assert.equal(days[1].lo_f, 31)
  assert.equal(days[6].date, '2026-12-11')
})

test('icon mapping', () => {
  assert.equal(iconFor('Showers And Thunderstorms Likely'), 'storm')
  assert.equal(iconFor('Rain And Snow'), 'mix')
  assert.equal(iconFor('Freezing Rain'), 'mix')
  assert.equal(iconFor('Light Snow'), 'snow')
  assert.equal(iconFor('Chance Snow Showers'), 'snow')
  assert.equal(iconFor('Rain Showers Likely'), 'rain')
  assert.equal(iconFor('Sunny'), 'sun')
  assert.equal(iconFor('Partly Sunny then Patchy Fog'), 'sun')
  assert.equal(iconFor('Mostly Clear'), 'sun')
  assert.equal(iconFor('Mostly Cloudy'), 'cloud')
  assert.equal(iconFor('Patchy Fog'), 'cloud')
})

test('short text ≤ 18 chars', () => {
  for (const s of ['Partly Sunny then Patchy Fog', 'Slight Chance Rain Showers', 'Showers And Thunderstorms Likely',
    'Chance Rain And Snow Showers', 'Mostly Cloudy', 'Areas Of Freezing Fog then Mostly Sunny']) {
    const out = shorten(s)
    assert.ok(out.length <= 18, `${s} → ${out}`)
    assert.ok(out.length > 0)
  }
  assert.equal(shorten('Mostly Cloudy'), 'Mostly cloudy')
  assert.equal(shorten('Partly Sunny then Patchy Fog'), 'Partly sunny')
})

test('current observation: recent → temp, stale/missing → null', () => {
  const now = Date.parse('2026-12-05T20:30:00Z')
  const obs = ts => ({ properties: { timestamp: ts, temperature: { unitCode: 'wmoUnit:degC', value: 10 } } })
  assert.deepEqual(currentFromObservation(obs('2026-12-05T19:55:00+00:00'), now), { temp_f: 50, observed_at: '2026-12-05T19:55:00.000Z' })
  assert.equal(currentFromObservation(obs('2026-12-05T10:00:00+00:00'), now), null)
  assert.equal(currentFromObservation({ properties: { timestamp: '2026-12-05T20:00:00Z', temperature: { value: null } } }, now), null)
  assert.equal(currentFromObservation(null, now), null)
})

test('open-meteo mapping', () => {
  const m = mapOpenMeteo({
    timezone: 'Europe/London', utc_offset_seconds: 3600,
    current: { time: '2026-12-05T20:00', temperature_2m: 46.7 },
    daily: { time: ['2026-12-05', '2026-12-06'], weather_code: [45, 95], temperature_2m_max: [50.7, 47.5],
      temperature_2m_min: [44.6, 44.4], precipitation_probability_max: [0, 70] },
  })
  assert.equal(m.tz, 'Europe/London')
  assert.deepEqual(m.current, { temp_f: 47, observed_at: '2026-12-05T19:00:00.000Z' })
  assert.deepEqual(m.days[1], { date: '2026-12-06', dow: 'SUN', hi_f: 48, lo_f: 44, short: 'T-storms', icon: 'storm', precip_pct: 70 })
  assert.equal(dowOf('2026-12-05'), 'SAT')
})

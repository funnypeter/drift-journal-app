import { test } from 'node:test'
import assert from 'node:assert/strict'
import { proxyGemini } from '../lib/geminiProxy.ts'

const KEY = 'test-secret-key'
const OK = '/v1beta/models/gemini-2.5-flash:generateContent'

/** Runs one request through the proxy with a fake Google; `calls` records what it was sent. */
async function run(path, init = {}, { key = KEY, reply = () => Response.json({ ok: true }) } = {}) {
  const calls = []
  const req = new Request(`https://gemini${path}`, { method: 'POST', body: init.method === 'GET' ? undefined : '{"contents":[]}', ...init })
  const res = await proxyGemini(req, key, async (url, opts) => {
    calls.push({ url, ...opts, headers: new Headers(opts.headers) })
    return reply()
  })
  return { res, calls, text: await res.text() }
}

test('forwards the body to Google with the key in the header only', async () => {
  const { res, calls, text } = await run(OK)
  assert.equal(res.status, 200)
  assert.equal(text, '{"ok":true}')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, `https://generativelanguage.googleapis.com${OK}`)
  assert.equal(calls[0].method, 'POST')
  assert.equal(calls[0].headers.get('x-goog-api-key'), KEY)
  assert.equal(new TextDecoder().decode(calls[0].body), '{"contents":[]}')
})

test('accepts valid model names', async () => {
  for (const model of ['gemini-2.5-flash', 'g', 'Gemini_3.0', 'a'.repeat(81)]) {
    const { res } = await run(`/v1beta/models/${model}:generateContent`)
    assert.equal(res.status, 200, model)
  }
})

test('other paths and bad model names get 404 without calling Google', async () => {
  for (const path of [
    '/', '/v1beta/models', '/v1/models/gemini-2.5-flash:generateContent',
    '/v1beta/models/gemini-2.5-flash', '/v1beta/models/gemini-2.5-flash:streamGenerateContent',
    '/v1beta/models/gemini-2.5-flash:countTokens', `${OK}/`, `${OK}/x`, `/x${OK}`, `/${OK}`,
    '/v1beta/models/:generateContent', '/v1beta/models/-x:generateContent', '/v1beta/models/.x:generateContent',
    '/v1beta/models/a%2Fb:generateContent', '/v1beta/models/a/b:generateContent',
    '/v1beta/models/../files:generateContent', '/v1beta/models/a%0A:generateContent',
    `/v1beta/models/${'a'.repeat(82)}:generateContent`,
  ]) {
    const { res, calls } = await run(path)
    assert.equal(res.status, 404, path)
    assert.equal(calls.length, 0, path)
  }
})

test('other methods get 405 without calling Google', async () => {
  for (const method of ['GET', 'PUT', 'DELETE', 'PATCH', 'OPTIONS']) {
    const { res, calls } = await run(OK, { method, body: undefined })
    assert.equal(res.status, 405, method)
    assert.equal(res.headers.get('allow'), 'POST')
    assert.equal(calls.length, 0, method)
  }
})

test("drops the caller's headers apart from content-type", async () => {
  const { calls } = await run(OK, {
    headers: {
      'content-type': 'application/json; charset=utf-8', 'x-goog-api-key': 'callers-key',
      authorization: 'Bearer abc', cookie: 'a=b', 'x-student': 'Sam',
    },
  })
  assert.deepEqual([...calls[0].headers], [
    ['content-type', 'application/json; charset=utf-8'],
    ['x-goog-api-key', KEY],
  ])
})

test('drops the key query parameter and keeps the others', async () => {
  const { calls } = await run(`${OK}?key=a&alt=json&KEY=b&key=c`)
  assert.equal(calls[0].url, `https://generativelanguage.googleapis.com${OK}?alt=json`)
})

test("returns Google's error status and body, without its other headers", async () => {
  const body = '{\n  "error": {"code": 429, "message": "Quota"}\n}'
  const { res, text } = await run(OK, {}, {
    reply: () => new Response(body, { status: 429, headers: { 'content-type': 'application/json', 'retry-after': '7', 'x-debug': KEY } }),
  })
  assert.equal(res.status, 429)
  assert.equal(text, body)
  assert.deepEqual([...res.headers], [['content-type', 'application/json'], ['retry-after', '7']])
})

test('a missing key gives a clear 503 without calling Google', async () => {
  for (const key of [null, '']) {
    const { res, calls, text } = await run(OK, {}, { key })
    assert.equal(res.status, 503)
    assert.match(text, /GEMINI_API_KEY is not set/)
    assert.equal(calls.length, 0)
  }
})

test('the key and the bodies never reach an error or the log', async (t) => {
  const logged = []
  for (const m of ['log', 'info', 'warn', 'error', 'debug']) t.mock.method(console, m, (...a) => logged.push(a))

  const quoted = await run(OK, {}, {
    reply: () => new Response(`{"message":"Consumer 'api_key:${KEY}' has been suspended."}`, { status: 403 }),
  })
  assert.equal(quoted.res.status, 403)
  assert.equal(quoted.text, `{"message":"Consumer 'api_key:[redacted]' has been suspended."}`)

  const down = await run(OK, {}, { reply: () => { throw new Error(`connect failed ${KEY}`) } })
  assert.equal(down.res.status, 502)
  assert.ok(!down.text.includes(KEY))

  await run(OK)
  assert.deepEqual(logged, [])
})

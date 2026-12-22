// Gemini pass-through for Peter's other Workers, so they share this Worker's
// GEMINI_API_KEY. Reachable only over a service binding to the `GeminiProxy`
// entrypoint (worker.js); never call this from a Next route.
//
// Callers send private text (e.g. a student's notes): never log or store a
// request or response body here.
//
// No `@/` imports, so `npm test` can load this file directly.

const GOOGLE = 'https://generativelanguage.googleapis.com'
const PATH = /^\/v1beta\/models\/[A-Za-z0-9][A-Za-z0-9._-]{0,80}:generateContent$/

function fail(status: number, message: string, headers: Record<string, string> = {}): Response {
  // Same shape as Google's own errors, so callers parse one format.
  return Response.json({ error: { code: status, message } }, { status, headers })
}

export async function proxyGemini(
  request: Request,
  apiKey: string | undefined,
  fetcher: typeof fetch = fetch,
): Promise<Response> {
  const url = new URL(request.url)
  if (!PATH.test(url.pathname)) return fail(404, 'Only POST /v1beta/models/<model>:generateContent is available')
  if (request.method !== 'POST') return fail(405, 'Use POST', { Allow: 'POST' })
  if (!apiKey) return fail(503, 'GEMINI_API_KEY is not set on the drift-journal Worker')

  const target = new URL(url.pathname, GOOGLE)
  url.searchParams.forEach((value, name) => {
    if (name.toLowerCase() !== 'key') target.searchParams.append(name, value)
  })

  try {
    const upstream = await fetcher(target.toString(), {
      method: 'POST',
      headers: {
        'content-type': request.headers.get('content-type') || 'application/json',
        'x-goog-api-key': apiKey,
      },
      body: await request.arrayBuffer(),
      redirect: 'manual', // never carry the key to another host
    })

    const headers = new Headers()
    for (const name of ['content-type', 'retry-after']) {
      const value = upstream.headers.get(name)
      if (value) headers.set(name, value)
    }
    if (upstream.ok) return new Response(upstream.body, { status: upstream.status, headers })

    // Some Google errors quote the key ("Consumer 'api_key:…' has been
    // suspended"). Everything else in the body passes through untouched.
    const text = (await upstream.text()).replaceAll(apiKey, '[redacted]')
    return new Response(text || null, { status: upstream.status, headers })
  } catch {
    // Deliberately drops the error: it must not reach the caller or the logs.
    return fail(502, 'Could not reach Gemini')
  }
}

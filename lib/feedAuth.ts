import { NextResponse } from 'next/server'

// Bearer-token auth for the read-only /api/feed/* namespace (server-to-server,
// e.g. screens.pmansour.com). middleware.ts lets /api/feed/ through without a
// session cookie, so every feed route MUST call this first.

const enc = new TextEncoder()

async function sha256(s: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(s)))
}

/** Constant-time compare: hash both sides to equal length, then XOR every byte. */
async function safeEqual(a: string, b: string): Promise<boolean> {
  const [ha, hb] = await Promise.all([sha256(a), sha256(b)])
  let diff = 0
  for (let i = 0; i < ha.length; i++) diff |= ha[i] ^ hb[i]
  return diff === 0
}

/** Returns a 401 response when the request lacks a valid FEED_TOKEN, else null. */
export async function requireFeedToken(req: Request): Promise<NextResponse | null> {
  const expected = process.env.FEED_TOKEN
  const header = req.headers.get('authorization') || ''
  const m = /^Bearer\s+(.+)$/i.exec(header.trim())
  const ok = !!expected && !!m && (await safeEqual(m[1].trim(), expected))
  if (ok) return null
  return NextResponse.json(
    { error: 'Unauthorized', message: 'Send Authorization: Bearer <FEED_TOKEN>' },
    { status: 401, headers: { 'WWW-Authenticate': 'Bearer', 'Cache-Control': 'no-store' } },
  )
}

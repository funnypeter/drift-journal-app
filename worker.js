// The Worker's entry (`main` in wrangler.jsonc): OpenNext's generated worker
// plus the private GeminiProxy entrypoint for Peter's other Workers.
import { WorkerEntrypoint } from 'cloudflare:workers'
import { proxyGemini } from './lib/geminiProxy.ts'

// Default handler = the Next app; `export *` keeps OpenNext's Durable Object classes.
export { default } from './.open-next/worker.js'
export * from './.open-next/worker.js'

// Reachable only through a service binding with "entrypoint": "GeminiProxy".
// Public URLs always go to the default handler above.
export class GeminiProxy extends WorkerEntrypoint {
  fetch(request) {
    return proxyGemini(request, this.env.GEMINI_API_KEY)
  }
}

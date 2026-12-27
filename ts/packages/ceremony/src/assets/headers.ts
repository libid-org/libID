/** Response policy and declared media types; the static server owns encoding, length and validators. */
const frameable = "default-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'"
const base = `${frameable}; frame-ancestors 'none'`

export const csp = {
  base,
  /** The warm page's whole policy: any Application may frame it, and it loads and runs nothing. */
  frameable,
  fetch: "'self' https:",
  // Exact loopback hosts only; public notaries still require TLS.
  websocket: 'wss: ws://localhost:* ws://127.0.0.1:*',
} as const

const IMMUTABLE_MAX_AGE_SECONDS = 365 * 24 * 60 * 60

export const immutable = {
  'Cache-Control': `public, max-age=${IMMUTABLE_MAX_AGE_SECONDS}, immutable`,
  'X-Content-Type-Options': 'nosniff',
  'Cross-Origin-Resource-Policy': 'same-origin',
} as const

export const javascript = { 'Content-Type': 'text/javascript; charset=utf-8' } as const

export const wasm = { 'Content-Type': 'application/wasm' } as const

export const json = { 'Content-Type': 'application/json' } as const

export const documentHeaders = {
  'Content-Type': 'text/html; charset=utf-8',
  // A CDN that rewrites a body drops its ETag, and a browser then keeps a newer build's document
  // after a rollback: `no-transform` forbids the rewrite.
  'Cache-Control': 'no-cache, no-transform',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Opener-Policy': 'unsafe-none',
  'Content-Security-Policy': base,
} as const

export const executionWorker = {
  ...javascript,
  'Cross-Origin-Embedder-Policy': 'require-corp',
  'Content-Security-Policy': `${base}; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self' blob:; connect-src ${csp.fetch} blob:`,
} as const

export const dip = { 'Document-Isolation-Policy': 'isolate-and-require-corp' } as const

export const isolated = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
} as const

import { createHash, createPublicKey } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { createServer as createHttpServer, request as proxyRequest } from 'node:http'
import { createServer } from 'node:https'
import { join } from 'node:path'
import { makeCertificate } from '../../popup/e2e/tls.mjs'
import { packageDir } from '../build/sources.ts'
import { documentFontBytes, documentFontPath, documentStyles } from '../build/styles.ts'
import { isolated } from '../src/assets/headers.ts'
import { CALLBACK_PATH } from '../src/assets/keys.ts'
import { prepareCallback } from './callback.ts'
import { crsHosts, serveCrs } from './crs.mjs'
import { browserPlatforms } from './platforms.ts'
import { artifactDir, crsProxy, origins, sws as swsPort } from './topology.ts'

const sws = `http://127.0.0.1:${swsPort}`

const artifact = join(packageDir, artifactDir)

const counts = new Map()
const lastRange = new Map()
const holds = new Map()
const partial = new Set()
const failures = new Set()
const fixtures = new Map()

const metadata = JSON.parse(readFileSync(join(artifact, 'distribution-graph.json')))

// The shell the built documents carry, for the UI page to adopt.
const [shell] = readFileSync(
  join(artifact, 'public', metadata.files['/ccdp/v1/prover']),
  'utf8',
).match(/<main .*?<\/main>/)

// Every platform in the e2e table, with the registration its fixtures expect.
const registrations = Object.fromEntries(
  Object.entries(browserPlatforms).map(([id, { clientId, clientCredential }]) => [
    id,
    { clientId, ...(clientCredential && { clientCredential }) },
  ]),
)

const html = (body) =>
  `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Ceremony qualification</title><body>${body}</body></html>`

/** A top-level module path serves the build.mjs output; a missing one is a harness fault. */
const staticModule = (send, path, headers = {}) =>
  /^\/[\w-]+\.js$/.test(path) &&
  send(readFileSync(join(packageDir, '.cache/e2e', path)), {
    'Content-Type': 'text/javascript',
    ...headers,
  })

// One certificate for the harness origins and the locally served CRS hosts.
const certificate = makeCertificate(['localhost', ...crsHosts()])
const crs = serveCrs(crsProxy, certificate)

// Chromium's HTTP cache needs a clean certificate result, not just an ignored TLS error.
writeFileSync(
  join(packageDir, '.cache/e2e/cert-spki'),
  createHash('sha256')
    .update(createPublicKey(certificate.cert).export({ type: 'spki', format: 'der' }))
    .digest('base64'),
)

// Both schemes run the same emitted bytes and protocol tests on separate origins.
for (const secure of [true, false]) {
  const { app, bridge, ccdp } = origins(secure)
  const allowedOrigins = [app, ccdp]
  const server = secure ? createServer.bind(null, certificate) : createHttpServer
  // Prepared once, independently of OAuth requests; both bytes and policy change together.
  const callback = prepareCallback(
    readFileSync(join(artifact, 'public', CALLBACK_PATH), 'utf8'),
    metadata.headers[CALLBACK_PATH],
    { allowedApplicationOrigins: allowedOrigins, ccdpOrigin: ccdp },
  )
  // Each route returns true once it has answered; unmatched paths fall through to 404.
  const appRoute = (path, send) => {
    if (staticModule(send, path)) return true
    if (path === documentFontPath)
      return send(documentFontBytes, {
        'Content-Type': 'font/woff2',
        'Cache-Control': 'public, max-age=31536000, immutable',
      })
    if (path === '/ui')
      return send(
        html(
          `<style>${documentStyles}</style>${shell}<script type="module">import {eventView} from "/ui.js";import {EventFeed} from "/events.js";import {progressWeights} from "/google-events.js";window.testFeed=new EventFeed();window.testView=eventView(window.testFeed);window.testView.trackProof(progressWeights);window.testFeed.emit({event:"prover",phase:"started",timestamp:performance.timeOrigin+performance.now(),status:"active"})</script>`,
        ),
      )
    if (path === '/')
      return send(
        html(
          '<a id="launch" target="ceremony-qualification" href="#">Start ceremony</a><script type="module" src="/app.js"></script>',
        ),
      )
  }
  const bridgeRoute = (path, send, req) => {
    if (path === '/api/v1/ceremony/config') {
      const origin = req.headers.origin
      const admitted =
        origin === undefined
          ? req.headers['sec-fetch-site'] === 'same-origin'
          : allowedOrigins.includes(origin)
      if (!admitted) return send('Forbidden', { Vary: 'Origin, Sec-Fetch-Site' }, 403)
      return send(
        JSON.stringify({
          ccdpOrigin: ccdp,
          platforms: registrations,
        }),
        {
          'Content-Type': 'application/json',
          ...(origin === undefined ? {} : { 'Access-Control-Allow-Origin': origin }),
          Vary: 'Origin, Sec-Fetch-Site',
        },
      )
    }
    if (path === '/isolating-provider') {
      const state = new URL(req.url, app).searchParams.get('state')
      const target = `${bridge}/auth/callback#error=access_denied&state=${encodeURIComponent(state ?? '')}`
      return send(
        html(
          `<button id="return">Return</button><script>document.querySelector('#return').onclick = () => location.replace(${JSON.stringify(target)})</script>`,
        ),
        isolated,
      )
    }
    if (path === '/auth/callback') return send(callback.body, callback.headers)
  }
  // Tests fail, hold, release or replace individual CCDP assets and read their fetch counts.
  const qualificationControl = (req, send) => {
    const query = new URL(req.url, ccdp).searchParams
    const target = query.get('asset')
    if (query.has('fail')) failures.add(target)
    if (query.has('restore')) {
      failures.delete(target)
      fixtures.delete(target)
    }
    if (query.has('tlsn')) {
      const mode = query.get('tlsn')
      const asset = metadata.allowedRequests.find(
        (asset) => asset.url === target && asset.url.endsWith('/tlsn_wasm.js'),
      )
      if (!asset || !['valid', 'invalid'].includes(mode)) return send('Invalid fixture', {}, 400)
      const code = Buffer.from(
        `globalThis.__corruptAttestation = ${mode === 'invalid'};\n` +
          readFileSync(join(packageDir, '.cache/e2e/tlsn-fixture.js'), 'utf8'),
      )
      if (code.length > asset.bytes) throw new Error('TLSN fixture exceeds asset length')
      // Keep the emitted metadata's byte-length validation active. The fixture replaces
      // the SDK and peer only; production session worker/correlation code still runs.
      const body = Buffer.alloc(asset.bytes, ' ')
      code.copy(body)
      fixtures.set(target, body)
    }
    if (query.has('hold')) holds.set(target, [])
    if (query.get('hold') === 'prefix') partial.add(target)
    if (query.has('release')) {
      for (const resume of holds.get(target) ?? []) resume()
      holds.delete(target)
      partial.delete(target)
    }
    return send(JSON.stringify({ count: counts.get(target) ?? 0, range: lastRange.get(target) }), {
      'Content-Type': 'application/json',
    })
  }
  const ccdpRoute = async (path, send, req, res) => {
    if (path === '/qualification-control') return qualificationControl(req, send)
    if (path === '/qualification-crs') return send(JSON.stringify(crs.served()))
    if (path === '/ccdp/v1/seed') return send(html('<title>Worker seed</title>'))
    // An earlier release's Worker; it answers nothing.
    if (path === `/ccdp/worker.${'0'.repeat(64)}.js`)
      return send('', { 'Content-Type': 'text/javascript', 'Service-Worker-Allowed': '/' })

    if (staticModule(send, path, { 'Cross-Origin-Resource-Policy': 'same-origin' })) return true
    if (path === '/after')
      return send(
        html(
          `<script type="module">import {PopupConnection,PopupWindow} from '/popup.js';const id=new URLSearchParams(location.hash.slice(1)).get('id');history.replaceState(null,'',location.pathname);const c=PopupConnection.accept(PopupWindow.current('',{scope:'/'}),{connectionId:id,allowedApplicationOrigins:['${app}']});await c.ready;c.send({type:'after'});</script>`,
        ),
        isolated,
      )
    if (failures.has(path)) return send('Unavailable', {}, 503)
    if (Object.hasOwn(metadata.headers, path)) {
      counts.set(path, (counts.get(path) ?? 0) + 1)
      lastRange.set(path, req.headers.range ?? null)
      // Stall near the end of the real Brotli stream. A range request passes through
      // to the native server, which negotiates the encoding and serves the suffix.
      if (partial.has(path) && !req.headers.range) {
        const file = readFileSync(join(artifact, 'public', `${path}.br`))
        res.writeHead(200, {
          ...metadata.headers[path],
          'cache-control': 'no-store',
          'accept-ranges': 'bytes',
          'content-encoding': 'br',
          'content-length': file.length,
        })
        res.write(file.subarray(0, -65536))
        await new Promise((resolve) => holds.get(path).push(resolve))
        res.end(file.subarray(-65536))
        return true
      }
      if (holds.has(path)) await new Promise((resolve) => holds.get(path).push(resolve))
    }
    if (fixtures.has(path)) return send(fixtures.get(path), metadata.headers[path])
    // Transparent HTTPS ingress to the real static server, including HEAD/ranges/304.
    const upstream = proxyRequest(
      new URL(req.url, sws),
      {
        method: req.method,
        headers: { ...req.headers, host: new URL(sws).host },
      },
      (response) => {
        res.writeHead(response.statusCode, response.headers)
        response.pipe(res)
      },
    )
    upstream.on('error', () => {
      if (!res.headersSent) res.writeHead(502)
      res.end()
    })
    req.pipe(upstream)
    return true
  }
  for (const [origin, route] of [
    [app, appRoute],
    [bridge, bridgeRoute],
    [ccdp, ccdpRoute],
  ])
    server(async (req, res) => {
      const path = new URL(req.url, 'https://localhost').pathname
      const send = (body, headers = {}, status = 200) => {
        const merged = new Headers({
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
        })
        for (const [key, value] of Object.entries(headers)) merged.set(key, value)
        res.writeHead(status, Object.fromEntries(merged))
        res.end(req.method === 'HEAD' ? undefined : body)
        return true
      }
      if (!['GET', 'HEAD'].includes(req.method)) return send('Method not allowed', {}, 405)
      try {
        if (await route(path, send, req, res)) return
      } catch (error) {
        // A harness fault, such as a missing build output, must not pass for a 404.
        console.error(`Harness failure on ${req.method} ${path}:`, error)
        if (res.headersSent) res.destroy()
        else send('Harness failure', {}, 500)
        return
      }
      send(
        '<!doctype html><title>Not found</title><p>Not found.</p>',
        { 'Content-Security-Policy': "default-src 'none'" },
        404,
      )
    }).listen(Number(new URL(origin).port), '127.0.0.1', () =>
      console.log(`Ceremony harness listening on ${origin}`),
    )
}

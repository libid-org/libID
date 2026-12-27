import { existsSync, readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const dir = dirname(fileURLToPath(import.meta.url))
const dist = join(dir, 'dist')

const harnessHtml = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>@libid/vault e2e harness</title>
</head>
<body>
  <button id="gesture-btn" type="button">Run</button>
  <script type="module">
    import * as vaultMod from '/dist/vault.js'
    import * as verifyMod from '/dist/verify.js'
    window.__vault = vaultMod
    window.__verify = verifyMod
    window.__gestureAction = null
    window.__gestureResult = null
    document.getElementById('gesture-btn').addEventListener('click', () => {
      if (typeof window.__gestureAction === 'function') {
        try {
          window.__gestureResult = Promise.resolve(window.__gestureAction())
        } catch (err) {
          window.__gestureResult = Promise.reject(err)
        }
      }
    })
    window.__ready = true
  </script>
</body>
</html>`

const server = createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://localhost:4591')
  if (url.pathname === '/health') {
    res.writeHead(200, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' })
    res.end('ok')
    return
  }
  if (url.pathname === '/' || url.pathname === '/index.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
    res.end(harnessHtml)
    return
  }
  if (url.pathname.startsWith('/dist/')) {
    const rel = url.pathname.slice('/dist/'.length)
    if (!rel.includes('..') && !rel.includes('/')) {
      const target = join(dist, rel)
      if (existsSync(target)) {
        res.writeHead(200, {
          'Content-Type': 'text/javascript; charset=utf-8',
          'Cache-Control': 'no-store',
        })
        res.end(readFileSync(target))
        return
      }
    }
  }
  res.writeHead(404)
  res.end('not found')
})

server.listen(4591, '127.0.0.1')

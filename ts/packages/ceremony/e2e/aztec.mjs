// Browsers load the CRS from the CCDP origin alone; bb.js's own loaders would ask Aztec's hosts.
// Every project reaches other hosts through this harness proxy. It tunnels each one unchanged,
// but refuses Aztec's CRS hosts and keeps what it refused, so tests can tell none was asked.

import { createServer } from 'node:http'
import { connect } from 'node:net'
import { aztecHosts } from '../build/testing.ts'

const aztec = (host) => aztecHosts.includes(host.toLowerCase())

/** Proxy on `port`; `refused()` lists the Aztec hosts and URLs it refused, in order. */
export function guardAztec(port) {
  const refused = []
  // A browser sends plain HTTP through a proxy with an absolute URL; the harness uses none.
  const proxy = createServer((req, res) => {
    if (URL.canParse(req.url) && aztec(new URL(req.url).hostname)) refused.push(req.url)
    res.writeHead(405).end()
  })
  proxy.on('connect', (req, client, head) => {
    const [host, port = '443'] = req.url.split(':')
    client.on('error', () => {})
    if (aztec(host)) {
      refused.push(host)
      client.end('HTTP/1.1 403 Forbidden\r\n\r\n')
      return
    }
    const upstream = connect(Number(port), host, () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head.length) upstream.write(head)
      upstream.pipe(client).pipe(upstream)
    })
    upstream.on('error', () => client.destroy())
  })
  proxy.listen(port, '127.0.0.1')
  return { refused: () => [...refused] }
}

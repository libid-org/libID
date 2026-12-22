// Pages answer Accept: text/markdown with llms.txt for `/` and the build's
// Markdown twin (`/specs/ccdp/` -> `/specs/ccdp.md`) elsewhere, else HTML.
async function page(request, env, url) {
  // ponytail: presence check like Cloudflare's Markdown for Agents; q-values ignored.
  if (request.headers.get('Accept')?.includes('text/markdown')) {
    const path = url.pathname === '/' ? '/llms.txt' : `${url.pathname.slice(0, -1)}.md`;
    const markdown = await env.ASSETS.fetch(new Request(new URL(path, url), request));
    if (markdown.ok) return varies(markdown, 'text/markdown; charset=utf-8');
  }
  return varies(await env.ASSETS.fetch(request));
}

function varies(response, type) {
  const result = new Response(response.body, response);
  result.headers.append('Vary', 'Accept');
  if (type) result.headers.set('Content-Type', type);
  return result;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/p/client.js') {
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return new Response(null, { status: 405, headers: { Allow: 'GET, HEAD' } });
      }
      try {
        const response = await fetch('https://static.cloudflareinsights.com/beacon.min.js', {
          redirect: 'manual',
          cf: { cacheEverything: true, cacheTtl: 3600 },
        });
        if (!response.ok) return new Response(null, { status: 502 });
        return new Response(request.method === 'HEAD' ? null : response.body, {
          headers: {
            'Content-Type': 'application/javascript; charset=utf-8',
            'Cache-Control': 'public, max-age=3600',
          },
        });
      } catch {
        return new Response(null, { status: 502 });
      }
    }
    const cloudflare = url.pathname === '/p/measure';
    if (url.pathname !== '/p/event' && !cloudflare) {
      return url.pathname.endsWith('/') ? page(request, env, url) : env.ASSETS.fetch(request);
    }
    if (request.method !== 'POST') {
      return new Response(null, { status: 405, headers: { Allow: 'POST' } });
    }

    // Forward only analytics headers, never site cookies or credentials.
    const headers = new Headers({
      'Content-Type': request.headers.get('Content-Type') || 'text/plain',
      'User-Agent': request.headers.get('User-Agent') || '',
    });
    const ip = request.headers.get('CF-Connecting-IP');
    if (ip) headers.set('X-Forwarded-For', ip);
    if (cloudflare) {
      if (ip) headers.set('X-Real-IP', ip);
      // Cloudflare validates the site origin; page URLs stay in the beacon payload.
      headers.set('Origin', url.origin);
      headers.set('Referer', `${url.origin}/`);
    }

    try {
      return await fetch(cloudflare
        ? new URL('/cdn-cgi/rum', url).href
        : 'https://plausible.io/api/event', {
        method: 'POST',
        headers,
        body: request.body,
        redirect: 'manual',
      });
    } catch {
      return new Response(null, { status: 502 });
    }
  },
};

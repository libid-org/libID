---
title: Privacy
description: What the lib.id website records about visitors, which services process it, and where the libID protocol's own privacy properties are specified.
---

This page covers the lib.id website. The site has no accounts and sets no
cookies.

## Analytics

On `lib.id` and `www.lib.id`, pages load two cookieless analytics services:
[Plausible Analytics](https://plausible.io/data-policy) and
[Cloudflare Web Analytics](https://www.cloudflare.com/web-analytics/). They
record page views with the page address and referrer, clicks on outbound
links, file downloads, form submissions, pages not found, and page-load
timings.

Both send their events to lib.id first (`/p/event` and `/p/measure`), and lib.id
passes them on. It forwards only the event itself, its content type, your
browser's User-Agent, and your IP address, never cookies or credentials.
Plausible and Cloudflare process that data under their own policies, linked
above. Branch previews and local builds load no analytics.

## Hosting and search

[Cloudflare](https://www.cloudflare.com/privacypolicy/) serves the site, so it
processes each request, including your IP address, to deliver the page and
protect the site. Site search runs in your browser with Pagefind: it downloads
index files from lib.id and does not send your query. Agents that query
`/.well-known/search` send their query to Cloudflare's search service.

Your light or dark theme choice stays in your browser's local storage as
`libid-theme`.

## The protocol and packages

libID's packages run inside the applications that use them, and those
applications decide what they record. How the protocol limits what ledgers and
services learn about an identity is specified, not summarized here: see
security property SP-PRIV-01 in the
[common ceremony rules](/specs/ceremony-common/).

Questions about this page: see [Contact](/contact/).

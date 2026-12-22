import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import type { Rollup } from 'vite'
import type { AssetRequest, ExternalAsset } from '../src/assets/index.ts'
import {
  assetKey,
  CALLBACK_PATH,
  OPENER_CAUSES,
  openerCausePath,
  requestKey,
  route,
  VERSIONS_PATH,
} from '../src/assets/keys.ts'
import { messages, popupErrorMessages } from '../src/ccdp/uiMessages.ts'
import type { AssetManifest } from './assetPlugin.ts'
import type { ResolvedAssets } from './assets.ts'
import { externalRequest, mediaType, resolveAssets } from './assets.ts'
import type { BundleNode } from './bundle.ts'
import { bundle } from './bundle.ts'
import { captureFragment } from './fragment.ts'
import { sameRecord, swapInto } from './output.ts'
import type { ResponseProfile } from './profiles.ts'
import { emittedProfile, responseHeaders } from './profiles.ts'
import { artifactsDir, hash, outputDirectory } from './sources.ts'
import {
  callbackStyles,
  documentFontBytes,
  documentFontLicense,
  documentFontLicensePath,
  documentFontPath,
  documentStyles,
} from './styles.ts'
import { errorHeaders, type PublicRecord, wireBytes, writeDistribution } from './sws.ts'
import { catalogVersions, proverPair, publishableVersions } from './versions.ts'

export type DistributionMetadata = AssetManifest & {
  headers: Record<string, Record<string, string>>
  graph: Record<string, BundleNode>
  files: Record<string, string>
}

type Records = Map<string, PublicRecord>

/** One request per exact URL and Range, first occurrence first. */
const unique = (requests: AssetRequest[]) => [
  ...new Map(requests.map((r) => [requestKey(r), r])).values(),
]

const body = (item: Rollup.OutputChunk | Rollup.OutputAsset) =>
  item.type === 'chunk' ? item.code : item.source

/** Inline code cannot end its script element early. */
const inlineScript = (code: string) => code.replace(/<\/script/gi, '<\\/script')

/** The wordmark; like `view` in ui.ts, it opens lib.id in a new tab, never in the popup. */
const logo = `<a class="libid-logo" href="${messages.brandUrl}" target="_blank" rel="noopener noreferrer" aria-label="${messages.brandLink}">${messages.brand}</a>`

/** A document's first paint, before its script runs; mirrors `view` and `eventView` in ui.ts. */
const shell = (label: string) =>
  `<main id="libid-root">${logo}<p role="status">${label}</p><progress aria-label="${messages.progress}"></progress></main>`

// Fetch the font alongside the document, before the stylesheet's first use asks for it.
const fontPreload = `<link rel="preload" href="${documentFontPath}" as="font" type="font/woff2" crossorigin>`

const modulePreloads = (paths: readonly string[]) =>
  paths.map((path) => `<link rel="modulepreload" href="${path}">`).join('')

const page = (
  title: string,
  content: string,
  styles = documentStyles,
  preloads: readonly string[] = [],
) =>
  `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>${styles === documentStyles ? fontPreload : ''}${modulePreloads(preloads)}<style>${styles}</style><body>${content}</body></html>`

/** Static module imports reachable from `entry` (excluding lazy/dynamic platform provers). */
function staticImports(
  output: readonly (Rollup.OutputChunk | Rollup.OutputAsset)[],
  entry: Rollup.OutputChunk,
): string[] {
  const chunks = new Map(
    output
      .filter((item): item is Rollup.OutputChunk => item.type === 'chunk')
      .map((chunk) => [chunk.fileName, chunk]),
  )
  const seen = new Set<string>()
  const visit = (file: string) => {
    if (seen.has(file)) return
    seen.add(file)
    for (const next of chunks.get(file)?.imports ?? []) visit(next)
  }
  for (const file of entry.imports) visit(file)
  return [...seen].map((file) => `/${file}`)
}

/**
 * Each profile's declared assets and its platform entry's emitted closure, then the allowlist.
 * The closure stops at other platforms' provers: the prover table reaches every one of them
 * lazily, but a run loads only its own.
 */
async function assetManifest(
  data: ResolvedAssets,
  graph: ReadonlyMap<string, BundleNode>,
  entries: ReadonlyMap<string, string>,
  documentImports: readonly string[],
  records: Records,
  external: readonly ExternalAsset[],
): Promise<AssetManifest> {
  const closure = (profile: string, file: string, set = new Set<string>()): Set<string> => {
    const pair = proverPair(graph.get(file)?.entry ?? null)
    if (set.has(file) || (pair !== undefined && pair !== profile)) return set
    set.add(file)
    for (const next of graph.get(file)?.dependencies ?? [])
      closure(profile, next.replace(/^\//, ''), set)
    return set
  }
  const local = (url: string): AssetRequest => {
    const record = records.get(url)
    if (!record) throw new Error(`Unindexed dependency: ${url}`)
    return { url, bytes: record.bytes.length, mime: record.headers['content-type'].split(';')[0] }
  }
  // An external request the build copied is fetched from that copy.
  const remote = (asset: ExternalAsset): AssetRequest => {
    const request = externalRequest(asset)
    const mirror = data.mirrors[requestKey(request)]
    return mirror ? { ...request, mirror } : request
  }
  const requestsByProfile: Record<string, AssetRequest[]> = {}
  for (const [profile, assets] of Object.entries(data.profiles)) {
    const entry = entries.get(profile)
    if (!entry) throw new Error(`Missing emitted platform entry: ${profile}`)
    const files = closure(profile, entry)
    // The Prover document inlines its entry, so everything that entry imports loads first.
    for (const file of documentImports) closure(profile, file, files)
    const declared = assets.map((a) => (a.isExternal ? remote(a) : local(data.urls[assetKey(a)])))
    // Its other declared assets wait for those marked first; the code is small and goes along.
    const first = assets.map((a) => !a.isExternal && a.first === true)
    const later = new Set(
      declared.filter((_, i) => first.includes(true) && !first[i]).map(requestKey),
    )
    requestsByProfile[profile] = await Promise.all(
      unique([...declared, ...[...files].map((file) => local(`/${file}`))]).map(async (r) => {
        if (!later.size) return r
        // Compare a decoded suffix to a compressed restart. Only a resumed first-wave
        // file needs a digest. Later requests use the same wire estimate for pausing.
        const path = r.mirror ?? r.url
        const record = records.get(path)
        const wire = record && (await wireBytes(path, record.bytes))
        if (later.has(requestKey(r))) return { ...r, later: true as const, wire }
        return record ? { ...r, wire, sha256: hash(record.bytes) } : r
      }),
    )
  }
  const allowedRequests = unique([
    ...Object.values(requestsByProfile)
      .flat()
      .map(({ later: _, wire: __, sha256: ___, ...request }) => request),
    ...external.flatMap((a) => (a.fallback ?? []).map((url) => ({ ...remote(a), url }))),
  ])
  return { requestsByProfile, allowedRequests }
}

/** Every public resource with its policy; a path gets one record, or the same one again. */
class PublicTree {
  readonly records: Records = new Map()
  readonly options: { externalOrigins: string[] }

  constructor(externalOrigins: string[]) {
    this.options = { externalOrigins }
  }

  // Header names are normalized once, to the lowercase `Headers` form, so records compare directly.
  put(
    path: string,
    content: string | Uint8Array,
    policy: ResponseProfile | Record<string, string>,
  ) {
    const headers = new Headers(
      typeof policy === 'string' ? responseHeaders(policy, this.options) : policy,
    )
    if (policy === 'asset') headers.set('Content-Type', mediaType(path))
    const record = { bytes: Buffer.from(content), headers: Object.fromEntries(headers) }
    const old = this.records.get(path)
    if (old && !sameRecord(old, record)) throw new Error(`Conflicting output: ${path}`)
    this.records.set(path, record)
  }

  /** A document inlining the fragment capture and its module entry. */
  document(path: string, code: string, profile: ResponseProfile, preloads: readonly string[] = []) {
    const scripts = [captureFragment(path), code].map(inlineScript)
    const label = profile === 'prefetch' ? messages.preparation : messages.proofPreparation
    this.put(
      path,
      page(
        messages.brand,
        `${shell(label)}<script>${scripts[0]}</script><script type="module">${scripts[1]}</script>`,
        documentStyles,
        preloads,
      ),
      responseHeaders(profile, { ...this.options, inline: scripts }),
    )
  }
}

/** Return the single entry chunk of a self-contained bundle, rejecting emitted assets or imports. */
function singleEntry(output: readonly (Rollup.OutputChunk | Rollup.OutputAsset)[], name: string) {
  if (output.length !== 1 || output[0].type !== 'chunk' || !output[0].isEntry)
    throw new Error(`${name} must be self-contained`)
  if (output[0].imports.length || output[0].dynamicImports.length)
    throw new Error(`${name} must have no external dependencies`)
  return output[0].code
}

/** Resolve assets, bundle the documents and record every public resource with its policy. */
async function buildDistribution({
  keepCircuitDebugSymbols = false,
}: {
  keepCircuitDebugSymbols?: boolean
} = {}) {
  const data = await resolveAssets({ keepCircuitDebugSymbols })
  const external = Object.values(data.profiles)
    .flat()
    .filter((a) => a.isExternal === true)
  const tree = new PublicTree([
    ...new Set(
      external.flatMap((a) => [a.source, ...(a.fallback ?? [])].map((u) => new URL(u).origin)),
    ),
  ])
  const { records, options } = tree
  tree.put(documentFontPath, documentFontBytes, 'asset')
  tree.put(documentFontLicensePath, documentFontLicense, 'asset')
  for (const [path, record] of data.local) tree.put(path, record.bytes, record.headers)
  const [prover, callback, openerCause] = await Promise.all([
    bundle('src/ccdp/documents/prover.ts', data, {
      invoke: 'startProver',
      fragment: true,
    }),
    bundle('src/ccdp/documents/callback.ts', data, {
      selfContained: true,
      invoke: 'startCallback',
    }),
    bundle('src/ccdp/documents/openerCause.ts', data, {
      selfContained: true,
      invoke: 'startOpenerCause',
    }),
  ])
  // Every prover the Prover can load is its own emitted chunk; the published set comes from them.
  const proverEntries = new Map<string, string>()
  for (const [file, node] of prover.graph) {
    const pair = proverPair(node.entry)
    if (pair) proverEntries.set(pair, file)
  }
  const versions = publishableVersions(
    await catalogVersions(),
    proverEntries.keys(),
    Object.keys(data.profiles),
  )
  for (const item of prover.output) {
    if (item.type !== 'chunk' || !item.isEntry)
      tree.put(`/${item.fileName}`, body(item), emittedProfile(item.fileName, prover))
  }
  const primary = prover.output.find(
    (o): o is Rollup.OutputChunk => o.type === 'chunk' && o.isEntry,
  )
  if (!primary) throw new Error('Missing Prover entry')
  const manifest = await assetManifest(
    data,
    prover.graph,
    proverEntries,
    primary.imports,
    records,
    external,
  )
  // Every published pair has an emitted prover and asset profile.
  const proverPreloads = staticImports(prover.output, primary)
  tree.put(VERSIONS_PATH, JSON.stringify(versions), 'versions')
  tree.document(route('prover'), primary.code, 'prover', proverPreloads)
  tree.document(route('prover/fallback'), primary.code, 'proverFallback', proverPreloads)
  const callbackCode = inlineScript(singleEntry(callback.output, 'Callback'))
  tree.put(
    CALLBACK_PATH,
    page(
      messages.brand,
      `${shell(messages.proofPreparation)}<script id="libid-callback-config" type="application/json">__LIBID_CALLBACK_CONFIG__</script><script type="module">${callbackCode}</script>`,
      callbackStyles,
    ),
    responseHeaders('callback', { ...options, inline: [callbackCode] }),
  )
  // The same failure under each cause's path; its first paint already shows it.
  const openerCauseCode = inlineScript(singleEntry(openerCause.output, 'Opener cause'))
  const failure = messages.returnToApplication(popupErrorMessages['fallback-unavailable'])
  for (const cause of OPENER_CAUSES)
    tree.put(
      openerCausePath(cause),
      page(
        messages.brand,
        `<main id="libid-root">${logo}<p role="status">${failure}</p></main><script type="module">${openerCauseCode}</script>`,
      ),
      responseHeaders('openerCause', { ...options, inline: [openerCauseCode] }),
    )
  // Hash the final, self-contained bytes before building the Prefetch that pins them.
  const worker = await bundle('src/assets/worker.entry.ts', data, {
    selfContained: true,
    manifest,
  })
  const code = singleEntry(worker.output, 'The root worker')
  const rootWorkerUrl = `/ccdp/worker.${hash(code)}.js`
  tree.put(rootWorkerUrl, code, 'worker')
  const prefetch = await bundle('src/ccdp/documents/prefetch.ts', data, {
    selfContained: true,
    invoke: 'startPrefetch',
    fragment: true,
    rootWorkerUrl,
  })
  tree.document(route('prefetch'), singleEntry(prefetch.output, 'Prefetch'), 'prefetch')
  // The page every 404 serves; requested directly it declares the same error policy.
  tree.put(
    '/404.html',
    page(messages.notFoundTitle, `<main id="libid-root">${logo}<p>${messages.notFound}</p></main>`),
    {
      'Content-Type': 'text/html; charset=utf-8',
      ...errorHeaders,
    },
  )
  return { records, manifest, graph: prover.graph }
}

/** Build into a staging tree beside `--out-dir` and swap it in whole once it is complete. */
async function main() {
  const { values } = parseArgs({
    options: {
      'out-dir': { type: 'string' },
      'circuit-debug-symbols': { type: 'boolean', default: false },
    },
    strict: true,
  })
  const keepCircuitDebugSymbols =
    values['circuit-debug-symbols'] || process.env.CEREMONY_CIRCUIT_DEBUG_SYMBOLS === '1'
  const out = outputDirectory(values['out-dir'] ?? artifactsDir)
  const staging = `${out}.building`
  mkdirSync(join(staging, 'public'), { recursive: true })
  try {
    const { records, manifest, graph } = await buildDistribution({ keepCircuitDebugSymbols })
    const files = await writeDistribution(staging, records)
    // Graph metadata stays outside public/: tests and e2e read it; it is never served.
    writeFileSync(
      join(staging, 'distribution-graph.json'),
      JSON.stringify({
        files,
        ...manifest,
        headers: Object.fromEntries([...records].map(([p, r]) => [p, r.headers])),
        graph: Object.fromEntries(graph),
      } satisfies DistributionMetadata),
    )
    swapInto(staging, out)
    console.log(`Built ${records.size} public resources in ${out}`)
  } catch (error) {
    rmSync(staging, { recursive: true, force: true })
    throw error
  }
}

if (import.meta.main) await main()

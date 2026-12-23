import { readFileSync } from 'node:fs'
import { findPackageJSON } from 'node:module'
import { dirname, extname, join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import * as headers from '../src/assets/headers.ts'
import type { Asset, AssetRequest, ExternalAsset, LocalAsset } from '../src/assets/index.ts'
import { ASSETS_PREFIX, assetKey, requestKey } from '../src/assets/keys.ts'
import { G1_POINT_BYTES } from '../src/barretenberg/parameters.ts'
import { parseArchive, safePath, selectMember } from './archive.ts'
import { assetPlugin } from './assetPlugin.ts'
import { importSource } from './bundle.ts'
import { validateCircuitCapacity } from './circuits.ts'
import { parseCsp } from './profiles.ts'
import { hash, packageDir, readSource } from './sources.ts'
import type { PublicRecord } from './sws.ts'

export function loadAssetCatalog() {
  return importSource<{
    profiles: Record<string, readonly Asset[]>
    circuits: readonly LocalAsset[]
  }>(join(packageDir, 'src/platforms/platforms.assets.ts'), [assetPlugin()])
}

const mediaTypes: Readonly<Record<string, string>> = {
  '.js': headers.javascript['Content-Type'],
  '.mjs': headers.javascript['Content-Type'],
  '.wasm': headers.wasm['Content-Type'],
  '.json': headers.json['Content-Type'],
  '.html': headers.documentHeaders['Content-Type'],
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
}

export const mediaType = (path: string): string =>
  mediaTypes[extname(path)] ?? 'application/octet-stream'

/** Declared headers are well-formed, unique and leave representation metadata to SWS. */
export function checkDeclaredHeaders(policy: Readonly<Record<string, string>>): void {
  const seen = new Set<string>()
  for (const [name, value] of Object.entries(policy)) {
    const lower = name.toLowerCase()
    if (
      seen.has(lower) ||
      ['etag', 'last-modified', 'content-length', 'content-encoding', 'content-range'].includes(
        lower,
      )
    )
      throw new Error(`Invalid declared header: ${name}`)
    seen.add(lower)
    if (!/^[!#$%&'*+.^_`|~0-9a-z-]+$/i.test(name) || /[\r\n\0]/.test(value))
      throw new Error('Invalid header')
  }
}

export function assetHeaders(path: string, policy: Readonly<Record<string, string>> = {}) {
  checkDeclaredHeaders(policy)
  const merged = new Headers({ ...headers.immutable, 'Content-Type': mediaType(path) })
  for (const [name, value] of Object.entries(policy)) merged.set(name, value)
  for (const [name, value] of Object.entries(headers.immutable))
    if (merged.get(name) !== value) throw new Error(`Asset policy weakened: ${name}`)
  if (merged.get('Content-Type') !== mediaType(path))
    throw new Error(`Wrong asset media type: ${path}`)
  const policyCsp = merged.get('Content-Security-Policy')
  if (policyCsp || merged.has('Cross-Origin-Embedder-Policy')) {
    if (!policyCsp || merged.get('Cross-Origin-Embedder-Policy') !== 'require-corp')
      throw new Error('Worker isolation policy missing')
    validateWorkerCsp(policyCsp)
  }
  return Object.fromEntries(merged)
}

/** A declared worker CSP keeps the locked-down base and admits only same-origin WASM code. */
function validateWorkerCsp(policy: string): void {
  const directives = parseCsp(policy)
  for (const name of ['default-src', 'object-src', 'base-uri', 'form-action', 'frame-ancestors'])
    if (directives.get(name)?.join(' ') !== "'none'") throw new Error('Worker CSP base weakened')
  const scripts = directives.get('script-src') ?? []
  const workers = directives.get('worker-src') ?? []
  if (
    !scripts.includes("'self'") ||
    !scripts.includes("'wasm-unsafe-eval'") ||
    scripts.some((s) => !["'self'", "'wasm-unsafe-eval'"].includes(s)) ||
    !workers.length ||
    workers.some((s) => !["'none'", "'self'", 'blob:'].includes(s)) ||
    (workers.includes("'none'") && workers.length !== 1)
  )
    throw new Error('Worker code policy weakened')
}

export function externalRequest(asset: ExternalAsset): AssetRequest {
  for (const source of [asset.source, ...(asset.fallback ?? [])]) {
    const url = new URL(source)
    if (url.protocol !== 'https:' || url.username || url.password || url.hash)
      throw new Error('Invalid external URL')
  }
  let bytes = asset.bytes
  if (asset.range) {
    const match = /^bytes=(0|[1-9][0-9]*)-(0|[1-9][0-9]*)$/.exec(asset.range)
    if (!match) throw new Error('Invalid external range')
    const size = Number(match[2]) - Number(match[1]) + 1
    if (
      !Number.isSafeInteger(Number(match[2])) ||
      size <= 0 ||
      (bytes !== undefined && bytes !== size)
    )
      throw new Error('Invalid external range size')
    bytes = size
  }
  if (bytes !== undefined && (!Number.isSafeInteger(bytes) || bytes <= 0))
    throw new Error('Invalid external size')
  return { url: asset.source, range: asset.range, bytes }
}

/** An installed package file, read from its package root. */
function installedFile(source: string): Buffer {
  const path = source.slice(4)
  const parts = path.split('/')
  const pkg = path.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]
  const manifest = findPackageJSON(pkg, import.meta.url)
  if (!manifest) throw new Error('Package root missing')
  return readFileSync(join(dirname(manifest), safePath(path.slice(pkg.length + 1))))
}

/** WASM resources have decoded bodies; HTTP compression belongs to the static server. */
const decoded = (path: string, bytes: Buffer): Buffer =>
  path.endsWith('.wasm') && bytes[0] === 0x1f && bytes[1] === 0x8b ? gunzipSync(bytes) : bytes

/** Strip compiler debug tables unused during witness/proof generation from a circuit artifact. */
function stripCircuitDebugInfo(bytes: Buffer): Buffer {
  const parsed = JSON.parse(bytes.toString('utf8')) as Record<string, unknown>
  delete parsed.debug_symbols
  delete parsed.file_map
  return Buffer.from(JSON.stringify(parsed))
}

/** Insert a short hash of the served bytes as a directory segment before the filename. */
function contentHashedPath(path: string, bytes: Buffer): string {
  const slash = path.lastIndexOf('/')
  return `${path.slice(0, slash)}/${hash(bytes).slice(0, 12)}${path.slice(slash)}`
}

/**
 * The bytes an installed file serves name its path, not its package version. A dependency bump
 * that ships the same bytes, even gzipped anew, keeps the URL and every cached copy.
 */
export function installedAsset(mount: string, packaged: Buffer) {
  const path = `${ASSETS_PREFIX}${safePath(mount)}`
  const bytes = decoded(path, packaged)
  return { path: contentHashedPath(path, bytes), bytes }
}

/** Scheduling belongs to the profile. Keep every other field, including pins and policies. */
export function uniqueDeclarations(assets: readonly Asset[]): Asset[] {
  const seen = new Set<string>()
  return assets.filter((asset) => {
    const key = JSON.stringify({ ...asset, first: undefined })
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

/** Resolve a catalog's unique declarations, stripping debug tables only from the named circuits. */
export async function resolveDeclarations(
  declarations: readonly Asset[],
  stripDebugFrom: readonly LocalAsset[] = [],
) {
  const urls: Record<string, string> = {}
  const moduleUrls: Record<string, string> = {}
  const local = new Map<string, PublicRecord>()
  const mirrors: Record<string, string> = {}
  const mounts = new Map<string, string>()
  const register = (path: string, bytes: Buffer, policy: Record<string, string>) => {
    const old = local.get(path)
    if (old && JSON.stringify(old.headers) !== JSON.stringify(policy))
      throw new Error(`Conflicting asset policy: ${path}`)
    bytes = decoded(path, bytes)
    if (old && !old.bytes.equals(bytes)) throw new Error(`Conflicting asset body: ${path}`)
    local.set(path, { bytes, headers: policy })
  }
  // A single read can supply multiple mounts, including an archive and its selected members.
  const sources = new Map<string, Promise<Buffer>>()
  const archives = new Map<Promise<Buffer>, Promise<Map<string, Buffer>>>()
  const lastByOrigin = new Map<string, Promise<Buffer>>()
  const prefixes = new Map<string, Buffer>()
  const read = (asset: Asset, prefixSize?: number) => {
    const range = asset.isExternal ? asset.range : undefined
    const key = JSON.stringify([asset.source, asset.sha256, range])
    const existing = sources.get(key)
    if (existing) return existing
    // Overlap origins, keeping each origin to one transfer through body reads and retries.
    const origin = asset.source.startsWith('https:') ? new URL(asset.source).origin : undefined
    const previous = origin && lastByOrigin.get(origin)
    const load = async () => {
      if (!prefixSize) return readSource(asset.source, asset.sha256, range)
      // Earlier reads on this origin have settled. The larger G1 range can supply a shorter one.
      const earlier = prefixes.get(asset.source)
      const prefix =
        earlier && earlier.length > prefixSize ? earlier.subarray(0, prefixSize) : undefined
      const bytes = await readSource(asset.source, asset.sha256, range, prefix)
      if (!earlier || bytes.length > earlier.length) prefixes.set(asset.source, bytes)
      return bytes
    }
    const bytes = previous ? previous.then(load) : load()
    if (origin) lastByOrigin.set(origin, bytes)
    sources.set(key, bytes)
    return bytes
  }
  const resolve = async (asset: Asset) => {
    if (asset.isExternal) {
      const request = externalRequest(asset)
      if (asset.sha256 === undefined) return
      const name = asset.source.slice(asset.source.lastIndexOf('/') + 1)
      const path = `${ASSETS_PREFIX}mirror/${asset.sha256.slice('sha256:'.length)}/${safePath(name)}`
      const prefixSize = request.range?.startsWith('bytes=0-') ? request.bytes : undefined
      return { path, bytes: await read(asset, prefixSize), request }
    }
    let path: string
    let bytes: Buffer
    if (asset.member !== undefined) {
      // Reserve mounts in declaration order before awaiting any bytes.
      safePath(asset.mount)
      if (mounts.has(asset.mount) && mounts.get(asset.mount) !== asset.source)
        throw new Error('Conflicting archive mount')
      if (
        [...mounts.keys()].some(
          (mount) => mount.startsWith(`${asset.mount}/`) || asset.mount.startsWith(`${mount}/`),
        )
      )
        throw new Error('Overlapping archive mounts')
      mounts.set(asset.mount, asset.source)
      const archive = read(asset)
      if (!archives.has(archive)) archives.set(archive, archive.then(parseArchive))
      const files = await archives.get(archive)!
      const member = selectMember(files, asset.member)
      path = `${ASSETS_PREFIX}${asset.mount}/${member}`
      bytes = files.get(member)!
    } else if (asset.source.startsWith('npm:')) {
      const installed = installedAsset(asset.mount, installedFile(asset.source))
      return { path: installed.path, bytes: installed.bytes, asset }
    } else {
      path = `${ASSETS_PREFIX}${safePath(asset.mount)}`
      bytes = await read(asset)
    }
    if (stripDebugFrom.includes(asset)) {
      bytes = stripCircuitDebugInfo(bytes)
      // Transformed circuit bytes publish at a fresh immutable URL while keeping their filename.
      path = contentHashedPath(path, bytes)
    }
    return { path, bytes, asset }
  }

  // Start independent reads together. Commit results and report failures in declaration order
  // so the network cannot change the manifest, collision checks or first error.
  for (const result of await Promise.allSettled(declarations.map(resolve))) {
    if (result.status === 'rejected') throw result.reason
    if (!result.value) continue
    const { path, bytes, asset, request } = result.value
    register(path, bytes, assetHeaders(path, asset?.headers))
    if (request) {
      mirrors[requestKey(request)] = path
      continue
    }
    // Content-named files at one mount publish at different paths; refuse what one URL cannot name.
    const key = assetKey(asset)
    if (urls[key] !== undefined && urls[key] !== path)
      throw new Error(`Conflicting asset mount: ${key}`)
    urls[key] = path
    for (const module of asset.bundledUrlModules ?? []) moduleUrls[module] = path
  }
  return { urls, moduleUrls, local, mirrors }
}

export async function resolveAssets({
  keepCircuitDebugSymbols = false,
}: {
  /** Retain Noir `debug_symbols` and `file_map` for local DevTools debugging (off by default). */
  keepCircuitDebugSymbols?: boolean
} = {}) {
  const { profiles, circuits: circuitAssets } = await loadAssetCatalog()
  const declarations = uniqueDeclarations(Object.values(profiles).flat())
  const { local, urls, moduleUrls, mirrors } = await resolveDeclarations(
    declarations,
    keepCircuitDebugSymbols ? [] : circuitAssets,
  )
  // Each profile proves one circuit under the one G1 range it fetches.
  const circuits = new Map<string, { bytes: Buffer; srsPoints: number }>()
  for (const [profile, assets] of Object.entries(profiles)) {
    const circuit = assets.filter(
      (a): a is LocalAsset => !a.isExternal && circuitAssets.includes(a),
    )
    const g1 = assets.filter(
      (a): a is ExternalAsset => a.isExternal === true && a.source.endsWith('/g1_compressed.dat'),
    )
    if (circuit.length !== 1 || g1.length !== 1)
      throw new Error(`Profile needs one circuit and one G1 range: ${profile}`)
    const srsPoints = externalRequest(g1[0]).bytes! / G1_POINT_BYTES
    circuits.set(profile, { bytes: local.get(urls[assetKey(circuit[0])])!.bytes, srsPoints })
  }
  await validateCircuitCapacity(circuits)
  const bodyHashes: Record<string, string> = {}
  for (const [path, { bytes }] of local) bodyHashes[path] = hash(bytes)
  return { urls, moduleUrls, profiles, local, bodyHashes, mirrors }
}

export type ResolvedAssets = Awaited<ReturnType<typeof resolveAssets>>

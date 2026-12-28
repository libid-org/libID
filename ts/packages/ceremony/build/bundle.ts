import { dirname, join } from 'node:path'
import type { ESTree, Plugin, Rollup } from 'vite'
import { build } from 'vite'
import { ASSETS_PREFIX } from '../src/assets/keys.ts'
import { type AssetManifest, assetPlugin } from './assetPlugin.ts'
import type { ResolvedAssets } from './assets.ts'
import { applyEdits, type Edit, parseModule, replacement, walk } from './ast.ts'
import { consumeFragment } from './fragment.ts'
import { policyId, workerUrl } from './profiles.ts'
import { hash, packageDir } from './sources.ts'

/**
 * Import a `src` module into this Node process. Only the bundler maps the sources'
 * `.js` specifiers back to `.ts`, serves their `virtual:` modules and compiles their
 * parameter properties, so the module is compiled into one self-contained chunk and
 * loaded from a data URL. Importing `dist/` instead would read whatever tsc last built.
 */
export async function importSource<T>(entry: string, plugins: Plugin[] = []): Promise<T> {
  const result = await build({
    configFile: false,
    logLevel: 'silent',
    plugins,
    build: { write: false, minify: false, lib: { entry, formats: ['es'] } },
  })
  const output = ((Array.isArray(result) ? result[0] : result) as Rollup.RollupOutput).output
  const code = output.find((o) => o.type === 'chunk')!
  return (await import(
    `data:text/javascript;base64,${Buffer.from(code.code).toString('base64')}`
  )) as T
}

export type BundleNode = {
  entry: string | null
  modules: string[]
  dependencies: string[]
}

/** A plugin named `name` serving `code` as the module `virtual:<name>`. */
const virtualModule = (name: string, code: string): Plugin => ({
  name,
  resolveId: (id) => (id === `virtual:${name}` ? `\0${id}` : undefined),
  load: (id) => (id === `\0virtual:${name}` ? code : undefined),
})

/** The literal of `new Worker(new URL('<literal>', import.meta.url))`, if `node` is one. */
function workerUrlLiteral({ callee, arguments: [url] }: ESTree.NewExpression): string | undefined {
  if (
    callee.type === 'Identifier' &&
    callee.name === 'Worker' &&
    url?.type === 'NewExpression' &&
    url.callee.type === 'Identifier' &&
    url.callee.name === 'URL' &&
    url.arguments[0]?.type === 'Literal' &&
    typeof url.arguments[0].value === 'string' &&
    url.arguments[1]?.type === 'MemberExpression' &&
    url.arguments[1].object?.type === 'MetaProperty'
  )
    return url.arguments[0].value
}

/** Make native Worker URL dependencies ordinary bundler edges, including dependency workers. */
function workerImports(): Plugin {
  return {
    name: 'ceremony-worker-imports',
    enforce: 'pre',
    async transform(source, id) {
      if (!source.includes('Worker') || id.includes('?')) return
      const parsed = await parseModule(this, source, id).catch(() => undefined)
      if (!parsed) return
      const edits: Edit[] = []
      const imports: string[] = []
      walk(parsed.ast, (node) => {
        if (node.type !== 'NewExpression') return
        const literal = workerUrlLiteral(node)
        if (literal === undefined) return
        const name = `__ceremonyWorker${imports.length}`
        imports.push(
          `import ${name} from ${JSON.stringify(`${join(dirname(id), literal)}${workerUrl}`)};`,
        )
        edits.push(replacement(node.arguments[0], name))
      })
      if (!edits.length) return
      return { code: `${imports.join('\n')}\n${applyEdits(parsed.code, edits)}`, map: null }
    },
  }
}

const polyfills = join(packageDir, 'src/polyfills.ts')
const polyfilled = /\b(?:Promise\.withResolvers|AbortSignal\.any|Response\.json)\b/

/** A CCDP module using an API `src/polyfills.ts` installs imports it first. */
function polyfillImports(): Plugin {
  return {
    name: 'ceremony-polyfills',
    transform(code, id) {
      // The package declares no side effects; the shim is nothing else.
      if (id === polyfills) return { code, map: null, moduleSideEffects: true }
      // One line keeps the module's line numbers.
      if (polyfilled.test(code))
        return { code: `import ${JSON.stringify(polyfills)};${code}`, map: null }
    },
  }
}

export async function bundle(
  entry: string,
  data: ResolvedAssets,
  {
    selfContained = false,
    invoke,
    fragment = false,
    manifest,
    rootWorkerUrl,
  }: {
    /** One inlined chunk without module groups or imports. */
    selfContained?: boolean
    /** The entry export the generated entry starts, with the captured launch fragment when `fragment`. */
    invoke?: string
    fragment?: boolean
    manifest?: AssetManifest
    /** Content-addressed Worker URL, supplied only when bundling Prefetch. */
    rootWorkerUrl?: string
  } = {},
) {
  const graph = new Map<string, BundleNode>()
  const workerFiles = new Set<string>()
  const record = (worker: boolean): Plugin => ({
    name: 'ceremony-emitted-graph',
    generateBundle(_, output) {
      for (const item of Object.values(output)) {
        // Only a worker build's own entry runs as a worker; its other chunks are modules.
        if (worker && item.type === 'chunk' && item.isEntry) workerFiles.add(item.fileName)
        if (item.type === 'chunk')
          graph.set(item.fileName, {
            entry: item.facadeModuleId,
            modules: Object.keys(item.modules),
            dependencies: [
              ...item.imports,
              ...item.dynamicImports,
              ...(item.viteMetadata?.importedAssets ?? []),
            ],
          })
      }
    },
  })
  const start = fragment ? consumeFragment(invoke!) : `${invoke}()`
  const plugins = (worker: boolean) => [
    workerImports(),
    polyfillImports(),
    virtualModule(
      'ceremony-entry',
      `import {${invoke}} from ${JSON.stringify(join(packageDir, entry))};${start}`,
    ),
    assetPlugin(data, manifest),
    ...(rootWorkerUrl
      ? [
          virtualModule(
            'ceremony-worker',
            `export const rootWorkerUrl=${JSON.stringify(rootWorkerUrl)};`,
          ),
        ]
      : []),
    record(worker),
  ]
  const assetName = (asset: Rollup.PreRenderedAsset) => {
    const digest = hash(asset.source)
    const owned = Object.entries(data.bodyHashes).find(([, bodyHash]) => bodyHash === digest)
    return owned ? owned[0].slice(1) : `${ASSETS_PREFIX.slice(1)}chunks/[name]-[hash][extname]`
  }
  // Only worker entry scripts carry worker CSP/COEP headers and live under the policy hash;
  // ordinary module chunks keep stable content-hashed URLs across worker policy changes.
  const chunkName = `${ASSETS_PREFIX.slice(1)}chunks/[name]-[hash].js`
  const workerEntryName = `${ASSETS_PREFIX.slice(1)}w-${policyId}/[name]-[hash].js`
  const output = { entryFileNames: chunkName, chunkFileNames: chunkName, assetFileNames: assetName }
  const workerOutput = {
    entryFileNames: workerEntryName,
    assetFileNames: assetName,
    codeSplitting: false,
  }
  const result = await build({
    configFile: false,
    root: packageDir,
    base: '/',
    logLevel: 'warn',
    plugins: plugins(false),
    worker: {
      format: 'es',
      plugins: () => plugins(true),
      rolldownOptions: { output: workerOutput },
    },
    build: {
      write: false,
      minify: true,
      target: 'es2022',
      assetsInlineLimit: 0,
      modulePreload: false,
      rolldownOptions: {
        input: invoke ? 'virtual:ceremony-entry' : join(packageDir, entry),
        preserveEntrySignatures: 'strict',
        output: {
          ...output,
          // Everything the entry imports statically is one cacheable chunk, its only import; the
          // bundler splits what the lazy platform provers share.
          codeSplitting: selfContained
            ? false
            : { groups: [{ name: 'document', tags: ['$initial'] }] },
        },
      },
    },
  })
  for (const node of graph.values())
    for (const module of node.modules) {
      if (module.endsWith(workerUrl)) {
        const child = [...graph.entries()].find(
          ([, v]) => v.entry === module.slice(0, -workerUrl.length),
        )
        if (!child) throw new Error(`Missing worker graph entry: ${module}`)
        node.dependencies.push(child[0])
      }
    }
  return {
    output: ((Array.isArray(result) ? result[0] : result) as Rollup.RollupOutput).output,
    graph,
    workerFiles,
  }
}

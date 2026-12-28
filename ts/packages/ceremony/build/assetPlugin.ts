import { dirname, join, resolve } from 'node:path'
import type { ESTree, Plugin } from 'vite'
import type { AssetRequest } from '../src/assets/index.ts'
import { assetKey } from '../src/assets/keys.ts'
import type { ResolvedAssets } from './assets.ts'
import { applyEdits, type Edit, parseModule, replacement, walk } from './ast.ts'
import { packageDir } from './sources.ts'

/** Exact request sets per profile and the Worker allowlist, derived from the emitted Prover. */
export type AssetManifest = {
  requestsByProfile: Record<string, AssetRequest[]>
  allowedRequests: AssetRequest[]
  /** The Prover documents by route, which only the root Worker's bundle embeds and serves. */
  documents?: Record<string, { body: string; headers: Record<string, string> }>
}

const stringLiteral = (node: ESTree.Node | undefined): string | undefined =>
  node?.type === 'Literal' && typeof node.value === 'string' ? node.value : undefined

/** Recognize named and namespace imports of this package's asset helpers. */
function assetImports(body: ESTree.Program['body'], id: string) {
  const namespaces = new Set<string>()
  const bindings = new Map<string, string>()
  for (const node of body) {
    if (
      node.type !== 'ImportDeclaration' ||
      resolve(dirname(id), node.source.value) !== join(packageDir, 'src/assets/index.js')
    )
      continue
    for (const spec of node.specifiers) {
      if (spec.type === 'ImportNamespaceSpecifier') namespaces.add(spec.local.name)
      if (spec.type === 'ImportSpecifier')
        bindings.set(
          spec.local.name,
          spec.imported.type === 'Identifier' ? spec.imported.name : spec.imported.value,
        )
    }
  }
  if (!namespaces.size && !bindings.size) return
  return (node: ESTree.Node): string | undefined => {
    if (node.type === 'Identifier') return bindings.get(node.name)
    if (
      node.type === 'MemberExpression' &&
      node.object.type === 'Identifier' &&
      namespaces.has(node.object.name) &&
      node.property.type === 'Identifier'
    )
      return node.property.name
  }
}

/** Without `manifest`, a bundle importing it fails to build instead of reading an empty one. */
export function assetPlugin(
  data?: Pick<ResolvedAssets, 'urls' | 'moduleUrls'>,
  manifest?: AssetManifest,
): Plugin {
  return {
    name: 'ceremony-assets',
    enforce: 'pre',
    async transform(source, id) {
      if (!data || !id.endsWith('.ts') || !source.includes('assets/index.js')) return
      const { code, ast } = await parseModule(this, source, id)
      const method = assetImports(ast.body, id)
      if (!method) return

      // A named archive and a chained archive(...).member(...) share the same call shape.
      const archives = new Map<string, ESTree.CallExpression>()
      const archive = (node: ESTree.Node) => {
        if (node.type === 'Identifier') return archives.get(node.name)
        if (node.type === 'CallExpression' && method(node.callee) === 'archive') return node
      }
      const lower = ({ callee, arguments: args }: ESTree.CallExpression) => {
        const name = method(callee)
        let url: string | undefined
        if (name === 'file' || name === 'archive') {
          if (args.length < 2) throw new Error('Missing resource source/mount')
          if (name === 'archive') return 'undefined'
          const mount = stringLiteral(args[1])
          if (mount !== undefined) url = data.urls[assetKey({ mount })]
          if (url === undefined)
            throw new Error(`Static local asset URL not resolved: ${mount ?? id}`)
        } else {
          if (
            callee.type !== 'MemberExpression' ||
            callee.property.type !== 'Identifier' ||
            callee.property.name !== 'member'
          )
            return
          const release = archive(callee.object)
          if (!release) return
          const mount = stringLiteral(release.arguments[1])
          const member = stringLiteral(args[0])
          if (mount !== undefined && member !== undefined)
            url = data.urls[assetKey({ mount, member })]
          if (url === undefined)
            throw new Error(
              `Static archive member URL not resolved: ${mount ?? id}/${member ?? ''}`,
            )
        }
        return `({url:${JSON.stringify(url)}})`
      }

      const edits: Edit[] = []
      walk(ast, (node, parent) => {
        if (
          node.type === 'VariableDeclarator' &&
          node.id.type === 'Identifier' &&
          node.init?.type === 'CallExpression' &&
          method(node.init.callee) === 'archive'
        ) {
          archives.set(node.id.name, node.init)
        } else if (node.type === 'CallExpression') {
          const text = lower(node)
          if (text === undefined) return
          edits.push(replacement(node, text))
          return false
        } else if (
          node.type === 'Property' &&
          node.key.type === 'Identifier' &&
          node.key.name === 'bundledUrlModules' &&
          parent?.type === 'ObjectExpression'
        ) {
          // Remove the build-only property and one adjacent comma.
          const props: readonly ESTree.Node[] = parent.properties
          const i = props.indexOf(node)
          const start = i ? props[i - 1].end : node.start
          const end = i === 0 && props.length > 1 ? props[1].start : node.end
          edits.push([start, end, ''])
          return false
        }
      })
      if (!edits.length) return
      return { code: applyEdits(code, edits), map: null }
    },
    resolveId(id) {
      if (id === 'virtual:ceremony-assets') return `\0${id}`
    },
    load(id) {
      for (const [module, url] of Object.entries(data?.moduleUrls ?? {}))
        if (id.endsWith(`/${module}`)) return `export default ${JSON.stringify(url)};`
      // Local URLs are lowered directly into their declaring modules; keep `urls` empty in built
      // bundles so no monolithic cross-platform URL map lands in shared.
      if (id === '\0virtual:ceremony-assets')
        return Object.entries({ urls: {}, ...manifest })
          .map(([k, v]) => `export const ${k}=${JSON.stringify(v)};`)
          .join('\n')
    },
    generateBundle(_, output) {
      if (!data) return
      const assetsIndex = join(packageDir, 'src/assets/index.ts')
      for (const item of Object.values(output)) {
        if (item.type !== 'chunk') continue
        const rendered = item.modules[assetsIndex]?.renderedExports ?? []
        const unlowered = rendered.filter((name) => name === 'file' || name === 'archive')
        if (unlowered.length)
          throw new Error(
            `Unlowered local asset declaration(s) (${unlowered.join(', ')}) survived in ${item.fileName}`,
          )
      }
    },
  }
}

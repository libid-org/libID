import { type ESTree, type Rollup, transformWithOxc } from 'vite'

export type Edit = readonly [start: number, end: number, replacement: string]

export function replacement(node: ESTree.Node, text: string): Edit {
  return [node.start, node.end, text]
}

/** Visit parents before children. Return false to skip a replaced subtree. */
export function walk(
  value: unknown,
  visit: (node: ESTree.Node, parent?: ESTree.Node) => false | undefined,
  parent?: ESTree.Node,
): void {
  if (!value || typeof value !== 'object') return
  if (Array.isArray(value)) {
    for (const child of value) walk(child, visit, parent)
    return
  }
  const node = value as ESTree.Node
  if (visit(node, parent) === false) return
  for (const child of Object.values(node)) walk(child, visit, node)
}

/** Apply non-overlapping edits back to front, so pending offsets stay valid. */
export function applyEdits(code: string, edits: Edit[]): string {
  for (const [start, end, text] of edits.sort((a, b) => b[0] - a[0]))
    code = code.slice(0, start) + text + code.slice(end)
  return code
}

/** Lower TypeScript to the ES2022 the bundler parses; other modules parse as they are. */
export async function parseModule(
  context: Pick<Rollup.PluginContext, 'parse'>,
  source: string,
  id: string,
): Promise<{ code: string; ast: ESTree.Program }> {
  const code = id.endsWith('.ts')
    ? (await transformWithOxc(source, id, { lang: 'ts', target: 'es2022' })).code
    : source
  return { code, ast: context.parse(code) }
}

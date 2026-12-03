import { getCollection } from 'astro:content';
import { specHref } from '../spec-markdown.mjs';

// Markdown twin of each Markdown page; worker.js serves it for Accept: text/markdown.
export async function getStaticPaths() {
  const pages = await getCollection('docs', ({ filePath }) => filePath?.endsWith('.md'));
  return pages.map(({ id, body, data }) => ({ params: { slug: id }, props: { body, title: data.title } }));
}

export function GET({ props }) {
  const body = props.body.trimStart();
  return new Response((body.startsWith('# ') ? '' : `# ${props.title}\n\n`) + body.replace(
    /(\]\(|^\[[^\]]+\]:\s*)([^\s)]+)/gm,
    (_, lead, url) => lead + specHref(url),
  ));
}

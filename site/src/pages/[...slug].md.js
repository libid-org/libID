import { getCollection } from 'astro:content';
import { specHref } from '../spec-markdown.mjs';

// Markdown twin of each spec page; worker.js serves it for Accept: text/markdown.
export async function getStaticPaths() {
  const specs = await getCollection('docs', ({ id }) => id.split('/')[0] === 'specs');
  return specs.map((entry) => ({ params: { slug: entry.id }, props: { body: entry.body } }));
}

export function GET({ props }) {
  return new Response(props.body.trimStart().replace(
    /(\]\(|^\[[^\]]+\]:\s*)([^\s)]+)/gm,
    (_, lead, url) => lead + specHref(url),
  ));
}

import { defineConfig } from 'astro/config';
import starlight from '@astrojs/starlight';
import mermaid from 'astro-mermaid';
import { unified } from '@astrojs/markdown-remark';
import specMarkdown from './src/spec-markdown.mjs';
import { description } from './src/tagline.mjs';

// A sidebar group listing one folder of the docs.
const group = (label, dir) => ({ label, items: [{ autogenerate: { directory: `docs/${dir}` } }] });

export default defineConfig({
  site: 'https://lib.id',
  redirects: { '/docs/advanced/how-binding-works/': '/docs/how-binding-works/' },
  markdown: { processor: unified({ remarkPlugins: [specMarkdown] }) },
  integrations: [
    mermaid({
      theme: 'base',
      autoTheme: false,
      mermaidConfig: {
        // Keep Mermaid 11's drawing, which the diagram styles are written for: Mermaid 12 lays out
        // with ELK, draws the neo look, and wraps labels at 120px with 120px-wide nodes.
        layout: 'dagre',
        look: 'classic',
        fontFamily: "'JetBrains Mono', monospace",
        themeVariables: { fontFamily: "'JetBrains Mono', monospace", fontSize: '14px' },
        flowchart: {
          curve: 'basis',
          padding: 12,
          nodeSpacing: 40,
          rankSpacing: 44,
          useMaxWidth: false,
          wrappingWidth: 200,
          minNodeWidth: 0,
        },
        state: { wrappingWidth: 200, minNodeWidth: 0 },
        sequence: { mirrorActors: false, actorMargin: 40, messageMargin: 32, useMaxWidth: false },
      },
    }),
    starlight({
      title: 'libID',
      description,
      favicon: '/favicon.svg',
      head: [
        { tag: 'meta', attrs: { property: 'og:image', content: 'https://lib.id/og.png' } },
        { tag: 'meta', attrs: { property: 'og:image:type', content: 'image/png' } },
        { tag: 'meta', attrs: { property: 'og:image:width', content: '1200' } },
        { tag: 'meta', attrs: { property: 'og:image:height', content: '630' } },
        { tag: 'meta', attrs: { property: 'og:image:alt', content: 'The libID wordmark on a dark background.' } },
        { tag: 'meta', attrs: { name: 'twitter:image:alt', content: 'The libID wordmark on a dark background.' } },
      ],
      customCss: ['./src/styles/custom.css'],
      // Long lines wrap inside the block, keeping their indent, instead of scrolling off a phone's screen.
      expressiveCode: { defaultProps: { wrap: true } },
      routeMiddleware: './src/route-data.ts',
      sidebar: [
        {
          label: 'Docs',
          items: [
            { label: 'Introduction', slug: 'docs' },
            group('Overview', 'overview'),
            { label: 'How binding works', slug: 'docs/how-binding-works' },
            ...[
              ['Get started', 'get-started'],
              ['Concepts', 'concepts'],
              ['Guides', 'guides'],
              ['ENS', 'ens'],
              ['Examples', 'examples'],
              ['Reference', 'reference'],
              ['Networks', 'networks'],
              ['Resources', 'resources'],
              ['Protocol', 'protocol'],
              ['Advanced', 'advanced'],
            ].map(([label, dir]) => group(label, dir)),
          ],
        },
        { label: 'Specs', items: [{ autogenerate: { directory: 'specs' } }] },
      ],
      components: {
        Head: './src/components/Head.astro',
        Sidebar: './src/components/Sidebar.astro',
        SkipLink: './src/components/SkipLink.astro',
        ThemeProvider: './src/components/ThemeProvider.astro',
        ThemeSelect: './src/components/ThemeSelect.astro',
      },
      social: [{ icon: 'github', label: 'GitHub', href: 'https://github.com/libid-org/libid' }],
    }),
  ],
});

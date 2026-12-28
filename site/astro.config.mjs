import { defineConfig } from 'astro/config';
import starlight from '@astrojs/starlight';
import mermaid from 'astro-mermaid';
import { unified } from '@astrojs/markdown-remark';
import specMarkdown from './src/spec-markdown.mjs';
import { description } from './src/tagline.mjs';

// A sidebar group listing one folder of the docs.
const group = (label, dir) => ({ label, collapsed: true, items: [{ autogenerate: { directory: `docs/${dir}` } }] });
// A sidebar entry; the label defaults to the page's title.
const page = (slug, label) => ({ slug: `docs/${slug}`, ...(label && { label }) });

export default defineConfig({
  site: 'https://lib.id',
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
            {
              label: 'Get started',
              items: [
                { label: 'Introduction', slug: 'docs' },
                page('get-started/quickstart'),
                page('how-binding-works'),
                page('get-started/glossary'),
              ],
            },
            {
              label: 'Link accounts',
              items: [
                page('link-accounts', 'Overview'),
                page('link-accounts/link-an-account'),
                page('link-accounts/platforms'),
                page('link-accounts/freshness'),
                page('link-accounts/fees'),
              ],
            },
            {
              label: 'Use handles',
              items: [
                page('use-handles', 'Overview'),
                page('use-handles/resolve-handle'),
                page('use-handles/lookup-wallet'),
                page('use-handles/pay-a-handle'),
                page('use-handles/gate-contract'),
                page('use-handles/events'),
                page('use-handles/primary-handle'),
                {
                  label: 'ENS',
                  collapsed: true,
                  items: [page('use-handles/ens/names'), page('use-handles/ens/resolve'), page('use-handles/ens/how-it-works')],
                },
              ],
            },
            {
              label: 'Security',
              items: [
                page('security'),
                page('security/whom-you-trust'),
                page('security/what-protects-you'),
                page('security/audits'),
              ],
            },
            {
              label: 'Reference',
              items: [
                {
                  label: 'Contracts',
                  items: [page('reference/identity-registry'), page('reference/handle-escrow')],
                },
                page('reference/addresses'),
                group('Networks', 'networks'),
                page('reference/packages'),
                page('reference/local-chain'),
                page('reference/examples'),
              ],
            },
            {
              label: 'Protocol',
              collapsed: true,
              items: [
                page('protocol/ceremony'),
                page('protocol/popup-transport'),
                page('protocol/notary'),
                page('protocol/google-and-telegram'),
                page('protocol/proofs'),
                page('protocol/oauth-bridge'),
                page('protocol/distribution'),
                page('protocol/contracts'),
                page('protocol/keeper'),
                page('protocol/protections'),
              ],
            },
            {
              label: 'For users',
              items: [page('for-users'), page('for-users/faq')],
            },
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

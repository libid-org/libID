# Docs drawings

The docs' drawings live in [`../pages/diagrams/`](../pages/diagrams/): each
`<name>.excalidraw` scene beside `<name>.svg` and `<name>.dark.svg`, which the
pages show. A page puts the light export first and the dark one right after it;
the site's stylesheet shows the one matching the reader's theme.

To change a drawing, open its `.excalidraw` file at
[excalidraw.com](https://excalidraw.com), edit it, save it back over the file,
then export both SVGs:

```sh
pnpm -C docs/diagrams install --frozen-lockfile
pnpm -C docs/diagrams export
```

The export runs Excalidraw in Playwright's Chromium for
[`playwright-core`](https://playwright.dev/) 1.65.2; a machine without it
installs it once with `npx playwright-core@1.65.2 install chromium`. The
export itself fetches nothing from the network: every request outside this folder's code and Excalidraw's fonts is
refused. The fonts are embedded in each SVG, so the site loads none.

`node export.mjs draft <skeletons.json> <name>` writes a first
`<name>.excalidraw` from Excalidraw element skeletons.

The site build and CI never install this folder.

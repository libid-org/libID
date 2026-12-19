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

`node export.mjs draft <draft.json> <name>` writes a first `<name>.excalidraw`
from `{ "skeletons": [...], "elements": [...], "centres": {...} }`: Excalidraw
element skeletons, whole elements such as figures from a library, and the x on
which each named text is centred.

The people are from `stick-figures.excalidrawlib`, Youri Tjang's
[Stick Figures](https://libraries.excalidraw.com/#youritjang-stick-figures)
library (MIT, from
[excalidraw-libraries](https://github.com/excalidraw/excalidraw-libraries/blob/main/libraries/youritjang/stick-figures.excalidrawlib)),
93,323 bytes, SHA-256
`cde1668c4abac3a415a650c1c75626684397904c0592fc7a660934295391caae`. Open it at
excalidraw.com from the library menu to drop the same people into a drawing.

The site build and CI never install this folder.

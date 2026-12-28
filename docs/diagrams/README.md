# Docs drawings

The docs' drawings live in [`../pages/diagrams/`](../pages/diagrams/): each
`<name>.svg`, which holds its Excalidraw scene, beside `<name>.dark.svg`. A
page puts the light export first and the dark one right after it;
the site's stylesheet shows the one matching the reader's theme.

To change a drawing, open its `<name>.svg` at
[excalidraw.com](https://excalidraw.com), edit it, save it back over the file,
then export both SVGs:

```sh
pnpm -C docs/diagrams install
pnpm -C docs/diagrams export
```

The export runs Excalidraw in Playwright's Chromium for
[`playwright-core`](https://playwright.dev/) 1.65.2; a machine without it
installs it once with `npx playwright-core@1.65.2 install chromium`. The
export itself fetches nothing from the network: every request outside this folder's code and Excalidraw's fonts is
refused. The fonts are embedded in each SVG, so the site loads none.

`node export.mjs draft <draft.json> <name>` writes a new drawing's two SVGs
from `{ "skeletons": [...], "elements": [...], "centres": {...} }`: Excalidraw
element skeletons, whole elements such as figures from a library, and the x on
which each named text is centred.

The people are from Youri Tjang's
[Stick Figures](https://libraries.excalidraw.com/#youritjang-stick-figures)
library (MIT, from
[excalidraw-libraries](https://github.com/excalidraw/excalidraw-libraries/blob/main/libraries/youritjang/stick-figures.excalidrawlib)).
Copy one out of a drawing, or add the library at excalidraw.com from its
library menu.

The site build and CI never install this folder.

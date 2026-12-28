// Writes <name>.svg and <name>.dark.svg in docs/pages/diagrams/ from the scene inside each <name>.svg there, or with
// `draft <draft.json> <name>`, both for a new drawing from `{ "skeletons": [...], "elements": [...] }`: element
// skeletons, and whole elements such as a library's figures. Chromium runs offline: the page, Excalidraw's code and
// its fonts come from this folder, and every other request is refused.
import { readFile, readdir, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { basename, extname, join } from "node:path";
import { build } from "esbuild";
import { chromium } from "playwright-core";

const here = fileURLToPath(new URL(".", import.meta.url));
const drawings = join(here, "../pages/diagrams");
const origin = "http://diagrams.invalid";
const assets = join(here, "node_modules/@excalidraw/excalidraw/dist/prod/");
const types = { ".js": "text/javascript", ".woff2": "font/woff2", ".wasm": "application/wasm", ".css": "text/css" };

const bundle = await build({
  entryPoints: [join(here, "page.mjs")],
  bundle: true,
  write: false,
  format: "esm",
  conditions: ["production"],
  define: { "process.env.NODE_ENV": '"production"', "import.meta.env": "{}" },
  logLevel: "error",
});
const html = `<!doctype html><meta charset="utf-8"><script>window.EXCALIDRAW_ASSET_PATH = "${origin}/excalidraw/";</script>
<script type="module">${bundle.outputFiles[0].text.replaceAll("</script", "<\\/script")}</script>`;

const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  const refused = [];
  await page.route("**/*", async route => {
    const url = new URL(route.request().url());
    if (url.origin === origin && url.pathname === "/") return route.fulfill({ contentType: "text/html", body: html });
    if (url.origin === origin && url.pathname.startsWith("/excalidraw/")) {
      const path = join(assets, decodeURIComponent(url.pathname.slice("/excalidraw/".length)));
      if (path.startsWith(assets)) {
        return route.fulfill({ contentType: types[extname(path)] ?? "application/octet-stream", body: await readFile(path) });
      }
    }
    refused.push(url.href);
    return route.abort();
  });
  await page.goto(`${origin}/`);
  await page.waitForFunction(() => typeof window.exportScene === "function");

  const write = async (name, scene) => {
    for (const [suffix, dark] of [["", false], [".dark", true]]) {
      const svg = await page.evaluate(([s, d]) => window.exportScene(s, d), [scene, dark]);
      await writeFile(join(drawings, `${name}${suffix}.svg`), `${svg}\n`);
    }
    console.log(`wrote ${name}`);
  };
  const [mode, from, name] = process.argv.slice(2);
  if (mode === "draft") {
    const draft = JSON.parse(await readFile(from, "utf8"));
    await write(name, await page.evaluate(d => window.draftScene(d), draft));
  } else {
    for (const file of (await readdir(drawings)).filter(f => f.endsWith(".svg") && !f.endsWith(".dark.svg")).sort()) {
      const picture = await readFile(join(drawings, file), "utf8");
      await write(basename(file, ".svg"), await page.evaluate(p => window.readScene(p), picture));
    }
  }
  if (refused.length) throw new Error(`refused requests: ${refused.join(", ")}`);
} finally {
  await browser.close();
}

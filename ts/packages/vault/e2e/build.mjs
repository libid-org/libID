// Bundles `@libid/vault` plus independent cryptographic verifiers into ES modules
// served to Chromium, Firefox, and WebKit in Playwright E2E tests.

import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'

const packageDir = dirname(dirname(fileURLToPath(import.meta.url)))
const outDir = join(packageDir, 'e2e', 'dist')

await build({
  configFile: false,
  logLevel: 'warn',
  root: packageDir,
  build: {
    outDir,
    emptyOutDir: true,
    target: 'es2022',
    minify: false,
    lib: {
      entry: {
        vault: join(packageDir, 'src/index.ts'),
        verify: join(packageDir, 'e2e/verify-entry.ts'),
      },
      formats: ['es'],
      fileName: (_format, entryName) => `${entryName}.js`,
    },
  },
})

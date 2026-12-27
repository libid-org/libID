import { randomUUID } from 'node:crypto'
import { defineConfig, devices } from '@playwright/test'
import { origins, proxy, runtime } from './e2e/topology.js'

// A second invocation must never recreate another run's containers during startup.
const compose = `docker compose -p ceremony-e2e-${randomUUID()} -f e2e/compose.yaml`

// Playwright 1.66's WebKit can abort a page's process while bb.js proves: a JSC compiler thread
// installs a WebAssembly function whose retired copy is still alive
// (https://bugs.webkit.org/show_bug.cgi?id=337419). Keeping retired code avoids it at no cost.
// Drop this with Playwright 1.67 (WebKit 2416), which has the fix.
const webkitLaunch = { env: { ...process.env, JSC_freeRetiredWasmCode: '0' } }

export default defineConfig({
  forbidOnly: Boolean(process.env.CI),
  testDir: 'e2e',
  testMatch: '*.spec.ts',
  timeout: 60000,
  expect: { timeout: 15000 },
  // Shared asset controls and CPU-heavy qualification stay serial within each CI engine job.
  workers: 1,
  retries: 0,
  use: {
    baseURL: origins(true).app,
    ignoreHTTPSErrors: true,
    // Refuses Aztec's CRS hosts, which no browser may ask (e2e/aztec.mjs).
    proxy: { server: `http://127.0.0.1:${proxy}`, bypass: 'localhost,127.0.0.1' },
    // Kept only for failures, which CI uploads.
    trace: 'retain-on-failure',
    video: 'off',
    screenshot: 'off',
  },
  projects: [
    ...(['chromium', 'firefox', 'webkit'] as const).map((browserName) => ({
      name: `${browserName}-http`,
      // Full proofs/runtime qualification run once per engine in the desktop HTTPS projects.
      testIgnore: 'runtime.spec.ts',
      grepInvert: /@proof/,
      use: {
        browserName,
        baseURL: origins(false).app,
        ...(browserName === 'webkit' && { launchOptions: webkitLaunch }),
      },
    })),
    {
      name: 'chromium',
      use: { browserName: 'chromium', launchOptions: { args: ['--ignore-certificate-errors'] } },
    },
    { name: 'firefox', use: { browserName: 'firefox' } },
    { name: 'webkit', use: { browserName: 'webkit', launchOptions: webkitLaunch } },
    {
      name: 'android-emulated',
      testIgnore: 'runtime.spec.ts',
      grepInvert: /@proof/,
      use: {
        ...devices['Pixel 7'],
        browserName: 'chromium',
        launchOptions: { args: ['--ignore-certificate-errors'] },
      },
    },
    {
      name: 'ios-emulated',
      testIgnore: 'runtime.spec.ts',
      grepInvert: /@proof/,
      use: { ...devices['iPhone 15'], browserName: 'webkit', launchOptions: webkitLaunch },
    },
  ],
  webServer: [
    {
      // Build every input first, so a bare `playwright test` qualifies current artifacts. Compose
      // can exit during startup while leaving healthy sibling containers running.
      command: `node e2e/build.mjs || exit 1; trap '${compose} down' EXIT; trap 'exit 1' INT TERM; ${compose} up --abort-on-container-exit`,
      url: `http://127.0.0.1:${runtime}/index.html`,
      stdout: 'pipe',
      reuseExistingServer: false,
      timeout: 300000,
      gracefulShutdown: { signal: 'SIGTERM', timeout: 30000 },
    },
    {
      command: 'node e2e/server.mjs',
      url: origins(true).app,
      ignoreHTTPSErrors: true,
      reuseExistingServer: false,
      timeout: 60000,
    },
  ],
})

import assert from 'node:assert/strict'
import { join } from 'node:path'
import { test } from 'node:test'
import { build, type Rollup } from 'vite'
import { assetPlugin } from './assetPlugin.ts'
import { packageDir } from './sources.ts'

test('runtime lowering preserves named/chained calls and external request options [LIBID-MOD-021] [LIBID-ASSET-022]', async () => {
  const id = join(packageDir, 'src/asset-lowering-fixture.ts')
  const result = await build({
    configFile: false,
    logLevel: 'silent',
    plugins: [
      {
        name: 'resource-fixture',
        resolveId: (file) => (file === id ? id : undefined),
        load: (file) =>
          file === id
            ? `
        import {archive as release,file,external,assetUrl,headers} from './assets/index.js';
        import * as assets from './assets/index.js';
        const a=release('https://secret-build-source.test/a.tar.gz','a/v1','sha256:secret-pin-a').member('snippets/x-*/worker.js',headers.executionWorker);
        const b=assets.archive('https://secret-build-source.test/b.tar.gz','b/v1','sha256:secret-pin-b');
        const c=file('npm:build-only/file.wasm','file/v1.wasm',headers.wasm);
        const buildOnly = 'npm:build-only/module';
        export const metadata = [
          {bundledUrlModules:[buildOnly],keep:1},
          {keep:2,bundledUrlModules:[file(buildOnly,'unused',headers.wasm).source],also:3},
          {...c,bundledUrlModules:[buildOnly]},
          {bundledUrlModules:[buildOnly]},
        ];
        const request=external('https://CDN.test:443/g1',{range:'bytes=0-31',bytes:32,fallback:['https://fallback.test/g1']});
        export const resolved=[assetUrl(a),assetUrl(b.member('data.json',headers.json)),assetUrl(c),assetUrl(request)];
        export const options={range:request.range,bytes:request.bytes,fallback:request.fallback};
      `
            : undefined,
      },
      assetPlugin({
        urls: {
          'a/v1/snippets/x-*/worker.js': '/ccdp/assets/a/v1/snippets/x-123/worker.js',
          'b/v1/data.json': '/ccdp/assets/b/v1/data.json',
          'file/v1.wasm/': '/ccdp/assets/file/v1.wasm',
          'unused/other/unused.json': '/ccdp/assets/unused/other/unused.json',
        },
        moduleUrls: {},
      }),
    ],
    build: { write: false, minify: false, lib: { entry: id, formats: ['es'] } },
  })
  const code = ((Array.isArray(result) ? result[0] : result) as Rollup.RollupOutput).output.find(
    (o) => o.type === 'chunk',
  )!.code
  assert.doesNotMatch(
    code,
    /secret-build-source|secret-pin|npm:build-only|Content-Security-Policy|unused\.json/,
  )
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'location')
  Object.defineProperty(globalThis, 'location', {
    value: { origin: 'https://ccdp.test' },
    configurable: true,
  })
  try {
    const runtime = await import(
      `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
    )
    assert.deepEqual(runtime.resolved, [
      'https://ccdp.test/ccdp/assets/a/v1/snippets/x-123/worker.js',
      'https://ccdp.test/ccdp/assets/b/v1/data.json',
      'https://ccdp.test/ccdp/assets/file/v1.wasm',
      'https://CDN.test:443/g1',
    ])
    assert.deepEqual(runtime.options, {
      range: 'bytes=0-31',
      bytes: 32,
      fallback: ['https://fallback.test/g1'],
    })
    assert.deepEqual(runtime.metadata, [
      { keep: 1 },
      { keep: 2, also: 3 },
      { url: '/ccdp/assets/file/v1.wasm' },
      {},
    ])
  } finally {
    if (descriptor) Object.defineProperty(globalThis, 'location', descriptor)
    else Reflect.deleteProperty(globalThis, 'location')
  }
})

test('a bundle built without the manifest cannot import its request lists', async () => {
  const id = join(packageDir, 'src/profile-manifest-fixture.ts')
  await assert.rejects(() =>
    build({
      configFile: false,
      logLevel: 'silent',
      plugins: [
        {
          name: 'profile-fixture',
          resolveId: (file) => (file === id ? id : undefined),
          load: (file) =>
            file === id
              ? `import { requestsByProfile } from 'virtual:ceremony-assets'; export { requestsByProfile }`
              : undefined,
        },
        assetPlugin({ urls: {}, moduleUrls: {} }),
      ],
      build: { write: false, minify: false, lib: { entry: id, formats: ['es'] } },
    }),
  )
})

test('fails at build time if any local file() or archive() call survives unlowered', async () => {
  const helperId = join(packageDir, 'src/asset-reexport-helper.ts')
  const entryId = join(packageDir, 'src/asset-unlowered-fixture.ts')
  await assert.rejects(
    () =>
      build({
        configFile: false,
        logLevel: 'silent',
        plugins: [
          {
            name: 'unlowered-fixture',
            resolveId: (file) => (file === entryId || file === helperId ? file : undefined),
            load: (file) => {
              if (file === helperId) return `export { file } from './assets/index.js';`
              if (file === entryId)
                return `
                  import { file } from ${JSON.stringify(helperId)};
                  import { assetUrl, headers } from './assets/index.js';
                  export const url = assetUrl(file('npm:pkg/a.wasm', 'pkg/a.wasm', headers.wasm));
                `
            },
          },
          assetPlugin({
            urls: { 'pkg/a.wasm/': '/ccdp/assets/pkg/a.wasm' },
            moduleUrls: {},
          }),
        ],
        build: { write: false, minify: false, lib: { entry: entryId, formats: ['es'] } },
      }),
    /Unlowered local asset declaration\(s\) \(file\)/,
  )
})

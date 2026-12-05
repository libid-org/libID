import { afterEach, expect, it, vi } from 'vitest'
import { notaryOt } from './info.js'

afterEach(() => vi.unstubAllGlobals())

it('names the OT extension a notary’s /info asks for, once per address, and KOS otherwise', async () => {
  const answers: Record<string, () => Promise<Response>> = {
    'https://softspoken.test/info': async () =>
      Response.json({ version: '0.8.0', ot: 'softspoken-8' }),
    'https://kos.test/info': async () => Response.json({ version: '0.7.0', publicKey: '0x' }),
    'https://unknown.test/info': async () => Response.json({ ot: 'softspoken-2' }),
    'https://null.test/info': async () => Response.json(null),
    'https://down.test/info': async () => {
      throw new TypeError('Failed to fetch')
    },
  }
  const fetch = vi.fn((url: string) => answers[url]())
  vi.stubGlobal('fetch', fetch)
  expect(await notaryOt('https://softspoken.test')).toBe('softspoken-8')
  expect(await notaryOt('https://softspoken.test')).toBe('softspoken-8')
  for (const host of ['kos', 'unknown', 'null', 'down'])
    expect(await notaryOt(`https://${host}.test`)).toBeUndefined()
  expect(fetch).toHaveBeenCalledTimes(5)
})

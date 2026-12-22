import { afterEach, expect, it, vi } from 'vitest'
import { fetchPublicJson, readBody, readJson } from './response.js'

afterEach(() => vi.unstubAllGlobals())

const chunked = (...chunks: string[]) =>
  new Response(
    new ReadableStream({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk))
        controller.close()
      },
    }),
  )

it('joins chunks into one exact buffer and rejects bodies over the bound', async () => {
  const bytes = await readBody(chunked('ab', 'cd', 'e'), 5)
  expect(new TextDecoder().decode(bytes)).toBe('abcde')
  expect(bytes.buffer.byteLength).toBe(5)
  await expect(readBody(chunked('ab', 'cd', 'ef'), 5)).rejects.toThrow('limit')
})

it('streams declared-size bodies straight into one pre-allocated buffer', async () => {
  const exact = await readBody(chunked('ab', 'cd', 'e'), 5, true)
  expect(new TextDecoder().decode(exact)).toBe('abcde')
  expect(exact.buffer.byteLength).toBe(5)
  const short = await readBody(chunked('ab', 'c'), 5, true)
  expect(new TextDecoder().decode(short)).toBe('abc')
  expect(short.buffer.byteLength).toBe(3)
  await expect(readBody(chunked('ab', 'cd', 'ef'), 5, true)).rejects.toThrow('limit')
})

it('parses bounded strict UTF-8 JSON', async () => {
  expect(await readJson(chunked('{"a":', '[1]}'), 16)).toEqual({ a: [1] })
  await expect(readJson(chunked('{"a":"', 'x'.repeat(16), '"}'), 16)).rejects.toThrow('limit')
  await expect(readJson(new Response(new Uint8Array([0x22, 0xff, 0x22])), 16)).rejects.toThrow()
  await expect(readJson(chunked('{'), 16)).rejects.toThrow(SyntaxError)
})

it('names the host of a public read the network failed, and passes an abort unchanged', async () => {
  const lost = new TypeError('Failed to fetch')
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Promise.reject(lost)),
  )
  const failure = await fetchPublicJson('https://bridge.test/api/v1/config', 64, 'Config').catch(
    (error: unknown) => error,
  )
  expect(failure).toBeInstanceOf(TypeError)
  expect(failure).toMatchObject({ message: 'Failed to fetch (bridge.test)', cause: lost })
  const stop = new AbortController()
  const reason = new DOMException('The operation timed out.', 'TimeoutError')
  stop.abort(reason)
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Promise.reject(reason)),
  )
  await expect(fetchPublicJson('https://bridge.test/', 64, 'Config', stop.signal)).rejects.toBe(
    reason,
  )
})

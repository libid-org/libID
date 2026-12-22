import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

const statics = [
  [Promise, 'withResolvers'],
  [AbortSignal, 'any'],
  [Response, 'json'],
] as unknown as [Record<string, unknown>, string][]

describe('polyfills on a runtime without them', () => {
  const natives = statics.map(([target, key]) => Object.getOwnPropertyDescriptor(target, key)!)
  beforeAll(async () => {
    for (const [target, key] of statics) delete target[key]
    vi.resetModules()
    await import('./polyfills.js')
  })
  afterAll(() => {
    statics.forEach(([target, key], i) => {
      Object.defineProperty(target, key, natives[i])
    })
  })

  it('installs each missing API', () => {
    statics.forEach(([target, key], i) => {
      expect(target[key]).toBeTypeOf('function')
      expect(target[key]).not.toBe(natives[i].value)
    })
  })

  it('Promise.withResolvers settles its promise from outside', async () => {
    const resolved = Promise.withResolvers<number>()
    resolved.resolve(1)
    await expect(resolved.promise).resolves.toBe(1)
    const rejected = Promise.withResolvers()
    rejected.reject(new Error('no'))
    await expect(rejected.promise).rejects.toThrow('no')
  })

  it('AbortSignal.any follows the first input to abort', () => {
    const [a, b] = [new AbortController(), new AbortController()]
    const signal = AbortSignal.any([a.signal, b.signal])
    expect(signal.aborted).toBe(false)
    b.abort('b')
    a.abort('a')
    expect(signal.reason).toBe('b')
  })

  it('AbortSignal.any is aborted at once by an aborted input', () => {
    const signal = AbortSignal.any([new AbortController().signal, AbortSignal.abort('gone')])
    expect(signal.aborted).toBe(true)
    expect(signal.reason).toBe('gone')
  })

  it('Response.json serializes with a JSON content type unless one is set', async () => {
    const response = Response.json({ a: 1 })
    expect(response.headers.get('content-type')).toBe('application/json')
    expect(await response.json()).toEqual({ a: 1 })
    const custom = Response.json([], { status: 201, headers: { 'content-type': 'text/plain' } })
    expect(custom.status).toBe(201)
    expect(custom.headers.get('content-type')).toBe('text/plain')
  })
})

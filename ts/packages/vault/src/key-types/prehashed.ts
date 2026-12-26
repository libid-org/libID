import type { Bytes } from '../bytes.js'

const DIGEST_LENGTH = 32

/** Validates sign options that allow nothing but `prehashed`, and the digest that goes with it. */
export function parsePrehashed(
  type: string,
  options: unknown,
  data: Bytes,
): { readonly prehashed: boolean } | undefined {
  if (options === undefined) return undefined
  if (typeof options !== 'object' || options === null || Array.isArray(options)) {
    throw new TypeError(`${type} sign options must be an object`)
  }
  for (const key of Object.keys(options)) {
    if (key !== 'prehashed') throw new TypeError(`Unknown ${type} sign option: ${key}`)
  }
  const { prehashed } = options as Record<string, unknown>
  if (prehashed !== undefined && typeof prehashed !== 'boolean') {
    throw new TypeError(`${type} sign option prehashed must be a boolean`)
  }
  if (prehashed === true && data.byteLength !== DIGEST_LENGTH) {
    throw new TypeError(
      `Prehashed ${type} digest must be ${DIGEST_LENGTH} bytes, got ${data.byteLength}`,
    )
  }
  return prehashed === undefined ? undefined : { prehashed }
}

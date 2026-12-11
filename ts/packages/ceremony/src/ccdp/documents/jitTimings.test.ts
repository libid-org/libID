import { execFile } from 'node:child_process'
import { cpus } from 'node:os'
import { promisify } from 'node:util'
import { expect, it } from 'vitest'

// Diagnostic: jitOff's loop timed against three copies of the same 256 KiB, in a child Node beside the suite.
function timings() {
  const array = new Int32Array(1 << 16).fill(1)
  const other = new Int32Array(1 << 16)
  const wide = new Int32Array(1 << 17)
  const loop = () => {
    let sum = 0
    for (let i = 0; i < array.length; i++) sum = (sum + array[i]!) | 0
    return sum
  }
  const copies: Record<string, () => unknown> = {
    overlap4: () => array.copyWithin(0, 1),
    half: () => array.copyWithin(0, 1 << 15),
    set: () => other.set(array),
    wide: () => wide.copyWithin(0, 1 << 16),
  }
  const pass = async (run: () => unknown) => {
    let best = Infinity
    for (let passes = 1, timings = 0; timings < 3 && passes <= 1 << 13; ) {
      await new Promise((resolve) => setTimeout(resolve))
      const start = performance.now()
      for (let i = 0; i < passes; i++) run()
      const elapsed = performance.now() - start
      if (elapsed < 4) passes *= 2
      else {
        best = Math.min(best, elapsed / passes)
        timings++
      }
    }
    return best
  }
  return (async () => {
    await pass(loop)
    const out: Record<string, number> = { loop: await pass(loop) }
    for (const [name, copy] of Object.entries(copies)) out[name] = await pass(copy)
    return JSON.stringify(out)
  })()
}

const run = promisify(execFile)

it('logs jitOff timings for each engine on this runner', { timeout: 300_000 }, async () => {
  process.stderr.write(`JITDIAG cpu ${cpus()[0]?.model} x${cpus().length}\n`)
  for (let i = 0; i < 30; i++) {
    for (const flags of [[], ['--jitless']]) {
      const { stdout } = await run(process.execPath, [
        ...flags,
        '-e',
        `(${timings})().then(console.log)`,
      ])
      process.stderr.write(`JITDIAG ${flags.length ? 'jitless' : 'jit'} ${i} ${stdout.trim()}\n`)
    }
  }
  expect(true).toBe(true)
})

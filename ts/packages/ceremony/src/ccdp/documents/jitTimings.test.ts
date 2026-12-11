import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { expect, it } from 'vitest'

// Diagnostic: jitOff's algorithm, reporting every timing it takes, run in a child Node beside the rest of the suite.
function timings() {
  const array = new Int32Array(1 << 16).fill(1)
  const loop = () => {
    let sum = 0
    for (let i = 0; i < array.length; i++) sum = (sum + array[i]!) | 0
    return sum
  }
  const copy = () => array.copyWithin(0, 1)
  const pass = async (run: () => unknown) => {
    const kept: [number, number][] = []
    let best = Infinity
    for (let passes = 1, timings = 0; timings < 3 && passes <= 1 << 13; ) {
      await new Promise((resolve) => setTimeout(resolve))
      const start = performance.now()
      for (let i = 0; i < passes; i++) run()
      const elapsed = performance.now() - start
      if (elapsed < 4) passes *= 2
      else {
        kept.push([passes, elapsed])
        best = Math.min(best, elapsed / passes)
        timings++
      }
    }
    return { best, kept }
  }
  return (async () => {
    const warm = await pass(loop)
    const l = await pass(loop)
    const c = await pass(copy)
    return JSON.stringify({ ratio: l.best / c.best, loop: l, copy: c, warm: warm.kept })
  })()
}

const run = promisify(execFile)

it('logs jitOff timings for each engine on this runner', { timeout: 300_000 }, async () => {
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

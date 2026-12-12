/**
 * Whether this page runs JavaScript without an optimizing JIT: Vanadium's per-site JIT toggle,
 * Chrome's V8 optimizer setting, Edge's enhanced security or Lockdown Mode. It times a hot loop
 * over an array against a native copy of it into a second array. The copy never JITs, so device
 * speed and throttling cancel out. With a JIT the loop runs up to 10 times slower than the copy in
 * Node, Chromium, Firefox and WebKit; without an optimizing tier, over 270 times slower. Each
 * timing runs in its own task of 4–20 ms, so the page stays responsive and proving starts at once.
 * Self-contained: a test runs its source in a jitless Node.
 */
export async function jitOff(): Promise<boolean> {
  const array = new Int32Array(1 << 16).fill(1)
  const other = new Int32Array(array.length)
  const loop = () => {
    let sum = 0
    for (let i = 0; i < array.length; i++) sum = (sum + array[i]!) | 0
    return sum
  }
  // A memcpy in every engine: unlike a scan, no engine's SIMD sets it far apart. Separate buffers:
  // a copy within one array that overlaps by a few bytes runs about 25 times slower on some Intel
  // Xeons (6975P-C), enough to read a jitless engine as a JIT.
  const copy = () => other.set(array)
  // Milliseconds per pass: passes double until a coarse (1 ms) clock resolves them, then the best
  // of three timings drops pauses and late tier-ups. A frozen clock gives Infinity on both sides,
  // whose NaN ratio reads as a JIT.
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
  await pass(loop) // Lets a JIT tier the loop up first.
  return (await pass(loop)) / (await pass(copy)) > 50
}

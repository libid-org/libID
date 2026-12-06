/**
 * Whether this page runs JavaScript without an optimizing JIT: Vanadium's per-site JIT toggle,
 * Chrome's V8 optimizer setting, Edge's enhanced security or Lockdown Mode. It times a hot loop
 * over an array against a native copy within it. The copy never JITs, so device speed and throttling
 * cancel out. With a JIT the loop runs 6–15 times slower than the copy in Chromium, Firefox and
 * WebKit; without an optimizing tier, over 160 times slower. Self-contained: a test runs its source
 * in a jitless Node.
 */
export function jitOff(): boolean {
  const array = new Int32Array(1 << 16).fill(1)
  const loop = () => {
    let sum = 0
    for (let i = 0; i < array.length; i++) sum = (sum + array[i]!) | 0
    return sum
  }
  // A memmove in every engine: unlike a scan, no engine's SIMD sets it far apart.
  const copy = () => array.copyWithin(0, 1)
  // Milliseconds per pass, doubling passes until a coarse (1 ms) clock resolves them. A frozen
  // clock gives NaN, which reads as a JIT.
  const pass = (run: () => unknown) => {
    for (let passes = 1; passes <= 1 << 13; passes *= 2) {
      const start = performance.now()
      for (let i = 0; i < passes; i++) run()
      const elapsed = performance.now() - start
      if (elapsed >= 4) return elapsed / passes
    }
    return NaN
  }
  pass(loop) // Lets a JIT tier the loop up first.
  return pass(loop) / pass(copy) > 50
}

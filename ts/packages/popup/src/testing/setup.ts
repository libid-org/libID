// Ends each test's real timers with the test. A fake document never leaves and a fake worker
// never stops, so a re-navigation or presence check a test starts would re-arm itself in later
// tests, through their fake timers if they use them, where `vi.getTimerCount()` counts it.
import { afterEach } from 'vitest'

const stop = globalThis.clearTimeout
const started = new Set<ReturnType<typeof setTimeout>>()

for (const name of ['setTimeout', 'setInterval'] as const) {
  const start = globalThis[name] as (...args: unknown[]) => ReturnType<typeof setTimeout>
  globalThis[name] = ((...args: unknown[]) => {
    const timer = start(...args)
    started.add(timer)
    return timer
  }) as never
}

afterEach(() => {
  for (const timer of started) stop(timer)
  started.clear()
})

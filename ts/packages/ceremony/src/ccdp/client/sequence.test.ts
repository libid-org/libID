import { expect, it } from 'vitest'
import { CeremonySequence } from './sequence.js'

const ccdp = 'https://ccdp.test'
const bridge = 'https://bridge.test'

function start() {
  const run = new CeremonySequence(ccdp, bridge, ['zk-proof-preparation'])
  expect(run.start()).toBe(true)
  expect(run.interruptedEvent()).toBe('prefetch-dispatch')
  expect(run.accept({ event: 'prefetch-dispatch', phase: 'finished', timestamp: 1 }, ccdp)).toBe(
    'authorize',
  )
  expect(run.interruptedEvent()).toBe('authorization')
  return run
}

it('attributes interruptions to the prover after either return signal', () => {
  for (const signal of ['authorization', 'prover-fallback']) {
    const run = start()
    if (signal === 'authorization')
      run.accept({ event: signal, phase: 'finished', timestamp: 2 }, bridge)
    else run.accept({ event: signal, timestamp: 2 }, ccdp)
    expect(run.interruptedEvent()).toBe('prover')
    expect(run.is('oauth')).toBe(true)
    run.accept({ event: 'prover', phase: 'started', timestamp: 3 }, ccdp)
    // An OAuth observation alone does not block denial.
    run.checkResult('user-denied', ccdp)
  }
})

it('requires CCDP readiness before admitting a result and disallows denial after proof work', () => {
  const run = start()
  const ready = { event: 'prover', phase: 'started', timestamp: 2 } as const
  expect(() => run.accept(ready, bridge)).toThrow('outside the CCDP')
  expect(() => run.checkResult('identity-proof', ccdp)).toThrow('Unexpected ceremony message')
  expect(run.accept(ready, ccdp)).toBe('prove')
  run.checkResult('user-denied', ccdp)
  run.accept({ event: 'zk-proof-preparation', phase: 'started', timestamp: 3 }, ccdp)
  expect(() => run.checkResult('user-denied', ccdp)).toThrow('Denial after proof work')
  run.checkResult('identity-proof', ccdp)
  run.finish()
  expect(run.start()).toBe(false)
  expect(() => run.checkResult('identity-proof', ccdp)).toThrow('Unexpected ceremony message')
})

it('tracks overlapping operations separately and rejects reopening a finished operation', () => {
  const run = new CeremonySequence(ccdp, bridge, ['token-fetch', 'zk-proof-preparation'])
  run.start()
  run.accept({ event: 'prefetch-dispatch', phase: 'finished', timestamp: 1 }, ccdp)
  run.accept({ event: 'prover', phase: 'started', timestamp: 2 }, ccdp)
  const observe = (event: string, phase: 'started' | 'finished') =>
    run.accept({ event, phase, timestamp: 3 }, ccdp)
  observe('zk-proof-preparation', 'started')
  observe('token-fetch', 'started')
  observe('token-fetch', 'finished')
  observe('zk-proof-preparation', 'finished')
  expect(() => observe('token-fetch', 'started')).toThrow('Duplicate core occurrence')
  expect(() => observe('token-fetch', 'finished')).toThrow('Duplicate core occurrence')
})

import { execFileSync } from 'node:child_process'
import { expect, it } from 'vitest'
import { jitOff } from './jit.js'

// Its own Node each time: coverage instrumentation keeps this process from optimizing.
const probe = (...flags: string[]) =>
  execFileSync(process.execPath, [...flags, '-e', `(${jitOff})().then(console.log)`], {
    encoding: 'utf8',
  }).trim()

it('tells a jitless engine from one with a JIT', () => {
  expect(probe()).toBe('false')
  expect(probe('--jitless')).toBe('true')
})

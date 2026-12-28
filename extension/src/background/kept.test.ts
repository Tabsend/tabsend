import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { KeptDevices } from '../lib/storage'

let stored: KeptDevices | undefined
let selfId = 'me'
vi.mock('../lib/storage', () => ({
  getKeptDevices: vi.fn(async () => stored),
  setKeptDevices: vi.fn(async (v: KeptDevices) => {
    stored = v
  }),
}))
vi.mock('./session', () => ({
  currentSession: vi.fn(async () => ({ registration: { endpointId: selfId } })),
}))

import { keepDevice, keptDeviceIds } from './kept'

describe('"Keep" on a "Replaced by" line (P-31 item 5)', () => {
  beforeEach(() => {
    stored = undefined
    selfId = 'me'
  })

  it('remembers the old entry for this pairing, once', async () => {
    await keepDevice('old')
    await keepDevice('old')
    await keepDevice('older')
    expect(stored).toEqual({ selfId: 'me', ids: ['old', 'older'] })
    expect(await keptDeviceIds('me')).toEqual(['old', 'older'])
  })

  it('reads as empty for another pairing', async () => {
    await keepDevice('old')
    expect(await keptDeviceIds('someone-else')).toEqual([])
    selfId = 'me-again'
    await keepDevice('x')
    expect(stored).toEqual({ selfId: 'me-again', ids: ['x'] })
  })
})

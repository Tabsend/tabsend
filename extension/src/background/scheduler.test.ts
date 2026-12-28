import { describe, expect, it } from 'vitest'
import { FULL_POLL_EVERY_MS, fullPollDue, STREAM_FRESH_MS } from './scheduler'

/** The poll alarm stands down while the socket is up [2026-11-13]. */
describe('fullPollDue', () => {
  const now = 10 * 60 * 60_000

  it('polls in full when the socket has never been heard from', () => {
    expect(fullPollDue(now, 0, now - 1_000)).toBe(true)
  })

  it('polls in full when the socket has gone quiet', () => {
    expect(fullPollDue(now, now - STREAM_FRESH_MS - 1, now - 1_000)).toBe(true)
  })

  it('stands down while the socket answers', () => {
    expect(fullPollDue(now, now - 20_000, now - 60_000)).toBe(false)
    expect(fullPollDue(now, now - 20_000, now - FULL_POLL_EVERY_MS + 1)).toBe(false)
  })

  it('still polls in full every five minutes as the backstop', () => {
    expect(fullPollDue(now, now - 20_000, now - FULL_POLL_EVERY_MS)).toBe(true)
    expect(fullPollDue(now, now - 20_000, 0)).toBe(true)
  })

  it('keeps a socket fresh across one missed ping, not longer', () => {
    // Ping every 30 s, answered within 10: one late answer must not trigger a full round.
    expect(STREAM_FRESH_MS).toBeGreaterThan(40_000)
    expect(STREAM_FRESH_MS).toBeLessThan(90_000)
  })
})

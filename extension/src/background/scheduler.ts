import { WS_CLIENT_PING_INTERVAL_SECONDS, WS_CLIENT_PONG_TIMEOUT_SECONDS } from '@tabsend/shared'
import { ext } from '../lib/ext'
import { IS_FIREFOX } from '../lib/platform'
/**
 * alarms wiring. Two alarms:
 *  - POLL: the receive backstop → pending + drain outbound + keep presence fresh
 *    (any authenticated call bumps last_seen, well under the 90s window). On
 *    Firefox it's ALSO the WS-reconnect wake (spike §3b).
 *  - RETRY: a short one-shot kick to drain the outbound queue promptly after a
 *    send hit an outage (the POLL alarm is the durable backstop).
 */

export const POLL_ALARM = 'tabsend:poll'
export const RETRY_ALARM = 'tabsend:retry'

/**
 * Chrome enforces a 30s alarm floor (0.5 min); Firefox enforces a 1-min floor
 * (spike §3b — shorter is silently clamped), which is also its suspend-recovery
 * ceiling. Pick each platform's fastest legal period.
 */
const POLL_PERIOD_MINUTES = IS_FIREFOX ? 1 : 0.5

export async function ensurePollAlarm(): Promise<void> {
  const existing = await ext.alarms.get(POLL_ALARM)
  if (!existing) {
    await ext.alarms.create(POLL_ALARM, { periodInMinutes: POLL_PERIOD_MINUTES })
  }
}

export async function ensureRetryAlarm(): Promise<void> {
  const existing = await ext.alarms.get(RETRY_ALARM)
  if (!existing) {
    await ext.alarms.create(RETRY_ALARM, { delayInMinutes: POLL_PERIOD_MINUTES })
  }
}

export async function clearRetryAlarm(): Promise<void> {
  await ext.alarms.clear(RETRY_ALARM)
}

/**
 * While the live socket is up, the alarm stands down [2026-11-13].
 *
 * Every 30-second tick used to run the whole round: heartbeat, the device list, the group
 * state, the group keys, the pending queue and the history, six requests, all day, from
 * every Chrome that was simply open. With the socket answering, that is all redundant: a
 * tab arrives over it, its pings keep presence fresh, and a device or group change is
 * announced on it. So a tick does the full round only when the socket has not been heard
 * from lately, or once every [FULL_POLL_EVERY_MS] as the backstop the poll has always been.
 * A tab that lands during a short drop is caught when the socket reopens (`open` → poll).
 */
export const FULL_POLL_EVERY_MS = 5 * 60_000

/** A ping every 30 s, answered within 10: a socket silent for longer than this is not up. */
export const STREAM_FRESH_MS =
  (WS_CLIENT_PING_INTERVAL_SECONDS + WS_CLIENT_PONG_TIMEOUT_SECONDS) * 1000 + 35_000

/** The tick's decision, pure. A time we do not know (a fresh browser session) is 0. */
export function fullPollDue(now: number, streamAliveAt: number, lastFullPollAt: number): boolean {
  if (now - streamAliveAt > STREAM_FRESH_MS) return true
  return now - lastFullPollAt >= FULL_POLL_EVERY_MS
}

// Both times live in storage.session, so a service worker that slept between two ticks
// still knows them; memory is the fallback where that area is missing. Wiped with the
// browser session, which only ever makes the next tick a full one.
const STREAM_ALIVE_KEY = 'streamAliveAt'
const FULL_POLL_KEY = 'lastFullPollAt'
const memory: Record<string, number> = {}

async function readTime(key: string): Promise<number> {
  const area = ext.storage?.session
  if (area) {
    try {
      const bag = await area.get(key)
      const value = bag[key]
      if (typeof value === 'number') return Math.max(value, memory[key] ?? 0)
    } catch {
      // fall through to memory
    }
  }
  return memory[key] ?? 0
}

async function writeTime(key: string, value: number): Promise<void> {
  memory[key] = value
  try {
    await ext.storage?.session?.set({ [key]: value })
  } catch {
    // memory still has it for as long as this worker lives
  }
}

export function noteStreamAlive(now = Date.now()): Promise<void> {
  return writeTime(STREAM_ALIVE_KEY, now)
}

export function noteFullPoll(now = Date.now()): Promise<void> {
  return writeTime(FULL_POLL_KEY, now)
}

export async function isFullPollDue(now = Date.now()): Promise<boolean> {
  const [alive, full] = await Promise.all([readTime(STREAM_ALIVE_KEY), readTime(FULL_POLL_KEY)])
  return fullPollDue(now, alive, full)
}

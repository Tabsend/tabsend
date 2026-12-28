import type { Endpoint } from './types'

/**
 * "Is this browser replacing Dia?" (PLANS.md P-31 item 2).
 *
 * A reinstalled browser or app pairs as a NEW device, and the relay renames it so
 * two entries never share a label ("Dia · Mac" comes back as "Dia 2 · Mac"). The
 * old entry stays in the group, and other devices keep sending to it. So, right
 * after a device pairs, during its OWN setup, it looks for an old offline copy of
 * itself and offers to replace it. This picks that old entry, or none.
 *
 * Why this is not the withdrawn "Remove old one" (SECURITY_REVIEW.md L1, L2, L5, L6):
 *  - It runs only on the device that just paired, about ITSELF. It never answers or
 *    accepts any device (L1): replacing removes the old entry and renames this one.
 *  - It never offers this device. It skips ids on this device's removed list, which on a
 *    device that has just paired is nearly always empty: a guard, not a protection.
 *  - The wording asks and shows the old entry's full name and when it was last seen;
 *    it does not assert that the two are the same (L2). The relay's own renaming is
 *    undone before comparing, so an honest relay's dedupe does not hide the match.
 *  - Times must be exactly `YYYY-MM-DDTHH:mm:ss.sssZ` naming a real instant, the GH4
 *    rule; anything else matches nothing. Names are compared after ASCII-only
 *    lowercasing and collapsing ASCII spaces, as UTF-16 code units, so Android
 *    (`logic/Replacing.kt`) and iOS (`TabsendKit/Replacing.swift`) give the same
 *    answer on every input (L6). All three run `shared/vectors/replacing-devices.json`.
 *
 * A candidate is another entry in the list that:
 *  - is not this device and not on this device's removed list;
 *  - is the same kind (a browser replaces a browser, a phone a phone);
 *  - has the same browser or app name once the relay's counter is stripped
 *    ("Dia 2" and "Dia" are both "dia"), and the same computer name (the part after
 *    " · "; phones have none, so both are empty);
 *  - is offline, and was last seen more than a day before `nowMs`, or at any time
 *    when the names clash exactly (`isNameClash`: the relay had to rename this
 *    device because the old one held its name, "Dia" and "Dia 2", owner 2026-11-12);
 *  - joined before this device did, and was last seen before this device joined.
 *
 * The exact clash is what a quick reinstall looks like (uninstall, install, pair
 * again within minutes). It never covers a name that itself ends in a number
 * ("Pixel 8" and "Pixel 9"), which the relay's dedupe makes indistinguishable from
 * two real phones; those still wait the day.
 *
 * With several (reinstalled more than once), the one seen most recently is "the old
 * one". Ties go to the newer `createdAt`, then the larger id, so every client picks
 * the same one.
 *
 * Residual (P-31): every input comes from the relay. A relay that lies about who is
 * offline can lead the user to remove a live device by choice; that device is told
 * it was removed and can pair again.
 */
export type ReplacingCandidate = Pick<
  Endpoint,
  'id' | 'label' | 'kind' | 'presence' | 'lastSeenAt' | 'createdAt'
>

/** How long an entry must have been quiet before it is offered: a day. */
export const REPLACE_QUIET_MS = 24 * 60 * 60 * 1000

const SEP = ' · '

/** The highest counter the relay's dedupe writes (`uniqueBrowserName`, `naming.ts`). */
const MAX_COUNTER = 99

/**
 * Milliseconds for exactly `YYYY-MM-DDTHH:mm:ss.sssZ` naming a real instant, else
 * null. The same rule as `isAcceptableKeyCreatedAt` (GH4), without the "ahead of
 * the clock" part.
 */
export function strictIsoMillis(text: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(text)) return null
  const at = Date.parse(text)
  if (Number.isNaN(at)) return null
  if (new Date(at).toISOString() !== text) return null
  return at
}

/** ASCII-only lowercase, runs of ASCII spaces, tabs and line breaks as one space, none at either end. */
export function normalizeName(name: string): string {
  let out = ''
  let pendingSpace = false
  for (let i = 0; i < name.length; i++) {
    const c = name.charCodeAt(i)
    if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) {
      pendingSpace = out.length > 0
      continue
    }
    if (pendingSpace) out += ' '
    pendingSpace = false
    out += c >= 0x41 && c <= 0x5a ? String.fromCharCode(c + 0x20) : name.charAt(i)
  }
  return out
}

/**
 * A normalized name without the relay's counter: "dia 2" → "dia", "pixel 9" →
 * "pixel". Only a trailing " N" with N from 2 to 99 and no leading zero, which is
 * what the dedupe writes; "dia 1", "dia 02" and "dia 100" stay as they are.
 */
export function withoutCounter(normalized: string): string {
  const space = normalized.lastIndexOf(' ')
  if (space <= 0) return normalized
  const digits = normalized.slice(space + 1)
  if (!/^[1-9][0-9]?$/.test(digits)) return normalized
  const n = Number(digits)
  if (n < 2 || n > MAX_COUNTER) return normalized
  return normalized.slice(0, space)
}

/** The two halves a match compares: the app name without its counter, and the computer name. */
export function replacingKey(label: string): { app: string; computer: string } {
  const i = label.indexOf(SEP)
  const app = i === -1 ? label : label.slice(0, i)
  const computer = i === -1 ? '' : label.slice(i + SEP.length)
  return { app: withoutCounter(normalizeName(app)), computer: normalizeName(computer) }
}

/** The app half of a label as shown: "Dia" from "Dia · MacBook Pro". For "Replace Dia". */
export function appNameOf(label: string): string {
  const i = label.indexOf(SEP)
  return i === -1 ? label : label.slice(0, i)
}

export function findReplacedSelf<E extends ReplacingCandidate>(
  selfId: string,
  list: readonly E[],
  removed: readonly string[],
  nowMs: number,
): E | null {
  const self = list.find((e) => e.id === selfId)
  if (!self) return null
  const selfCreated = strictIsoMillis(self.createdAt)
  if (selfCreated === null) return null
  const mine = replacingKey(self.label)
  if (mine.app === '') return null

  let best: { e: E; seen: number; created: number } | null = null
  for (const e of list) {
    if (e.id === selfId || removed.includes(e.id)) continue
    if (e.kind !== self.kind) continue
    if (e.presence === 'online') continue
    const seen = strictIsoMillis(e.lastSeenAt)
    const created = strictIsoMillis(e.createdAt)
    if (seen === null || created === null) continue
    if (nowMs - seen <= REPLACE_QUIET_MS && !isNameClash(self.label, e.label)) continue
    if (created >= selfCreated || seen >= selfCreated) continue
    const theirs = replacingKey(e.label)
    if (theirs.app !== mine.app || theirs.computer !== mine.computer) continue
    if (
      !best ||
      seen > best.seen ||
      (seen === best.seen && created > best.created) ||
      (seen === best.seen && created === best.created && e.id > best.e.id)
    ) {
      best = { e, seen, created }
    }
  }
  return best?.e ?? null
}

/**
 * True when `newer` carries exactly `older`'s name, or that name plus the relay's
 * counter: "Dia 2 · Mac" and "Dia · Mac", "S24 von Benjamin 2" and "S24 von Benjamin".
 * The computer halves must be equal. False when `older`'s own app name already ends
 * in a counter-shaped number ("Pixel 8", "Dia 2"): the dedupe continues such a series
 * ("Pixel 8" to "Pixel 9"), so a clash there cannot be told from two real devices.
 */
export function isNameClash(newerLabel: string, olderLabel: string): boolean {
  const n = splitLabel(newerLabel)
  const o = splitLabel(olderLabel)
  if (n.computer !== o.computer) return false
  if (o.app === '' || withoutCounter(o.app) !== o.app) return false
  return n.app === o.app || withoutCounter(n.app) === o.app
}

function splitLabel(label: string): { app: string; computer: string } {
  const i = label.indexOf(SEP)
  const app = i === -1 ? label : label.slice(0, i)
  const computer = i === -1 ? '' : label.slice(i + SEP.length)
  return { app: normalizeName(app), computer: normalizeName(computer) }
}

/** An old entry that a newer one with its name seems to have replaced. */
export interface ReplacedPair<E> {
  old: E
  newer: E
}

/**
 * "Replaced by Dia 2?" on the old entry's row, on ANY device's device list
 * (PLANS.md P-31 item 5, owner 2026-11-12). For the copies the setup question
 * missed. Unlike `findReplacedSelf` this runs on devices that did not just pair, so
 * it is stricter: names must clash exactly (`isNameClash`), and both copies must
 * have been in the group for more than a day.
 *
 * An old entry is listed when it is not the viewing device, not on its removed
 * list and not on its `kept` list (the old ids the user answered "Keep" for on this
 * device); is offline and was last seen more than a day before `nowMs`; and a newer
 * entry exists that is not removed, is the same kind, clashes with its name, joined
 * after it and more than a day before `nowMs`, and was last seen after it. With
 * several newer entries, the one seen most recently, then the newer `createdAt`, then
 * the larger id. Pairs come sorted by the old entry's id (UTF-16 code units).
 *
 * Nothing here answers or accepts the newer entry (L1): the row's only action is the
 * ordinary Remove of the old one, and "Keep" only hides the line on this device.
 * Residual: every input comes from the relay, and a device that joined with a
 * look-alike name (P-23 already told the user about it) makes an offline real one
 * look replaced. Removing it is the user's choice, it is told, and can pair again.
 */
export function findReplacedOthers<E extends ReplacingCandidate>(
  viewerId: string,
  list: readonly E[],
  removed: readonly string[],
  kept: readonly string[],
  nowMs: number,
): ReplacedPair<E>[] {
  const out: ReplacedPair<E>[] = []
  for (const old of list) {
    if (old.id === viewerId || removed.includes(old.id) || kept.includes(old.id)) continue
    if (old.presence === 'online') continue
    const oldSeen = strictIsoMillis(old.lastSeenAt)
    const oldCreated = strictIsoMillis(old.createdAt)
    if (oldSeen === null || oldCreated === null) continue
    if (nowMs - oldSeen <= REPLACE_QUIET_MS) continue

    let best: { e: E; seen: number; created: number } | null = null
    for (const n of list) {
      if (n.id === old.id || removed.includes(n.id)) continue
      if (n.kind !== old.kind) continue
      const seen = strictIsoMillis(n.lastSeenAt)
      const created = strictIsoMillis(n.createdAt)
      if (seen === null || created === null) continue
      if (created <= oldCreated || seen <= oldSeen) continue
      if (nowMs - created <= REPLACE_QUIET_MS) continue
      if (!isNameClash(n.label, old.label)) continue
      if (
        !best ||
        seen > best.seen ||
        (seen === best.seen && created > best.created) ||
        (seen === best.seen && created === best.created && n.id > best.e.id)
      ) {
        best = { e: n, seen, created }
      }
    }
    if (best) out.push({ old, newer: best.e })
  }
  out.sort((a, b) => (a.old.id < b.old.id ? -1 : a.old.id > b.old.id ? 1 : 0))
  return out
}

import {
  appNameOf,
  browserNameFromLabel,
  detectPlatform,
  deviceNameFromLabel,
  type Endpoint,
  endpointsKnownTo,
  findReplacedOthers,
  heldTabChoices,
  isPhonePlatform,
  type Platform,
} from '@tabsend/shared'
import { getOutbox, listEndpoints } from '../lib/api'
import type { ChooserView, DeviceRow, DevicesView, HeldTab, Registration } from '../lib/model'
import { heldTabsOnly, isTargetGone } from '../lib/outbound'
import { isOpenableWebUrl, isStaleEndpoint } from '../lib/policy'
import {
  getCachedEndpoints,
  getOutbound,
  getPrefs,
  getRegistration,
  getSettings,
  getUnreachableDevices,
  setRegistration,
} from '../lib/storage'
import { groupResetNotice, refreshGroupReset } from './groupreset'
import { relayHealth } from './health'
import { keptDeviceIds } from './kept'
import {
  currentDeviceWatch,
  newDeviceNotices,
  recordEndpoints,
  reviewNotices,
  vanishedNotices,
} from './newdevices'
import { orderTargets } from './prefs'
import { currentSession } from './session'
import { pruneUnreachableWith } from './unreachable'

/**
 * A fetch already in flight, shared by anything asking in the same moment.
 *
 * Opening the popup sets off three independent callers within a few hundred ms:
 * the service worker's own wake-up bootstrap, the chooser view build, and then
 * the send's target lookup when a row is clicked. Each used to issue its own
 * `GET /v1/endpoints`, so the click paid for a round trip whose answer the
 * chooser had just received. They now share one request.
 *
 * Deliberately tiny: this coalesces concurrent callers, it is NOT a cache with a
 * lifetime. `getCachedEndpoints` is the cache, and it is allowed to be stale;
 * this must never be, because a send seals to the key it returns.
 */
let inFlight: Promise<Endpoint[]> | null = null

/**
 * Fetch the group's endpoint list from the relay and refresh the local cache.
 * Throws on network/relay failure (callers that must tolerate offline fall back
 * to `getCachedEndpoints`).
 */
export function fetchEndpoints(): Promise<Endpoint[]> {
  if (inFlight) return inFlight
  const run = (async () => {
    const session = await currentSession()
    if (!session) return []
    const list = await listEndpoints(
      session.registration.relayUrl,
      session.registration.deviceToken,
    )
    await recordEndpoints(list, session.registration.endpointId)
    await adoptOwnLabel(list)
    // A fresh list is the only one that may clear a "not connected" device (P-20).
    await pruneUnreachableWith(list).catch(() => undefined)
    return list
  })()
  // Cleared the moment it settles, success or failure — a rejected request must
  // not be handed to the next caller, and the next caller is often a retry.
  inFlight = run
  const clear = (): void => {
    if (inFlight === run) inFlight = null
  }
  run.then(clear, clear)
  return run
}

/**
 * This browser's registration with the name the list gives it, or null when nothing
 * changes. A rename made on another device reaches this browser only through the
 * list; without this, Settings and the sender name on every send kept the old name.
 */
export function withOwnLabel(reg: Registration, list: readonly Endpoint[]): Registration | null {
  const listed = list.find((e) => e.id === reg.endpointId)?.label
  if (!listed || listed === reg.label) return null
  return { ...reg, label: listed, browserName: browserNameFromLabel(listed) }
}

async function adoptOwnLabel(list: readonly Endpoint[]): Promise<void> {
  // Read again rather than reuse the session's copy: a rename may have landed meanwhile.
  const reg = await getRegistration()
  const next = reg ? withOwnLabel(reg, list) : null
  if (next) await setRegistration(next)
}

/** True for endpoints that may be shown as send targets (self + console excluded). */
function isSelectableTarget(endpoint: Endpoint, selfEndpointId: string): boolean {
  return endpoint.id !== selfEndpointId && endpoint.kind !== 'console'
}

/** The list of endpoints this install may send to, ordered per SourcePrefs. */
export async function targetEndpoints(endpoints: Endpoint[]): Promise<Endpoint[]> {
  const session = await currentSession()
  if (!session) return []
  const prefs = await getPrefs()
  const selectable = endpoints.filter((e) => isSelectableTarget(e, session.registration.endpointId))
  return orderTargets(selectable, prefs)
}

/**
 * Build the chooser view model. Uses fresh endpoints when reachable, else the
 * cache, so the popup still renders (and can send) while briefly offline.
 *
 * `cached` skips the network entirely and builds from the last-known list. That
 * is what the popup asks for FIRST: every millisecond between the toolbar click
 * and the first row on screen is a millisecond of "Loading…", and the cache is
 * kept fresh by every fetch, poll and delivery. The networked build follows and
 * re-renders in place. (The Android share sheet paints from its own
 * `Store.cachedEndpoints` for exactly this reason, where the cost is even more
 * visible — the sharing app stays frozen until the sheet draws.)
 */
export async function buildChooserView(opts: { cached?: boolean } = {}): Promise<ChooserView> {
  const session = await currentSession()
  if (!session)
    return {
      registered: false,
      targets: [],
      pending: [],
      held: [],
      primaryPinned: false,
      newDevices: [],
      review: [],
      vanished: [],
      unreachable: [],
    }

  // The reset that waits (P-18 item 12) is read beside the list, never in front of
  // it; the cached pass shows what was stored, the networked one what is current.
  const groupResetRead = opts.cached
    ? Promise.resolve()
    : refreshGroupReset().then(
        () => undefined,
        () => undefined,
      )

  // Independent reads, so the popup waits on the slowest rather than the sum.
  // The outbox call used to run only AFTER the endpoint fetch had resolved,
  // which put two full round trips in front of the first row.
  const [endpoints, outbox, prefs, outbound, health, settings] = await Promise.all([
    opts.cached ? getCachedEndpoints() : fetchEndpoints().catch(() => getCachedEndpoints()),
    opts.cached
      ? Promise.resolve([])
      : getOutbox(session.registration.relayUrl, session.registration.deviceToken).catch(
          // relay unreachable — the ⏳ row is then empty and the held list carries it
          () => [],
        ),
    getPrefs(),
    getOutbound(),
    relayHealth(),
    getSettings(),
  ])

  const ordered = await targetEndpoints(endpoints)
  const recent = new Set(prefs.recentTargetIds)

  // The ⏳ pending row's SOURCE OF TRUTH is the server outbox (sent-but-unacked)
  // [ADR-0010, paying chunk-3's debt]; the local outbound queue only ADDS sends
  // not yet accepted by the relay (source offline). Both read as "waiting for
  // <target>" from the user's side. Live drain arrives via the WS `acked` event.
  const pendingCounts = new Map<string, number>()
  const bump = (targetEndpointId: string): void => {
    pendingCounts.set(targetEndpointId, (pendingCounts.get(targetEndpointId) ?? 0) + 1)
  }
  for (const row of outbox) bump(row.targetEndpointId)

  // Tabs still on THIS browser. Kept out of the ⏳ count above: that row means
  // "the relay has it, the target is asleep", which is a promise we can't make
  // about something the relay has never seen. Console history copies never
  // appear — they aren't tabs the user sent anywhere — and that exclusion runs
  // through `heldTabsOnly` so this list and the counts in the give-up
  // announcements cannot come to disagree about what a "tab" is.
  //
  // A tab whose device has left the group says so (P-15 item 3). "Left" is
  // judged against the devices this browser has accepted, as the drain judges
  // it, so a device it removed counts as gone even while a relay keeps listing
  // it; and the devices offered instead are `heldTabChoices`, never the raw
  // list, since the relay picks when this question is asked (L3).
  const selfId = session.registration.endpointId
  const stored = await currentDeviceWatch().catch(() => undefined)
  const watch = stored?.selfId === selfId ? stored : undefined
  const acceptedIds = new Set(endpointsKnownTo(watch, endpoints).map((e) => e.id))
  const choices = heldTabChoices(watch, endpoints, selfId).map((e) => e.id)
  const held: HeldTab[] = heldTabsOnly(outbound).map((item) => {
    const row: HeldTab = {
      id: item.id,
      targetEndpointId: item.targetEndpointId,
      createdAt: item.createdAt,
    }
    if (item.title) row.title = item.title
    if (item.url) row.url = item.url
    if (item.targetLabel) row.targetLabel = item.targetLabel
    if (isTargetGone(item, acceptedIds)) {
      row.targetGone = true
      if (watch?.removed?.includes(item.targetEndpointId)) row.removedHere = true
      // Without a web address there is nothing to seal again (a queue from a
      // build that kept none), so there is nothing to offer.
      if (isOpenableWebUrl(item.url)) row.choices = choices
    }
    return row
  })

  const now = Date.now()
  // After the fetch: a fetch that spots a device must show its banner in the
  // render it feeds, not one render later.
  const newDevices = await newDeviceNotices()
  const review = await reviewNotices()
  const vanished = await vanishedNotices()
  await groupResetRead
  const groupReset = await groupResetNotice().catch(() => undefined)
  // After the fetch, which prunes it: a device paired again must not still read as broken.
  const unreachable = await getUnreachableDevices().catch(() => [])
  const unreachableIds = new Set(unreachable.map((d) => d.endpointId))
  const view: ChooserView = {
    registered: true,
    targets: ordered.map((endpoint) => ({
      endpoint,
      // "Main" marks where a one-click send goes, so it only means something
      // while one-click sending is on.
      isPrimary: settings.toolbarClickMode === 'quicksend' && endpoint.id === prefs.primaryTargetId,
      isRecent: recent.has(endpoint.id),
      stale: isStaleEndpoint(endpoint, now),
      ...(unreachableIds.has(endpoint.id) ? { unreachable: true } : {}),
    })),
    pending: [...pendingCounts].map(([targetEndpointId, count]) => ({ targetEndpointId, count })),
    held,
    primaryPinned: prefs.primaryPinned,
    newDevices,
    review,
    vanished,
    unreachable,
  }
  if (prefs.primaryTargetId) view.primaryTargetId = prefs.primaryTargetId
  if (groupReset) view.groupReset = groupReset
  // Read alongside the fetch above rather than after it. On the networked build
  // that fetch votes on reachability via the transport handler, so the verdict a
  // cached-first render shows can lag by one pass — the networked render landing
  // moments later carries the current one.
  if (health) view.relay = health
  return view
}

/**
 * Distinct device names on OTHER endpoints — the select options for a joining
 * browser ("this browser is on my <existing device>"). Endpoints registered
 * before the deviceName field existed fall back to parsing it out of their
 * label, so pre-existing devices still show up as suggestions.
 *
 * Only a device of the same kind as this browser's own is offered: a browser on a
 * computer is never on someone's iPhone. Without this, the iPhone app (which
 * names its device) was offered as a place for a new desktop browser while the
 * Android app (which does not) was not. `ownPlatform` is this browser's.
 */
export function deviceChoicesForBrowser(
  endpoints: readonly Endpoint[],
  selfId: string,
  ownPlatform: Platform,
): string[] {
  const onPhone = isPhonePlatform(ownPlatform)
  return [
    ...new Set(
      endpoints
        .filter((e) => e.id !== selfId && isPhonePlatform(e.platform) === onPhone)
        .map((e) => e.deviceName ?? deviceNameFromLabel(e.label))
        .filter((name): name is string => Boolean(name)),
    ),
  ].sort((a, b) => a.localeCompare(b))
}

/**
 * The manage-devices view (dogfood pass-2 #4): EVERY endpoint in the group,
 * including self, with the device tie — plus the distinct existing
 * device names that power the join "which device is this?" select (pass-2 #1).
 * Uses fresh endpoints when reachable, else the cache, so it still renders offline.
 *
 * `cached` skips the network and builds from the last-known list. That is how an
 * open page repaints when the cache changes: a fetch here would write the cache
 * again and set the page off once more.
 */
export async function buildDevicesView(opts: { cached?: boolean } = {}): Promise<DevicesView> {
  const session = await currentSession()
  if (!session) {
    return {
      registered: false,
      devices: [],
      existingDeviceNames: [],
      newDevices: [],
      review: [],
      vanished: [],
    }
  }

  // Read beside the list (P-18 item 12); a failure leaves the stored state standing.
  const groupResetRead = opts.cached
    ? Promise.resolve()
    : refreshGroupReset().then(
        () => undefined,
        () => undefined,
      )
  let endpoints: Endpoint[]
  try {
    endpoints = opts.cached ? await getCachedEndpoints() : await fetchEndpoints()
  } catch {
    endpoints = await getCachedEndpoints()
  }

  const selfId = session.registration.endpointId
  const now = Date.now()
  // "Replaced by Dia 2?" (P-31 item 5): this browser's removed and kept lists.
  const watch = await currentDeviceWatch()
  const removed = watch?.selfId === selfId ? (watch.removed ?? []) : []
  const replaced = new Map(
    findReplacedOthers(selfId, endpoints, removed, await keptDeviceIds(selfId), now).map(
      (p) => [p.old.id, p.newer] as const,
    ),
  )
  const devices: DeviceRow[] = endpoints.map((endpoint) => {
    const row: DeviceRow = {
      endpointId: endpoint.id,
      label: endpoint.label,
      isSelf: endpoint.id === selfId,
      // A last-seen time is a fact about the past, so this holds for a cached list too.
      stale: isStaleEndpoint(endpoint, now),
    }
    if (endpoint.deviceName) row.deviceName = endpoint.deviceName
    if (endpoint.uninstalledAt) row.uninstalled = true
    const newer = replaced.get(endpoint.id)
    if (newer) row.replacedBy = { name: appNameOf(newer.label), lastSeenAt: endpoint.lastSeenAt }
    return row
  })

  const existingDeviceNames = deviceChoicesForBrowser(endpoints, selfId, detectPlatform())

  await groupResetRead
  const groupReset = await groupResetNotice().catch(() => undefined)
  return {
    registered: true,
    selfEndpointId: selfId,
    devices,
    existingDeviceNames,
    newDevices: await newDeviceNotices(),
    review: await reviewNotices(),
    vanished: await vanishedNotices(),
    ...(groupReset ? { groupReset } : {}),
  }
}

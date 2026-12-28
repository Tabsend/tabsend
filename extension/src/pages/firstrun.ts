import { detectPlatform, parseVouch, resolveBrowserName } from '@tabsend/shared'
import { ext } from '../lib/ext'
import { failureText } from '../lib/failure-text'
import { t } from '../lib/i18n'
import { localizePage } from '../lib/i18n-dom'
import type { DevicesView, PendingSwitch, ReplaceOffer, StateView } from '../lib/model'
import { parsePairingInput } from '../lib/pairing'
import { shouldWarnSoloGroup } from '../lib/policy'
import { requestRelayAccess } from '../lib/relay-access'
import { onEndpointsCacheChanged } from '../lib/storage'
import {
  browserNameSeed,
  deviceNameSeed,
  monthDayLine,
  relayAccessCopy,
  relaySwitchCopy,
  soloGroupCopy,
} from '../lib/strings'
import {
  askNewDeviceName,
  removeIfConfirmed,
  renderDeviceList as renderDeviceListRows,
} from './device-list'
import {
  type ResetCardState,
  renderDeviceNotices,
  resetNotices,
  runStopReset,
} from './newdevice-banner'
import { wirePairingBox } from './pairing-box'
import { rpcOk } from './rpc-client'

// The page's static text, in the visitor's language, before anything else runs.
localizePage()

/**
 * First-run onboarding for relay-owned groups:
 *  1. Pair screen — name this browser (always prefilled: its real name when a
 *     signal gives one, else the family as an openly-flagged guess) and paste a
 *     pairing link. The link includes the secret and relay address, so no relay
 *     configuration or group choice is required here.
 *  2. Device screen — create or select the device this browser runs on.
 *  3. Manage screen — the flow ENDS on a real devices surface (list,
 *     rename, remove, pair-another with copy-link), never a dead page.
 */

const $ = <T extends HTMLElement>(id: string): T => {
  const el = document.getElementById(id)
  // i18n-ignore: developer error, never shown
  if (!el) throw new Error(`missing #${id}`)
  return el as T
}

const errorEl = $('error')
const browserNameInput = $<HTMLInputElement>('browser-name')
const browserHint = $('browser-hint')
const pairingLinkInput = $<HTMLInputElement>('pairing-link-input')
const deviceNew = $<HTMLInputElement>('device-new')

type Screen = 'name' | 'device' | 'manage'

function showScreen(screen: Screen): void {
  for (const s of ['name', 'device', 'manage'] as Screen[]) {
    $(`screen-${s}`).classList.toggle('hidden', s !== screen)
  }
}

/** True while the browser-name box holds an UNVERIFIED guess (see `main`). */
let nameIsGuess = false

/**
 * Pre-select an unverified guess so one keystroke replaces it. A prefilled name
 * must never be harder to correct than an empty box was to fill.
 */
function selectBrowserName(): void {
  browserNameInput.focus()
  browserNameInput.select()
}

function showError(message: string): void {
  errorEl.textContent = message
  errorEl.classList.add('visible')
}
function clearError(): void {
  errorEl.classList.remove('visible')
}

// --- an unfinished relay move ----------------------------------------------
/**
 * Setup entered from settings, with a relay already chosen and the OLD pairing
 * still live. That combination is new: choosing a different relay used to unpair
 * on the spot, which meant this screen could only ever be reached with nothing
 * left to lose, and backing out of it left the browser stranded (dogfood
 * 2026-08-05). Now the move is only an intention until the new relay accepts
 * this browser, so the screen owes the user three things: where they are
 * heading, what they still have until they finish, and a way to keep it.
 *
 * The pairing link is pre-filled from what they pasted in settings. That field
 * normalizes a link down to a base URL, so it is the only copy left.
 */
function enterPendingSwitch(state: StateView, pending: PendingSwitch): void {
  showScreen('name')
  $('switch-note').classList.add('visible')
  $('switch-target').textContent = relaySwitchCopy.target(pending.relayUrl)

  const keep = $<HTMLButtonElement>('switch-keep')
  if (state.registered) {
    $('switch-cost').textContent = relaySwitchCopy.cost(state.relayUrl)
    keep.textContent = relaySwitchCopy.keep(state.relayUrl)
    keep.style.display = 'inline-block'
    // The browser is already named, and its own name beats a fresh guess.
    if (state.browserName) {
      browserNameInput.value = state.browserName
      nameIsGuess = false
      browserHint.classList.remove('visible')
    }
  } else {
    // No pairing to keep: an older interrupted move, or an unpair in between.
    $('switch-cost').textContent = ''
    keep.style.display = 'none'
  }

  if (pending.pairingLink && !pairingLinkInput.value.trim()) {
    pairingLinkInput.value = pending.pairingLink
    $('switch-link-note').textContent = relaySwitchCopy.reusedLink()
    $('switch-link-note').classList.add('visible')
  }
}

/**
 * Abandon the move and carry on where this browser already was. Nothing was
 * given up to start it, so there is nothing to restore; a reload lands on the
 * manage screen for the relay it never left.
 */
async function keepCurrentRelay(): Promise<void> {
  clearError()
  const keep = $<HTMLButtonElement>('switch-keep')
  keep.disabled = true
  try {
    await rpcOk({ type: 'cancelSwitch' })
    location.reload()
  } catch (err) {
    showError(failureText(err))
    keep.disabled = false
  }
}

// --- device (join) selection state -----------------------------------------
let selectedExisting: string | null = null

function renderExistingDevices(names: string[]): void {
  const box = $('existing-devices')
  box.replaceChildren()
  $('device-existing-hint').style.display = names.length > 0 ? 'block' : 'none'
  for (const name of names) {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'device-choice'
    btn.textContent = name
    btn.addEventListener('click', () => {
      selectedExisting = name
      deviceNew.value = ''
      for (const el of box.querySelectorAll('.device-choice')) el.classList.remove('selected')
      btn.classList.add('selected')
    })
    box.append(btn)
  }
}

// --- manage devices ---------------------------------------------------------
/** The state this screen was entered with — needed to age the solo notice in. */
let manageState: StateView | null = null
let manageIsLive = false

/** The relay/group settings live on the options page; send the user straight there. */
function openConnectionSettings(): void {
  void ext.tabs.create({ url: ext.runtime.getURL('options.html#connection') })
}

function openSettings(): void {
  void ext.tabs.create({ url: ext.runtime.getURL('options.html') })
}

async function refreshManage(opts: { cached?: boolean } = {}): Promise<DevicesView> {
  const res = await rpcOk<{ ok: true; devices: DevicesView }>({ type: 'getDevices', ...opts })
  renderDeviceList(res.devices)
  renderSoloNotice(res.devices)
  renderNewDevices(res.devices)
  return res.devices
}

/** The reset card's page-side state (P-18 item 12), kept across re-renders. */
const resetCard: ResetCardState = { busy: false }
/** The view the notices were last drawn from, so an answer lands on the current one. */
let noticesView: DevicesView | undefined

/**
 * "Joined, then disappeared" (GH7) and the reset that waits (P-18 item 12). A device
 * that joins is told once as a notification and is otherwise just in the list (P-23).
 */
function renderNewDevices(view: DevicesView): void {
  noticesView = view
  const refreshAfter = (done: Promise<unknown>): void => {
    void done.then(() => refreshManage()).catch((err) => showError(failureText(err)))
  }
  renderDeviceNotices(
    $('new-devices'),
    {
      vanished: view.vanished ?? [],
      ...resetNotices(resetCard, view.groupReset),
    },
    {
      stopReset: (reset) => {
        void runStopReset(
          resetCard,
          reset,
          () => rpcOk({ type: 'stopGroupReset' }),
          () => renderNewDevices(noticesView ?? view),
        ).then(() => refreshManage().catch(() => undefined))
      },
      dismissReset: (reset) => {
        resetCard.dismissedFor = reset.requestedAt
        renderNewDevices(noticesView ?? view)
        void rpcOk({ type: 'dismissGroupReset', requestedAt: reset.requestedAt }).catch(
          () => undefined,
        )
      },
      dismissVanished: (n) => refreshAfter(rpcOk({ type: 'dismissVanished', endpointId: n.id })),
    },
  )
}

/**
 * The popup's "Remove it" lands here as `#remove=<id>`, because a popup cannot
 * hold a confirmation open. Asked once, then the hash is dropped so a reload
 * does not ask again.
 */
async function removeFromHash(view: DevicesView): Promise<void> {
  const match = /^#remove=(.+)$/.exec(location.hash)
  if (!match?.[1]) return
  history.replaceState(null, '', location.pathname)
  const id = decodeURIComponent(match[1])
  const dev = view.devices.find((d) => d.endpointId === id && !d.isSelf)
  if (dev) await confirmRemove(dev.endpointId, dev.label)
}

/**
 * "You are the only browser here" — the one thing the manage screen never said,
 * even though it is exactly what a half-migrated relay looks like from inside
 * (dogfood 2026-07-29). Suppressed while a group is new so a normal
 * first-pair run never sees it. Styled and worded like the options.html
 * relay-probe verdict (dogfood 2026-07-29 redesign): one finding, one action.
 */
function renderSoloNotice(view: DevicesView): void {
  const box = $('solo-notice')
  const warn = shouldWarnSoloGroup({
    deviceCount: view.devices.length,
    ...(manageState?.registeredAt ? { registeredAt: manageState.registeredAt } : {}),
    justRegistered: false,
  })
  box.classList.toggle('visible', warn)
  if (!warn) return
  $('solo-body').textContent = soloGroupCopy.body(manageState?.relayUrl ?? '')
}

function renderDeviceList(view: DevicesView): void {
  renderDeviceListRows($('device-list'), view.devices, {
    rename: (dev) => void promptRename(dev.endpointId, dev.label),
    remove: (dev) => void confirmRemove(dev.endpointId, dev.label),
    keep: (dev) => void keepDevice(dev.endpointId),
  })
}

/** "Keep" on a "Replaced by Dia 2?" line (P-31 item 5): local only, nothing goes to the relay. */
async function keepDevice(endpointId: string): Promise<void> {
  clearError()
  try {
    await rpcOk({ type: 'keepDevice', endpointId })
    await refreshManage({ cached: true })
  } catch (err) {
    showError(failureText(err))
  }
}

async function promptRename(endpointId: string, current: string): Promise<void> {
  const next = await askNewDeviceName(current)
  if (next === null || next.trim() === '' || next.trim() === current) return
  clearError()
  try {
    await rpcOk({ type: 'renameEndpoint', endpointId, label: next.trim() })
    await refreshManage()
  } catch (err) {
    showError(failureText(err))
  }
}

async function confirmRemove(endpointId: string, label: string): Promise<void> {
  const request = removeIfConfirmed({ endpointId, label }, (question) => window.confirm(question))
  if (!request) return
  clearError()
  try {
    await rpcOk(request)
    await refreshManage()
  } catch (err) {
    showError(failureText(err))
  }
}

function noteRename(message: string): void {
  const note = $('rename-note')
  note.textContent = message
  note.style.display = 'block'
}

/**
 * The tip to pin Tabsend to the toolbar. A new install hides the icon behind the
 * puzzle-piece menu, and the icon is the only way in, so a newcomer may think
 * nothing happened. Hidden once the browser says the icon is already pinned; a
 * browser that cannot say (older ones, or no answer) gets the tip.
 */
async function showPinTip(): Promise<void> {
  let pinned = false
  try {
    const settings = await ext.action?.getUserSettings?.()
    pinned = settings?.isOnToolbar === true
  } catch {
    pinned = false
  }
  $('pin-note').classList.toggle('visible', !pinned)
}

async function enterManage(state: StateView): Promise<void> {
  manageState = state
  void showPinTip()
  $('self-label-line').textContent = state.selfLabel
    ? t('firstrun.manage.youAre', { device: state.selfLabel })
    : ''
  $('manage-relay').textContent = state.relayUrl
  showScreen('manage')
  await removeFromHash(await refreshManage())
  // The same page-left-open rule as Settings: the list follows a device joining
  // while it is on screen, and is read again on every return to the tab.
  if (!manageIsLive) {
    manageIsLive = true
    onEndpointsCacheChanged(() => void refreshManage({ cached: true }).catch(() => undefined))
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') void refreshManage().catch(() => undefined)
    })
  }
}

/**
 * "Is this browser replacing Dia?" (PLANS.md P-31 item 2). Asked once, right after this
 * browser finished pairing, never on a later visit to this page. The service worker
 * picks the old entry (`background/replacing.ts`) and checks it again on the click.
 * "Replace" removes the old entry and gives this browser its name; it answers no device.
 */
async function offerReplace(): Promise<void> {
  let offer: ReplaceOffer | null
  try {
    offer = (
      await rpcOk<{ ok: true; replaceOffer: ReplaceOffer | null }>({ type: 'getReplaceOffer' })
    ).replaceOffer
  } catch {
    return // Only an offer: a relay hiccup here costs nothing but the question.
  }
  if (!offer) return
  renderReplaceOffer(offer)
}

/** The entry the replace box is about while it is on screen. */
let replacing: ReplaceOffer | null = null

function renderReplaceOffer(offer: ReplaceOffer): void {
  replacing = offer
  $('replace-title').textContent = t('firstrun.replace.title', { app: offer.appName })
  $('replace-body').textContent = replaceBodyText(offer)
  $('replace-confirm').textContent = t('firstrun.replace.confirm', { app: offer.appName })
  $('replace-keep').textContent = t('firstrun.replace.keep')
  $('replace-note').textContent = t('firstrun.replace.note', { app: offer.appName })
  $('replace-offer').classList.add('visible')
}

/**
 * The box's body. An entry seen within the day before this browser paired was offered
 * only because of the name clash (a quick reinstall): "since <today>" would read
 * oddly, so it says the old one went offline shortly before this browser was set up.
 */
function replaceBodyText(offer: ReplaceOffer): string {
  return offer.recent
    ? t('firstrun.replace.bodyRecent', { old: offer.label })
    : t('firstrun.replace.body', { old: offer.label, date: monthDayLine(offer.lastSeenAt) })
}

function closeReplaceOffer(): void {
  replacing = null
  $('replace-offer').classList.remove('visible')
}

async function replaceOld(): Promise<void> {
  const offer = replacing
  if (!offer) return
  clearError()
  const confirm = $<HTMLButtonElement>('replace-confirm')
  const keep = $<HTMLButtonElement>('replace-keep')
  confirm.disabled = true
  keep.disabled = true
  try {
    const res = await rpcOk<{ ok: true; replaced: boolean }>({
      type: 'replaceSelf',
      endpointId: offer.endpointId,
    })
    closeReplaceOffer()
    if (!res.replaced) return
    $('rename-note').style.display = 'none'
    const now = await rpcOk<{ ok: true; state: StateView }>({ type: 'getState' })
    manageState = now.state
    $('self-label-line').textContent = now.state.selfLabel
      ? t('firstrun.manage.youAre', { device: now.state.selfLabel })
      : ''
    await refreshManage()
  } catch (err) {
    showError(failureText(err))
  } finally {
    confirm.disabled = false
    keep.disabled = false
  }
}

async function joinGroup(): Promise<void> {
  clearError()
  const browserName = browserNameInput.value.trim()
  const parsed = parsePairingInput(pairingLinkInput.value)
  if (!browserName) return showError(t('firstrun.error.nameMissing'))
  if (!parsed) return showError(t('firstrun.error.linkIncomplete'))
  // First await of the click: the browser asks only while the click lasts.
  if (!(await requestRelayAccess(parsed.relayUrl))) return showError(relayAccessCopy.denied())
  const btn = $<HTMLButtonElement>('join')
  btn.disabled = true
  try {
    const vouched = parseVouch(pairingLinkInput.value)
    await rpcOk<{ ok: true; state: StateView }>({
      type: 'joinGroup',
      relayUrl: parsed.relayUrl,
      code: parsed.code,
      browserName,
      ...(vouched ? { vouched } : {}),
    })
    // Now in the group → fetch existing devices for the CREATE-or-SELECT step.
    const dv = await rpcOk<{ ok: true; devices: DevicesView }>({ type: 'getDevices' })
    renderExistingDevices(dv.devices.existingDeviceNames)
    selectedExisting = null
    deviceNew.value = deviceNameSeed(detectPlatform())
    showScreen('device')
  } catch (err) {
    showError(failureText(err))
    btn.disabled = false
  }
}

async function confirmDevice(): Promise<void> {
  clearError()
  const deviceName = deviceNew.value.trim() || selectedExisting || ''
  if (!deviceName) return showError(t('firstrun.error.devicePick'))
  const btn = $<HTMLButtonElement>('device-confirm')
  btn.disabled = true
  const wanted = browserNameInput.value.trim()
  try {
    const res = await rpcOk<{ ok: true; state: StateView }>({ type: 'setDevice', deviceName })
    // The SW de-duplicates against the group at this point; if it had to, say so
    // plainly rather than letting the user discover a name they didn't choose.
    if (res.state.browserName && res.state.browserName !== wanted) {
      noteRename(
        t('firstrun.rename.duplicate', {
          wanted,
          device: deviceName,
          actual: res.state.browserName,
        }),
      )
    }
    await enterManage(res.state)
    await offerReplace()
  } catch (err) {
    showError(failureText(err))
    btn.disabled = false
  }
}

// --- boot -------------------------------------------------------------------
/**
 * Every control is wired BEFORE the first RPC. Wiring last (as this used to)
 * meant one slow or failing SW call left the buttons — "Pair another device"
 * above all — silently doing nothing (dogfood 2026-07-24).
 */
function wireControls(): void {
  $('settings-gear').addEventListener('click', openSettings)
  $('open-connection').addEventListener('click', openConnectionSettings)
  $('solo-connection').addEventListener('click', openConnectionSettings)
  $('switch-keep').addEventListener('click', () => void keepCurrentRelay())
  $('join').addEventListener('click', () => void joinGroup())
  $('device-confirm').addEventListener('click', () => void confirmDevice())
  $('replace-confirm').addEventListener('click', () => void replaceOld())
  $('replace-keep').addEventListener('click', closeReplaceOffer)
  wirePairingBox({
    trigger: $<HTMLButtonElement>('pair-another'),
    box: $('pairing-box'),
    qr: $('pairing-qr'),
    link: $<HTMLInputElement>('pairing-link'),
    note: $('pairing-note'),
    localOnly: $('pairing-local-only'),
    copy: $<HTMLButtonElement>('copy-link'),
    copyNote: $('copy-note'),
  })
}

async function main(): Promise<void> {
  wireControls()

  // Browser-name default: ALWAYS prefill. A browser that names itself gets its
  // real name; one that hides behind Chrome (Dia, Comet, Arc) gets "Chrome" with
  // the hint saying so, pre-selected so one keystroke replaces it. Never an empty
  // box. [dogfood pass-2 #1]
  void resolveBrowserName().then((suggestion) => {
    // The user may have started typing while the probes resolved — never clobber.
    if (browserNameInput.value.trim()) return
    browserNameInput.value = browserNameSeed(suggestion)
    nameIsGuess = !suggestion.confident
    if (nameIsGuess) {
      // The sentence itself is in the page (data-i18n on #browser-hint).
      browserHint.classList.add('visible')
      if (!$('screen-name').classList.contains('hidden')) selectBrowserName()
    }
  })
  try {
    const res = await rpcOk<{ ok: true; state: StateView }>({ type: 'getState' })

    // A move in flight outranks everything below: a registered browser that is
    // half-way to another relay must land on the screen that finishes (or
    // abandons) the move, not on the manage screen for the relay it is leaving.
    if (res.state.pendingSwitch) {
      enterPendingSwitch(res.state, res.state.pendingSwitch)
    } else if (res.state.registered) {
      // Already set up: a join that never finished the device step lands back on
      // it; otherwise straight to manage.
      if (!res.state.deviceName) {
        const dv = await rpcOk<{ ok: true; devices: DevicesView }>({ type: 'getDevices' })
        renderExistingDevices(dv.devices.existingDeviceNames)
        deviceNew.value = deviceNameSeed(detectPlatform())
        showScreen('device')
      } else {
        await enterManage(res.state)
      }
    } else {
      showScreen('name')
      $('hosted-offer').classList.add('visible')
      if (res.state.removedNotice) {
        showError(t('firstrun.error.removed'))
      }
    }
  } catch (err) {
    // Land on the pair screen rather than a blank page — pairing is the one
    // thing still worth offering when we can't read our own state.
    showScreen('name')
    showError(failureText(err))
  } finally {
    // Explicit state-applied flag for end-to-end setup assertions.
    document.body.dataset.ready = '1'
  }
}

void main()

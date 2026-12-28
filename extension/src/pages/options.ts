import type { ClientSettings } from '@tabsend/shared'
import { ext } from '../lib/ext'
import { failureText } from '../lib/failure-text'
import { isRelayDown } from '../lib/health'
import { t } from '../lib/i18n'
import { localizePage } from '../lib/i18n-dom'
import type {
  ChooserView,
  DeviceRow,
  DevicesView,
  RelayChangeResult,
  RelayProbe,
  StateView,
} from '../lib/model'
import { parsePairingInput } from '../lib/pairing'
import { IS_FIREFOX } from '../lib/platform'
import { hasRelayAccess, requestRelayAccess } from '../lib/relay-access'
import { browserTlsHint, normalizeRelayUrl } from '../lib/relay-url'
import { onEndpointsCacheChanged } from '../lib/storage'
import {
  isNotRegistered,
  relayAccessCopy,
  relayDownLine,
  relayProbeCopy,
  relaySwitchCopy,
} from '../lib/strings'
import { askNewDeviceName, removeIfConfirmed, renderDeviceList } from './device-list'
import { wirePairingBox } from './pairing-box'
import { rpcOk } from './rpc-client'
import { wireHelpRows } from './share-box'

// The page's static text, in the visitor's language, before anything else runs.
localizePage()

/**
 * Settings surface (ADR-0008 §7): toolbar click mode, per-source primary target
 * (view / change / pin, ADR-0002), confirmation toggles, context-menu
 * visibility, the group's devices (rename, remove), and pairing (mirrors the
 * chooser/first-run pairing box — added so the code stays reachable when
 * quick-send mode removes the chooser popup).
 * Every control writes through the SW so there's one source of truth.
 */

const $ = <T extends HTMLElement>(id: string): T => {
  const el = document.getElementById(id)
  // i18n-ignore: developer error, never shown
  if (!el) throw new Error(`missing #${id}`)
  return el as T
}

const savedEl = $('saved')
function flashSaved(): void {
  savedEl.textContent = t('options.saved')
  window.setTimeout(() => {
    savedEl.textContent = ''
  }, 1200)
}

async function patch(settings: Partial<ClientSettings>): Promise<void> {
  await rpcOk({ type: 'setSettings', settings })
  flashSaved()
}

function renderSettings(s: ClientSettings): void {
  const oneClick = $<HTMLInputElement>('one-click')
  oneClick.checked = s.toolbarClickMode === 'quicksend'
  paintOneClick(oneClick.checked)
  oneClick.addEventListener('change', () => {
    paintOneClick(oneClick.checked)
    void patch({ toolbarClickMode: oneClick.checked ? 'quicksend' : 'chooser' })
  })

  const bind = (
    id: string,
    key: 'showSuccessToast' | 'showPendingRow' | 'contextMenusVisible' | 'notifyOnReceive',
  ) => {
    const box = $<HTMLInputElement>(id)
    box.checked = s[key]
    box.addEventListener('change', () => void patch({ [key]: box.checked }))
  }
  bind('success-toast', 'showSuccessToast')
  bind('pending-row', 'showPendingRow')
  bind('context-menus', 'contextMenusVisible')
  bind('notify-receive', 'notifyOnReceive')
  // Worded as the opt-out (owner, 2026-11-04), so the box is the opposite of the setting.
  const noImages = $<HTMLInputElement>('no-website-images')
  noImages.checked = !s.websiteImages
  noImages.addEventListener('change', () => void patch({ websiteImages: !noImages.checked }))

  // Page access for History pictures (owner, 2026-11-09). The browser holds the answer, so
  // the switch shows it; asked straight from the click, as browsers require.
  const pageAccess = { origins: ['https://*/*'] }
  const pagePictures = $<HTMLInputElement>('page-pictures')
  void ext.permissions
    ?.contains(pageAccess)
    .then((granted) => {
      pagePictures.checked = granted
    })
    .catch(() => undefined)
  pagePictures.addEventListener('change', () => {
    const asked = pagePictures.checked
      ? ext.permissions?.request(pageAccess)
      : ext.permissions?.remove(pageAccess).then(() => false)
    void Promise.resolve(asked)
      .catch(() => false)
      .then(() => ext.permissions?.contains(pageAccess))
      .then((granted) => {
        pagePictures.checked = Boolean(granted)
      })
  })
}

function openFirstRun(): void {
  void ext.tabs.create({ url: ext.runtime.getURL('firstrun.html') })
}

function secondaryButton(label: string, onClick: () => void): HTMLButtonElement {
  const btn = document.createElement('button')
  btn.type = 'button'
  btn.className = 'btn-secondary'
  btn.textContent = label
  btn.addEventListener('click', onClick)
  return btn
}

/**
 * Repaint the Connection panel from a fresh snapshot. Split from the wiring
 * below (`wireConnection`, run exactly once) because this page's state can
 * change WITHOUT it: setup finishes in another tab, another device removes this
 * browser, a move is completed or abandoned. It used to render once at load and
 * then insist on that picture forever, so a settings tab could sit there
 * offering to move the address of a group it had already left, and answer the
 * click with the internal "Tabsend is not registered yet." (dogfood 2026-08-05).
 */
function paintConnection(state: StateView): void {
  $('current-relay').textContent = state.registered
    ? state.relayUrl
    : state.removedNotice
      ? t('options.relay.removed')
      : t('options.relay.notSetUp')
  $('move-form').style.display = state.registered ? 'block' : 'none'
  $('setup-line').style.display = state.registered ? 'none' : 'block'
  paintRelayStatus(state)
  void paintRelayAccess(state)
  paintPendingSwitch(state)
  paintPairing(state)
}

/** Re-read the state and repaint. The page's one route back to the truth. */
async function refreshConnection(): Promise<StateView> {
  const res = await rpcOk<{ ok: true; state: StateView }>({ type: 'getState' })
  paintConnection(res.state)
  await refreshDevices(res.state)
  return res.state
}

// --- devices ----------------------------------------------------------------
/**
 * The group's devices, with Rename and Remove. This used to live only on the
 * manage screen, which nothing links to once a browser is paired, so a phone
 * that was uninstalled could not be removed from here (dogfood 2026-10-15).
 */
async function refreshDevices(state: StateView): Promise<void> {
  const block = $('devices-block')
  if (!state.registered) {
    block.style.display = 'none'
    return
  }
  const res = await rpcOk<{ ok: true; devices: DevicesView }>({ type: 'getDevices' })
  paintDevices(res.devices)
}

function paintDevices(view: DevicesView): void {
  $('devices-block').style.display = view.devices.length > 0 ? 'block' : 'none'
  renderDeviceList($('device-list'), view.devices, {
    rename: (dev) => void renameDevice(dev),
    remove: (dev) => void removeDevice(dev),
    keep: (dev) => void keepDevice(dev),
  })
}

/** "Keep" on a "Replaced by Dia 2?" line (P-31 item 5): local only, then repaint from the cache. */
async function keepDevice(dev: DeviceRow): Promise<void> {
  $('devices-error').classList.remove('visible')
  try {
    await rpcOk({ type: 'keepDevice', endpointId: dev.endpointId })
    const res = await rpcOk<{ ok: true; devices: DevicesView }>({
      type: 'getDevices',
      cached: true,
    })
    paintDevices(res.devices)
  } catch (err) {
    showDevicesError(err)
  }
}

function showDevicesError(err: unknown): void {
  const el = $('devices-error')
  el.textContent = failureText(err)
  el.classList.add('visible')
}

async function afterDeviceChange(change: Promise<unknown>): Promise<void> {
  $('devices-error').classList.remove('visible')
  try {
    await change
    flashSaved()
    await refreshConnection()
    // The primary-target menu lists the same devices.
    const res = await rpcOk<{ ok: true; chooser: ChooserView }>({ type: 'getChooser' })
    renderPrimary(res.chooser)
  } catch (err) {
    showDevicesError(err)
  }
}

async function renameDevice(dev: DeviceRow): Promise<void> {
  const next = (await askNewDeviceName(dev.label))?.trim()
  if (!next || next === dev.label) return
  await afterDeviceChange(
    rpcOk({ type: 'renameEndpoint', endpointId: dev.endpointId, label: next }),
  )
}

async function removeDevice(dev: DeviceRow): Promise<void> {
  const request = removeIfConfirmed(dev, (question) => window.confirm(question))
  if (!request) return
  await afterDeviceChange(rpcOk(request))
}

/**
 * Say whether the relay named above is actually answering. This page is where a
 * self-hoster lands when sends stop arriving, and it used to print the address
 * identically whether the relay was healthy or had been down all afternoon.
 */
function paintRelayStatus(state: StateView): void {
  const el = $('relay-status')
  const now = Date.now()
  if (!state.registered || !state.relay || !isRelayDown(state.relay, now)) {
    el.classList.remove('down')
    // Only claim health when a call has actually succeeded; an unknown state
    // says nothing rather than reassuring the user on no evidence.
    el.textContent = state.registered && state.relay?.lastOkAt ? t('options.relay.answering') : ''
    return
  }
  const minutes = Math.max(
    0,
    Math.round((now - Date.parse(state.relay.lastOkAt ?? state.relay.since)) / 60000),
  )
  el.classList.add('down')
  el.textContent = relayDownLine(state.relay.relayUrl, minutes)
}

/**
 * Paired, but the browser's permission to reach the relay is missing: taken
 * away in the browser's settings, or never given on a build that predates the
 * request at pairing. Every call fails then, so it overrides the outage line,
 * and the button asks again (a click, which the browser requires).
 */
async function paintRelayAccess(state: StateView): Promise<void> {
  const actions = $('relay-access-actions')
  actions.replaceChildren()
  if (!state.registered || !state.relayUrl || (await hasRelayAccess(state.relayUrl))) return
  const el = $('relay-status')
  el.classList.add('down')
  el.textContent = relayAccessCopy.missing(state.relayUrl)
  actions.append(
    secondaryButton(relayAccessCopy.allow, () => {
      void requestRelayAccess(state.relayUrl).then((granted) => {
        if (granted) void refreshConnection()
      })
    }),
  )
}

/**
 * An unfinished move to another relay. The two facts it has to carry are where
 * the user was heading and what they still have in the meantime — because the
 * answer to the second one is now "everything", and the whole reason this state
 * is safe to leave sitting there is that finishing it is still their choice.
 */
function paintPendingSwitch(state: StateView): void {
  const box = $('pending-switch')
  const actions = $('pending-actions')
  const pending = state.pendingSwitch
  actions.replaceChildren()
  if (!pending) {
    box.classList.remove('visible')
    return
  }
  box.classList.add('visible')
  $('pending-note').textContent = relaySwitchCopy.pending(pending.relayUrl)
  $('pending-sub').textContent = state.registered
    ? relaySwitchCopy.pendingSafe(state.relayUrl)
    : relaySwitchCopy.pendingUnpaired()
  actions.append(
    secondaryButton(t('options.pending.continueSetup'), openFirstRun),
    secondaryButton(t('options.pending.cancelMove'), () => void cancelPendingSwitch()),
  )
}

async function cancelPendingSwitch(): Promise<void> {
  const res = await rpcOk<{ ok: true; state: StateView }>({ type: 'cancelSwitch' })
  paintConnection(res.state)
  flashSaved()
}

/**
 * Stroke-style icon paths (matches chooser.html's settings-gear convention: 24×24
 * viewBox, currentColor, 2px stroke, set on the `<svg>` markup itself, not here).
 * One per verdict tone, so the result reads at a glance without relying on the
 * border colour alone.
 */
function probeIconNodes(tone: 'same' | 'different' | 'bad' | ''): SVGElement[] {
  const ns = 'http://www.w3.org/2000/svg'
  const shape = (name: 'path' | 'circle', attrs: Record<string, string>): SVGElement => {
    const element = document.createElementNS(ns, name)
    for (const [key, value] of Object.entries(attrs)) element.setAttribute(key, value)
    return element
  }
  switch (tone) {
    case 'same':
      return [shape('path', { d: 'M20 6 9 17l-5-5' })]
    case 'different':
      return [
        shape('path', { d: 'M12 9v4' }),
        shape('path', { d: 'M12 17h.01' }),
        shape('path', {
          d: 'M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0Z',
        }),
      ]
    case 'bad':
      return [
        shape('circle', { cx: '12', cy: '12', r: '10' }),
        shape('path', { d: 'm15 9-6 6' }),
        shape('path', { d: 'm9 9 6 6' }),
      ]
    case '':
      return []
  }
}

/**
 * The merged relay flow: one address in, one verdict out.
 *
 * This panel used to be two buttons, "Change address…" and "Connect to a
 * different relay…", over a paragraph explaining which was which. That made the
 * user classify their own situation up front and then punished a wrong guess with
 * an error, even though the extension can tell the two apart itself (`probeRelay`:
 * relayId, plus an authenticated call the wrong relay cannot fake). So instead:
 * ask where the relay is, detect, and offer only the action that fits what was
 * found. The verdict renders as a bordered box the width of the input above it
 * (an icon plus one line, action below), not a stray line under the Check
 * button (dogfood 2026-07-29).
 *
 * Nothing here commits on its own. `probeRelay` touches no storage, and each
 * action is a separate, labelled click:
 *   same      → changeRelayUrl (re-verifies, then swaps the URL; devices stay paired)
 *   different → switchToRelay (records the destination and opens setup; the
 *               current pairing is kept until the new relay accepts this browser)
 */

/**
 * The complete pairing link the user pasted, when what they pasted was one.
 * `normalizeRelayUrl` reduces it to a base URL and the input is rewritten with
 * that, so the `#c=` secret exists only in the moment before the check runs.
 * Held here to hand on to setup: losing it meant the next screen asked for the
 * one thing this field had just destroyed (dogfood 2026-08-05).
 */
let pastedPairingLink: string | null = null

function showProbe(tone: 'same' | 'different' | 'bad' | '', text: string): void {
  $('probe-result').className = `visible${tone ? ` ${tone}` : ''}`
  $('probe-icon').replaceChildren(...probeIconNodes(tone))
  $('probe-note').textContent = text
  $('probe-actions').replaceChildren()
}

function addProbeAction(label: string, onClick: () => void): HTMLButtonElement {
  const btn = secondaryButton(label, onClick)
  $('probe-actions').append(btn)
  return btn
}

/**
 * Every call in this panel needs a registration, and the page cannot assume it
 * still has one. Turn that single failure into the recovery it implies: repaint
 * from the truth, then offer setup on the address that was just typed rather
 * than an internal sentence and a dead end.
 */
async function handleUnpaired(err: unknown, relayUrl: string): Promise<boolean> {
  if (!isNotRegistered(err)) return false
  await refreshConnection()
  showProbe('bad', relayProbeCopy.notPaired())
  addProbeAction(t('options.move.setUpHere'), () => void beginSwitch(relayUrl))
  return true
}

/**
 * Record the destination (plus the link, if one was pasted) and open setup. The
 * current pairing is untouched: the browser only leaves its group once the new
 * relay has accepted it, so closing that tab costs nothing.
 */
async function beginSwitch(relayUrl: string): Promise<void> {
  const res = await rpcOk<{ ok: true; state: StateView }>({
    type: 'switchToRelay',
    relayUrl,
    ...(pastedPairingLink ? { pairingLink: pastedPairingLink } : {}),
  })
  paintConnection(res.state)
  openFirstRun()
}

function wireRelayMove(): void {
  const input = $<HTMLInputElement>('new-address')
  const check = $<HTMLButtonElement>('relay-check')

  const clearResult = (): void => {
    $('probe-result').className = ''
    $('probe-icon').replaceChildren()
    $('probe-note').textContent = ''
    $('probe-actions').replaceChildren()
    pastedPairingLink = null
  }

  /** Commit the address swap: same relay, so the group survives untouched. */
  const commitAddress = async (relayUrl: string, btn: HTMLButtonElement): Promise<void> => {
    // First await of the click: the browser asks only while the click lasts.
    if (!(await requestRelayAccess(relayUrl))) {
      showProbe('bad', relayAccessCopy.denied())
      return
    }
    btn.disabled = true
    try {
      const res = await rpcOk<{ ok: true; relayChange: RelayChangeResult }>({
        type: 'changeRelayUrl',
        relayUrl,
      })
      $('current-relay').textContent = res.relayChange.relayUrl
      showProbe('same', relayProbeCopy.updated(res.relayChange.relayUrl))
      input.value = ''
      flashSaved()
    } catch (err) {
      // Between probe and click the world moved (relay restarted empty, say).
      if (await handleUnpaired(err, relayUrl)) return
      showProbe('bad', failureText(err))
    }
  }

  const probe = async (): Promise<void> => {
    const raw = input.value
    let relayUrl: string
    try {
      relayUrl = normalizeRelayUrl(raw)
      // Capture the credentials BEFORE the field is rewritten with the base URL
      // they were carried on.
      pastedPairingLink = parsePairingInput(raw) ? raw.trim() : null
      input.value = relayUrl
    } catch (err) {
      showProbe('bad', failureText(err))
      return
    }
    // The check itself calls the address, so it needs the permission too. Still
    // the first await of the click or the Enter key.
    if (!(await requestRelayAccess(relayUrl))) {
      showProbe('bad', relayAccessCopy.denied())
      return
    }
    check.disabled = true
    showProbe('', t('options.move.checking'))
    try {
      const res = await rpcOk<{ ok: true; probe: RelayProbe }>({ type: 'probeRelay', relayUrl })
      const p = res.probe
      switch (p.verdict) {
        case 'same': {
          showProbe('same', p.verified ? relayProbeCopy.same() : relayProbeCopy.sameUnverified())
          const btn: HTMLButtonElement = addProbeAction(
            t('options.move.switchAddress'),
            () => void commitAddress(p.relayUrl, btn),
          )
          break
        }
        case 'different':
          showProbe('different', relayProbeCopy.different())
          addProbeAction(t('options.move.switchRelay'), () => void beginSwitch(p.relayUrl))
          break
        case 'unreachable':
          showProbe(
            'bad',
            [relayProbeCopy.unreachable(p.relayUrl), browserTlsHint(p.relayUrl)]
              .filter(Boolean)
              .join(' '),
          )
          break
        case 'error':
          showProbe('bad', relayProbeCopy.error(p.detail))
          break
      }
    } catch (err) {
      if (await handleUnpaired(err, relayUrl)) return
      showProbe('bad', failureText(err))
    } finally {
      check.disabled = false
    }
  }

  check.addEventListener('click', () => void probe())
  input.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') void probe()
  })
  // A verdict describes the address that was checked, not the one being typed.
  input.addEventListener('input', clearResult)
}

/**
 * Connection-panel wiring, run once. Everything here survives a repaint, so it
 * must never be attached from `paintConnection` — that ran on every refresh and
 * would stack a fresh listener on each one.
 */
function wireConnection(): void {
  $('change-relay').addEventListener('click', openFirstRun)
  wireRelayMove()
}

/**
 * Wired BEFORE any state loads: a failed getState/getChooser must never leave
 * the pair button looking dead — that failure mode is exactly what made pairing
 * unusable everywhere at once (dogfood 2026-07-24).
 */
function wirePairing(): void {
  wirePairingBox({
    trigger: $<HTMLButtonElement>('pair-device'),
    box: $('pairing-box'),
    qr: $('pairing-qr'),
    link: $<HTMLInputElement>('pairing-link'),
    note: $('pairing-note'),
    localOnly: $('pairing-local-only'),
    copy: $<HTMLButtonElement>('copy-link'),
    copyNote: $('copy-note'),
  })
  $('pairing-setup-link').addEventListener('click', () => {
    void ext.tabs.create({ url: ext.runtime.getURL('firstrun.html') })
  })
}

/** Registered browsers get the button; unregistered ones get the "set up first" note. */
function paintPairing(state: StateView): void {
  $('pairing-unregistered').style.display = state.registered ? 'none' : 'block'
  $('pair-device').style.display = state.registered ? 'inline-block' : 'none'
}

/** The "Send to" picker only shows while one-click sending is on. */
function paintOneClick(on: boolean): void {
  $('one-click-on').style.display = on ? 'block' : 'none'
  $('one-click-off').style.display = on ? 'none' : 'block'
}

/** The "Send to" value that means "not pinned: follow the last send". */
const LAST_USED = ''

/**
 * One-click's "Send to" picker. "The device I sent to last" is the unpinned
 * primary (it follows each send); naming a device pins it.
 */
function renderPrimary(view: ChooserView): void {
  const select = $<HTMLSelectElement>('send-to')
  select.replaceChildren()

  if (view.targets.length === 0) {
    const opt = document.createElement('option')
    opt.textContent = t('options.oneClick.noDevices')
    opt.disabled = true
    opt.selected = true
    select.append(opt)
    select.disabled = true
    return
  }

  const last = document.createElement('option')
  last.value = LAST_USED
  last.textContent = t('options.oneClick.lastDevice')
  last.selected = !view.primaryPinned
  select.append(last)
  for (const row of view.targets) {
    const opt = document.createElement('option')
    opt.value = row.endpoint.id
    opt.textContent = row.endpoint.label
    if (view.primaryPinned && row.endpoint.id === view.primaryTargetId) opt.selected = true
    select.append(opt)
  }
  select.disabled = false

  // Assigned, not added: this runs again after a device is renamed or removed.
  select.onchange = () => {
    const pinned = select.value !== LAST_USED
    const targetEndpointId = pinned ? select.value : (view.primaryTargetId ?? null)
    void rpcOk({ type: 'setPrimary', targetEndpointId, pinned }).then(flashSaved)
  }
}

function openShortcutSettings(): void {
  const url = IS_FIREFOX ? 'about:addons' : 'chrome://extensions/shortcuts'
  void ext.tabs.create({ url })
}

async function main(): Promise<void> {
  // Controls that need no loaded state go on first, so the page is never fully
  // inert just because the service worker was slow or asleep.
  $('open-shortcuts').addEventListener('click', openShortcutSettings)
  $('open-history').addEventListener('click', () => {
    void ext.tabs.create({ url: ext.runtime.getURL('history.html') })
  })
  wirePairing()
  wireConnection()
  // Rate stays hidden and Feedback gets its link even if the state below fails to load.
  wireHelpRows(
    {
      share: $('help-share'),
      rate: $('help-rate'),
      feedback: $('help-feedback'),
      note: $('help-note'),
    },
    undefined,
  )

  // Settings pages get left open for days. Setup finishing in another tab, a
  // move being abandoned, or another device removing this browser all happen
  // somewhere else entirely, so re-read on every return to the tab rather than
  // trusting a picture painted at load time.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') void refreshConnection().catch(() => undefined)
  })
  // A phone that scans the QR on this very page never takes the user away from
  // it, so the tab coming back is not enough: repaint when the list changes too.
  onEndpointsCacheChanged(() => {
    void rpcOk<{ ok: true; devices: DevicesView }>({ type: 'getDevices', cached: true })
      .then((res) => paintDevices(res.devices))
      .catch(() => undefined)
  })

  try {
    const [stateRes, settingsRes, chooserRes] = await Promise.all([
      rpcOk<{ ok: true; state: StateView }>({ type: 'getState' }),
      rpcOk<{ ok: true; settings: ClientSettings }>({ type: 'getSettings' }),
      rpcOk<{ ok: true; chooser: ChooserView }>({ type: 'getChooser' }),
    ])
    paintConnection(stateRes.state)
    wireHelpRows(
      {
        share: $('help-share'),
        rate: $('help-rate'),
        feedback: $('help-feedback'),
        note: $('help-note'),
      },
      stateRes.state.relayUrl,
    )
    renderSettings(settingsRes.settings)
    renderPrimary(chooserRes.chooser)
    await refreshDevices(stateRes.state)
  } catch (err) {
    const pageError = $('page-error')
    pageError.textContent = t('options.error.loadFailed', {
      error: failureText(err),
    })
    pageError.classList.add('visible')
  }
}

void main()

import { t } from '../lib/i18n'
import type { DeviceRow, RpcRequest } from '../lib/model'
import { monthDayLine, unreachableCopy } from '../lib/strings'

/**
 * The group's device list, with Rename and Remove on each row. Shared by the
 * manage screen and Settings, so the two never drift apart. Before this, the
 * list only lived on the manage screen, which nothing links to once a browser
 * is paired: an uninstalled phone could not be removed from Settings (dogfood
 * 2026-10-15). The pages decide what the buttons do.
 */
export interface DeviceListActions {
  rename: (dev: DeviceRow) => void
  remove: (dev: DeviceRow) => void
  /** "Keep" on a "Replaced by Dia 2?" line: hide it on this browser (P-31 item 5). */
  keep: (dev: DeviceRow) => void
}

export type DeviceRowAction = 'rename' | 'remove'

/**
 * Every device can be renamed. Never offer "Remove" for the endpoint this
 * browser runs as: it would orphan this install. Every other one is removable.
 */
export function deviceRowActions(dev: Pick<DeviceRow, 'isSelf'>): DeviceRowAction[] {
  return dev.isSelf ? ['rename'] : ['rename', 'remove']
}

/**
 * What a Remove sends once the user has said yes, or null when they said no.
 * Settings and the manage screen both remove through here: the relay's
 * `removeEndpoint` is the request that also writes the removal into this
 * browser's watch (`identity.removeEndpoint`, X13), and a page that sent anything
 * else would leave a device the relay keeps listing on the history key.
 */
export function removeIfConfirmed(
  dev: Pick<DeviceRow, 'endpointId' | 'label'>,
  confirm: (question: string) => boolean,
): Extract<RpcRequest, { type: 'removeEndpoint' }> | null {
  if (!confirm(t('devices.list.removeConfirm', { device: dev.label }))) return null
  return { type: 'removeEndpoint', endpointId: dev.endpointId }
}

/**
 * The row's second line, or '' for none. It names a problem and nothing else
 * (owner ruling 2026-11-12): the relay cannot know whether a closed phone will get
 * a tab, so "online", "offline" and "last seen" claimed more than anyone knows.
 */
export function deviceSubline(dev: Pick<DeviceRow, 'isSelf' | 'stale' | 'uninstalled'>): string {
  // Google or Apple proved Tabsend uninstalled there (P-31 item 3): said in red,
  // beside the row's Remove (owner's pick B, 2026-11-09).
  if (dev.uninstalled) return unreachableCopy.uninstalledStatus
  if (dev.isSelf) return t('devices.list.thisBrowser')
  if (dev.stale) return t('devices.status.notUsed')
  return ''
}

/**
 * "Replaced by Dia 2? Not online since October 30.", or '' for none (PLANS.md P-31
 * item 5). Shown on the OLD entry's row; its buttons are the row's own Remove (with
 * its confirm) and Keep, which only hides the line here. Never on this browser's row.
 */
export function replacedLine(dev: Pick<DeviceRow, 'isSelf' | 'replacedBy'>): string {
  if (dev.isSelf || !dev.replacedBy) return ''
  return t('devices.replaced.line', {
    new: dev.replacedBy.name,
    date: monthDayLine(dev.replacedBy.lastSeenAt),
  })
}

function replacedBlock(dev: DeviceRow, line: string, actions: DeviceListActions): HTMLElement {
  const box = document.createElement('div')
  box.className = 'dev-replaced'
  const text = document.createElement('div')
  text.className = 'dev-sub'
  text.textContent = line
  box.append(text)
  const buttons = document.createElement('div')
  buttons.className = 'dev-replaced-actions'
  const remove = document.createElement('button')
  remove.type = 'button'
  remove.className = 'linkish'
  remove.textContent = t('common.remove')
  remove.setAttribute('aria-label', t('devices.list.removeAria', { device: dev.label }))
  remove.addEventListener('click', () => actions.remove(dev))
  const keep = document.createElement('button')
  keep.type = 'button'
  keep.className = 'linkish'
  keep.textContent = t('devices.replaced.keep')
  keep.setAttribute('aria-label', t('devices.replaced.keepAria', { device: dev.label }))
  keep.addEventListener('click', () => actions.keep(dev))
  buttons.append(remove, keep)
  box.append(buttons)
  return box
}

export function renderDeviceList(
  list: HTMLElement,
  devices: readonly DeviceRow[],
  actions: DeviceListActions,
): void {
  list.replaceChildren()
  for (const dev of devices) {
    const li = document.createElement('li')

    // A red marker for an uninstalled phone only. Every other row keeps the empty
    // slot, so the names stay in one column.
    const dot = document.createElement('span')
    dot.className = dev.uninstalled ? 'dot broken' : 'dot'
    li.append(dot)

    const main = document.createElement('div')
    main.className = 'dev-main'
    const label = document.createElement('div')
    label.className = 'dev-label'
    label.textContent = dev.label
    main.append(label)
    const subline = deviceSubline(dev)
    if (subline) {
      const sub = document.createElement('div')
      sub.className = dev.uninstalled ? 'dev-sub broken' : 'dev-sub'
      sub.textContent = subline
      main.append(sub)
    }
    const replaced = replacedLine(dev)
    if (replaced) main.append(replacedBlock(dev, replaced, actions))
    li.append(main)

    const row = document.createElement('div')
    row.className = 'dev-actions'
    for (const action of deviceRowActions(dev)) {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'linkish'
      const renaming = action === 'rename'
      btn.textContent = renaming ? t('common.rename') : t('common.remove')
      btn.setAttribute(
        'aria-label',
        renaming
          ? t('devices.list.renameAria', { device: dev.label })
          : t('devices.list.removeAria', { device: dev.label }),
      )
      btn.addEventListener('click', () => actions[action](dev))
      row.append(btn)
    }
    li.append(row)
    list.append(li)
  }
}

/**
 * The rename dialog. Each page that shows the list carries the same
 * `#rename-dialog` markup (input `#rename-input`, buttons `#rename-ok` and
 * `#rename-cancel`). Resolves to the new name, or null when cancelled.
 */
export function askNewDeviceName(current: string): Promise<string | null> {
  const dialog = document.getElementById('rename-dialog') as HTMLDialogElement
  const input = document.getElementById('rename-input') as HTMLInputElement
  const ok = document.getElementById('rename-ok') as HTMLButtonElement
  const cancel = document.getElementById('rename-cancel') as HTMLButtonElement
  return new Promise((resolve) => {
    input.value = current
    dialog.showModal()
    input.focus()
    input.select()

    const finish = (result: string | null) => {
      ok.removeEventListener('click', onOk)
      cancel.removeEventListener('click', onCancel)
      dialog.removeEventListener('cancel', onCancel)
      input.removeEventListener('keydown', onKeydown)
      dialog.close()
      resolve(result)
    }
    const onOk = () => finish(input.value)
    const onCancel = () => finish(null)
    const onKeydown = (e: KeyboardEvent) => {
      if (e.key === 'Enter') onOk()
    }

    ok.addEventListener('click', onOk)
    cancel.addEventListener('click', onCancel)
    dialog.addEventListener('cancel', onCancel)
    input.addEventListener('keydown', onKeydown)
  })
}

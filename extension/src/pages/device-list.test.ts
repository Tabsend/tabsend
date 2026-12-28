import { afterEach, describe, expect, it } from 'vitest'
import type { DeviceRow } from '../lib/model'
import {
  deviceRowActions,
  deviceSubline,
  removeIfConfirmed,
  renderDeviceList,
  replacedLine,
} from './device-list'
import { installFakePage, uninstallFakePage } from './test-dom'

describe('device list rows', () => {
  it('offers Rename and Remove on every other device', () => {
    expect(deviceRowActions({ isSelf: false })).toEqual(['rename', 'remove'])
  })

  it('never offers Remove on this browser, which would orphan the install', () => {
    expect(deviceRowActions({ isSelf: true })).toEqual(['rename'])
  })

  it('marks this browser in the line under its name, with no presence', () => {
    expect(deviceSubline({ isSelf: true, stale: false })).toBe('This browser')
  })

  it('says nothing about a healthy device (owner ruling 2026-11-12)', () => {
    expect(deviceSubline({ isSelf: false, stale: false })).toBe('')
  })

  it('says "Not used in 30 days" for a device last seen 31 days ago', () => {
    expect(deviceSubline({ isSelf: false, stale: true })).toBe('Not used in 30 days')
  })

  it('says "uninstalled" for a phone Google or Apple reported gone, and keeps Remove (P-31)', () => {
    const dev = { isSelf: false, stale: true, uninstalled: true }
    expect(deviceSubline(dev)).toBe('uninstalled')
    expect(deviceRowActions(dev)).toContain('remove')
  })

  it('removes through the request that records the removal, and only once confirmed (X13)', () => {
    const asked: string[] = []
    const dev = { endpointId: 'ep-phone', label: 'Pixel 8' }
    const decline = (question: string): boolean => {
      asked.push(question)
      return false
    }
    expect(removeIfConfirmed(dev, decline)).toBeNull()
    expect(removeIfConfirmed(dev, () => true)).toEqual({
      type: 'removeEndpoint',
      endpointId: 'ep-phone',
    })
    expect(asked).toEqual(['Remove “Pixel 8” from the group?'])
  })
})

describe('"Replaced by Dia 2?" line (P-31 item 5)', () => {
  const old: DeviceRow = {
    endpointId: 'ep-old',
    label: 'Dia · Mac',
    isSelf: false,
    stale: false,
    replacedBy: { name: 'Dia 2', lastSeenAt: '2026-10-30T12:00:00.000Z' },
  }
  afterEach(() => uninstallFakePage())

  it('names the newer one and when the old one was last online', () => {
    expect(replacedLine(old)).toBe('Replaced by Dia 2? Not online since October 30.')
  })

  it('is empty without a newer one, and never on this browser', () => {
    expect(replacedLine({ isSelf: false })).toBe('')
    expect(replacedLine({ ...old, isSelf: true })).toBe('')
  })

  it("Remove is the row's own Remove, Keep only reports the row", () => {
    const list = installFakePage('options.html').byId('device-list')
    const calls: string[] = []
    renderDeviceList(list as unknown as HTMLElement, [old], {
      rename: () => calls.push('rename'),
      remove: (d) => calls.push(`remove ${d.endpointId}`),
      keep: (d) => calls.push(`keep ${d.endpointId}`),
    })
    expect(list.textContent).toContain('Replaced by Dia 2?')
    const box = list.descendants().find((e) => e.classList.contains('dev-replaced'))
    const buttons = box?.descendants().filter((e) => e.tagName === 'button') ?? []
    expect(buttons.map((b) => b.textContent)).toEqual(['Remove', 'Keep'])
    for (const b of buttons) b.click()
    expect(calls).toEqual(['remove ep-old', 'keep ep-old'])
  })

  it('draws no line for a row without one', () => {
    const list = installFakePage('options.html').byId('device-list')
    renderDeviceList(
      list as unknown as HTMLElement,
      [{ endpointId: 'b', label: 'Pixel 9', isSelf: false, stale: false }],
      { rename: () => undefined, remove: () => undefined, keep: () => undefined },
    )
    expect(list.descendants().some((e) => e.classList.contains('dev-replaced'))).toBe(false)
  })
})

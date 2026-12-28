import { getKeptDevices, setKeptDevices } from '../lib/storage'
import { currentSession } from './session'

/**
 * The old entries the user answered "Keep" for on a "Replaced by Dia 2?" row line
 * (PLANS.md P-31 item 5), for this browser's current endpoint. A list kept for an
 * earlier pairing counts as empty.
 */
export async function keptDeviceIds(selfId: string): Promise<string[]> {
  const kept = await getKeptDevices()
  return kept?.selfId === selfId ? kept.ids : []
}

/**
 * "Keep": hide the line for this old entry on this browser. Nothing is sent to the
 * relay, and no device is answered or accepted (SECURITY_REVIEW.md L1).
 */
export async function keepDevice(endpointId: string): Promise<void> {
  const session = await currentSession()
  if (!session) return
  const selfId = session.registration.endpointId
  const ids = await keptDeviceIds(selfId)
  if (ids.includes(endpointId)) return
  await setKeptDevices({ selfId, ids: [...ids, endpointId] })
}

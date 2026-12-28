import { createHash, randomUUID } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import type { EncryptedEnvelope, Endpoint, RegisterResponse } from '@tabsend/shared'

/**
 * A stand-in "laptop" for trying the Android RELEASE build on an emulator
 * (docs/RELEASE_CHECKLIST.md §6, PLANS.md P-34). The release build is shrunk by R8, and
 * unit tests run on the debug build, so the only proof that R8 kept everything is the
 * real app talking to a real relay. This joins the relay as a browser would and seals and
 * opens with libsodium exactly as the extension does, so a send and a receive check the
 * phone's crypto byte for byte.
 *
 *   cd e2e && ../server/node_modules/.bin/tsx src/android-release-laptop.ts <command>
 *
 *   join <first-run link>   register as "Test laptop", print a link the phone pairs with
 *   mint                    print a fresh phone pairing link (each lasts 10 minutes)
 *   send <url> [title]      seal one tab to the newest phone
 *   groupkey                hand the phone a group history key (History needs one)
 *   inbox                   open, check and acknowledge what the phone sent
 *
 * RELAY (default http://127.0.0.1:8792) is the relay's plain-http browser listener;
 * STATE (default ./android-release-laptop.json) keeps this laptop's keys between runs.
 * The relay and the emulator setup are in the checklist.
 */
const sodium = createRequire(import.meta.url)(
  'libsodium-wrappers',
) as typeof import('libsodium-wrappers')

interface Laptop {
  endpointId: string
  token: string
  pubkey: string
  privkey: string
}

const RELAY = process.env.RELAY ?? 'http://127.0.0.1:8792'
const STATE = process.env.STATE ?? 'android-release-laptop.json'

await sodium.ready
const b64 = sodium.base64_variants.ORIGINAL
const keyId = (k: string) => createHash('sha256').update(k).digest('base64url')

async function api<T>(method: string, path: string, token?: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = {}
  if (body !== undefined) headers['content-type'] = 'application/json'
  if (token) headers.authorization = `Bearer ${token}`
  const res = await fetch(`${RELAY}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await res.text()
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status}: ${text}`)
  return (text ? JSON.parse(text) : undefined) as T
}

const load = (): Laptop => JSON.parse(readFileSync(STATE, 'utf8')) as Laptop

/** The newest phone in the group: after a fresh install the old one is still listed. */
async function phone(me: Laptop): Promise<Endpoint> {
  const list = await api<Endpoint[]>('GET', '/v1/endpoints', me.token)
  const phones = list.filter((e) => e.kind === 'mobile')
  const newest = phones.sort((a, b) => a.createdAt.localeCompare(b.createdAt)).pop()
  if (!newest) throw new Error('No phone has joined yet.')
  return newest
}

function seal(me: Laptop, to: Endpoint, plaintext: string): EncryptedEnvelope {
  const nonce = sodium.randombytes_buf(sodium.crypto_box_NONCEBYTES)
  const ct = sodium.crypto_box_easy(
    sodium.from_string(plaintext),
    nonce,
    sodium.from_base64(to.e2ePubkey, b64),
    sodium.from_base64(me.privkey, b64),
  )
  return {
    alg: 'x25519-xsalsa20-poly1305/box',
    senderKeyId: keyId(me.pubkey),
    targetKeyId: keyId(to.e2ePubkey),
    nonce: sodium.to_base64(nonce, b64),
    ciphertext: sodium.to_base64(ct, b64),
  }
}

const mint = async (me: Laptop) =>
  (await api<{ link: string }>('POST', '/v1/pairing', me.token)).link

const [cmd, ...args] = process.argv.slice(2)
switch (cmd) {
  case 'join': {
    const code = new URLSearchParams(new URL(args[0] ?? '').hash.slice(1)).get('c')
    if (!code) throw new Error('Give the relay first-run pairing link.')
    const kp = sodium.crypto_box_keypair()
    const pubkey = sodium.to_base64(kp.publicKey, b64)
    const privkey = sodium.to_base64(kp.privateKey, b64)
    const res = await api<RegisterResponse>('POST', '/v1/endpoints/register', undefined, {
      label: 'Chrome · Test laptop',
      deviceName: 'Test laptop',
      kind: 'extension',
      browser: 'chrome',
      platform: 'linux',
      pushSubscription: { transport: 'none' },
      e2ePubkey: pubkey,
      pairingCode: code,
    })
    const me = {
      endpointId: String(res.endpointId),
      token: String(res.deviceToken),
      pubkey,
      privkey,
    }
    writeFileSync(STATE, JSON.stringify(me))
    console.log(await mint(me))
    break
  }
  case 'mint':
    console.log(await mint(load()))
    break
  case 'send': {
    const me = load()
    const to = await phone(me)
    const payload = JSON.stringify({
      url: args[0],
      title: args[1] ?? 'Release check',
      sentAt: new Date().toISOString(),
    })
    const res = await api('POST', '/v1/messages', me.token, {
      items: [
        { id: randomUUID(), targetEndpointId: String(to.id), envelope: seal(me, to, payload) },
      ],
    })
    console.log('sent', JSON.stringify(res))
    break
  }
  case 'groupkey': {
    const me = load()
    const to = await phone(me)
    const key = sodium.to_base64(sodium.randombytes_buf(32), b64)
    const record = JSON.stringify({ key, keyId: keyId(key), createdAt: new Date().toISOString() })
    const res = await api('POST', '/v1/group-keys', me.token, {
      items: [
        { id: randomUUID(), targetEndpointId: String(to.id), envelope: seal(me, to, record) },
      ],
    })
    console.log('group key', JSON.stringify(res))
    break
  }
  case 'inbox': {
    const me = load()
    const members = await api<Endpoint[]>('GET', '/v1/endpoints', me.token)
    const pending = await api<Array<{ id: string; envelope: EncryptedEnvelope }>>(
      'GET',
      '/v1/messages?pending=1',
      me.token,
    )
    if (pending.length === 0) console.log('nothing waiting')
    for (const m of pending) {
      const e = m.envelope
      // The sender is whoever's published key the envelope names, as the extension checks.
      const from = members.find((d) => keyId(d.e2ePubkey) === e.senderKeyId)
      if (!from || e.targetKeyId !== keyId(me.pubkey)) {
        console.log('KEY IDS DO NOT MATCH a group member, not opened:', m.id)
        continue
      }
      const plain = sodium.crypto_box_open_easy(
        sodium.from_base64(e.ciphertext, b64),
        sodium.from_base64(e.nonce, b64),
        sodium.from_base64(from.e2ePubkey, b64),
        sodium.from_base64(me.privkey, b64),
      )
      console.log(`opened, from ${from.label}:`, sodium.to_string(plain))
      await api('POST', `/v1/messages/${m.id}/ack`, me.token)
    }
    break
  }
  default:
    console.log('commands: join <link> | mint | send <url> [title] | groupkey | inbox')
}

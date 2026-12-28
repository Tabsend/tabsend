#!/usr/bin/env node
// Uploads a signed Tabsend Android App Bundle (.aab) to Google Play as a DRAFT release,
// through the Google Play Developer API. No packages to install: Node only.
//
//   node android/tools/upload-play-bundle.mjs --check-access            # is the setup working?
//   node android/tools/upload-play-bundle.mjs --dry-run <bundle.aab>    # every check, uploads nothing
//   node android/tools/upload-play-bundle.mjs <bundle.aab>              # checks, asks, uploads
//
// What it does, in order: reads the bundle (package, versionCode, who signed it), reads the
// release notes from docs/STORE_LISTING*.md, signs in with the service account, opens an
// "edit" in Play, checks the versionCode is newer than anything Play has, and stops there for
// a dry run. A real run then asks you to type "upload <versionCode>", uploads the bundle,
// puts it on the track as a draft release with the notes, validates, and commits.
//
// The draft still needs a person: in Play Console, open the track, "Review release", then
// "Start rollout". Nothing reaches testers until that click.
//
// The service account key is a credential. It stays on this Mac, outside the repo
// (default: ~/Tabsend signing/play-service-account.json). This script reads it, sends
// only a signed token to Google, and never prints it. Setup: docs/PLAY_UPLOAD.md.
//
// Exit codes: 0 all good, 1 a check failed or the upload failed, 2 it could not run
// (no key, bad arguments). 2 means "unknown", never "fine".

import { X509Certificate, createHash, createSign } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { inflateRawSync } from 'node:zlib'

export const PACKAGE_NAME = 'io.tabsend.app'
// SHA-256 fingerprint of the upload key's certificate (public). Changes only if the upload
// key is reset in Play Console; then update it here and in docs/PLAY_UPLOAD.md.
export const UPLOAD_KEY_SHA256 =
  'CD:F5:9E:BB:0E:6D:AF:D4:EF:43:0A:3B:F9:B6:DB:36:69:1C:53:CF:36:6F:E1:B7:E6:B2:A9:BF:B9:74:8E:78'
export const NOTES_LIMIT = 500
export const DEFAULT_KEY = join(homedir(), 'Tabsend signing', 'play-service-account.json')

const TOKEN_URL = 'https://oauth2.googleapis.com/token'
const SCOPE = 'https://www.googleapis.com/auth/androidpublisher'
const API = 'https://androidpublisher.googleapis.com/androidpublisher/v3/applications'
const UPLOAD_API = 'https://androidpublisher.googleapis.com/upload/androidpublisher/v3/applications'
const ANDROID_NS = 'http://schemas.android.com/apk/res/android'
const here = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(here, '..', '..')

const HELP = `Upload a signed Tabsend .aab to Google Play as a draft release.

Usage:
  upload-play-bundle.mjs --check-access
  upload-play-bundle.mjs --dry-run <bundle.aab> [options]
  upload-play-bundle.mjs <bundle.aab> [options]

Options:
  --track <name>        internal (default), closed (alpha), open (beta), or the name of
                        another closed testing track. Production is not done here.
  --dry-run             Run every check. Upload nothing, commit nothing.
  --check-access        Only test the sign-in and list the tracks Play has. No bundle needed.
  --yes                 Skip the typed confirmation (for scripts). Without a terminal
                        and without --yes, a real upload refuses to run.
  --replace-draft       Replace a different draft release already on the track.
  --notes-version <v>   Which "What's new in v<v>" section holds the notes
                        (default: the bundle's versionName).
  --notes-file <path>   Use a file with <en-US>...</en-US> blocks instead of the docs.
  --languages <list>    Note languages to send (default: en-US,de-DE).
  --key <path>          Service account key (default: ~/Tabsend signing/play-service-account.json,
                        or the TABSEND_PLAY_SERVICE_ACCOUNT variable).
  --expect-fingerprint  SHA-256 of the signing certificate to require
                        (default: the Tabsend upload key).
`

export class UserError extends Error {
  constructor(message, code = 1) {
    super(message)
    this.code = code
  }
}

// ---------------------------------------------------------------------------------------
// Arguments

export function parseArgs(argv) {
  const o = {
    bundle: null,
    track: 'internal',
    languages: ['en-US', 'de-DE'],
    dryRun: false,
    checkAccess: false,
    yes: false,
    replaceDraft: false,
    help: false,
    notesVersion: null,
    notesFile: null,
    key: process.env.TABSEND_PLAY_SERVICE_ACCOUNT || DEFAULT_KEY,
    expectFingerprint: UPLOAD_KEY_SHA256,
  }
  const rest = [...argv]
  const take = (flag) => {
    const v = rest.shift()
    if (v === undefined || v.startsWith('--')) throw new UserError(`${flag} needs a value.`, 2)
    return v
  }
  while (rest.length) {
    const a = rest.shift()
    switch (a) {
      case '--help':
      case '-h':
        o.help = true
        break
      case '--dry-run':
        o.dryRun = true
        break
      case '--check-access':
        o.checkAccess = true
        break
      case '--yes':
        o.yes = true
        break
      case '--replace-draft':
        o.replaceDraft = true
        break
      case '--track':
        o.track = take(a)
        break
      case '--notes-version':
        o.notesVersion = take(a)
        break
      case '--notes-file':
        o.notesFile = take(a)
        break
      case '--key':
        o.key = take(a)
        break
      case '--expect-fingerprint':
        o.expectFingerprint = take(a)
        break
      case '--languages':
        o.languages = take(a)
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
        break
      default:
        if (a.startsWith('--')) throw new UserError(`Unknown option ${a}.`, 2)
        if (o.bundle) throw new UserError('Give one bundle file, not two.', 2)
        o.bundle = a
    }
  }
  if (!o.help && !o.checkAccess && !o.bundle) {
    throw new UserError('Give the path of the signed .aab (or use --check-access).', 2)
  }
  if (o.dryRun && o.yes) throw new UserError('--dry-run and --yes do not go together.', 2)
  return o
}

const TRACK_ALIASES = { internal: 'internal', closed: 'alpha', alpha: 'alpha', open: 'beta', beta: 'beta' }

export function normalizeTrack(name) {
  const lower = String(name).toLowerCase()
  if (lower === 'production' || lower === 'prod') {
    throw new UserError(
      'Production releases are not made by this script. Promote the release in Play Console.',
      2,
    )
  }
  if (TRACK_ALIASES[lower]) return TRACK_ALIASES[lower]
  if (/^[A-Za-z0-9_.-]+$/.test(name)) return name
  throw new UserError(`"${name}" is not a track name.`, 2)
}

// ---------------------------------------------------------------------------------------
// Reading the bundle (a zip whose manifest is an aapt2 protobuf)

export function readZipEntries(buf) {
  let eocd = -1
  const lowest = Math.max(0, buf.length - 22 - 65535)
  for (let i = buf.length - 22; i >= lowest; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i
      break
    }
  }
  if (eocd < 0) throw new UserError('This file is not a zip archive, so it is not a bundle.')
  const count = buf.readUInt16LE(eocd + 10)
  const cdOffset = buf.readUInt32LE(eocd + 16)
  if (count === 0xffff || cdOffset === 0xffffffff) {
    throw new UserError('Zip64 archives are not supported.')
  }
  const entries = new Map()
  let p = cdOffset
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new UserError('The zip directory is damaged.')
    const nameLen = buf.readUInt16LE(p + 28)
    const extraLen = buf.readUInt16LE(p + 30)
    const commentLen = buf.readUInt16LE(p + 32)
    entries.set(buf.toString('utf8', p + 46, p + 46 + nameLen), {
      method: buf.readUInt16LE(p + 10),
      csize: buf.readUInt32LE(p + 20),
      offset: buf.readUInt32LE(p + 42),
    })
    p += 46 + nameLen + extraLen + commentLen
  }
  return entries
}

export function readZipEntry(buf, entry) {
  const p = entry.offset
  if (buf.readUInt32LE(p) !== 0x04034b50) throw new UserError('The zip file is damaged.')
  const start = p + 30 + buf.readUInt16LE(p + 26) + buf.readUInt16LE(p + 28)
  const raw = buf.subarray(start, start + entry.csize)
  if (entry.method === 0) return raw
  if (entry.method === 8) return inflateRawSync(raw)
  throw new UserError(`The zip uses compression type ${entry.method}, which is not supported.`)
}

function readVarint(buf, pos) {
  let result = 0
  let shift = 0
  for (;;) {
    if (pos >= buf.length) throw new Error('truncated protobuf')
    const b = buf[pos++]
    result += (b & 0x7f) * 2 ** shift
    if (!(b & 0x80)) return [result, pos]
    shift += 7
    if (shift > 63) throw new Error('bad varint')
  }
}

function readFields(buf) {
  const out = []
  let pos = 0
  while (pos < buf.length) {
    let tag
    ;[tag, pos] = readVarint(buf, pos)
    const field = Math.floor(tag / 8)
    const wire = tag % 8
    if (wire === 0) {
      let value
      ;[value, pos] = readVarint(buf, pos)
      out.push({ field, wire, value })
    } else if (wire === 2) {
      let len
      ;[len, pos] = readVarint(buf, pos)
      if (pos + len > buf.length) throw new Error('truncated protobuf')
      out.push({ field, wire, value: buf.subarray(pos, pos + len) })
      pos += len
    } else if (wire === 1) {
      pos += 8
    } else if (wire === 5) {
      pos += 4
    } else {
      throw new Error('bad wire type')
    }
  }
  return out
}

const text = (fields, n) => {
  const f = fields.find((x) => x.field === n && x.wire === 2)
  return f ? f.value.toString('utf8') : ''
}

function readAttribute(bytes) {
  const f = readFields(bytes)
  let value = text(f, 3)
  if (!value) {
    // Numbers can be stored only in the compiled item: Item.prim (7) -> int_decimal (6).
    const item = f.find((x) => x.field === 6 && x.wire === 2)
    const prim = item && readFields(item.value).find((x) => x.field === 7 && x.wire === 2)
    const num = prim && readFields(prim.value).find((x) => x.field === 6 && x.wire === 0)
    if (num) value = String(num.value)
  }
  return { ns: text(f, 1), name: text(f, 2), value }
}

// aapt2 XmlNode: element (1) -> name (3), attribute (4: ns 1, name 2, value 3, item 6).
export function parseManifest(bytes) {
  const node = readFields(bytes)
  const el = node.find((f) => f.field === 1 && f.wire === 2)
  if (!el) throw new UserError('The bundle manifest has no root element.')
  const fields = readFields(el.value)
  if (text(fields, 3) !== 'manifest') throw new UserError('The bundle manifest is not a manifest.')
  return fields.filter((f) => f.field === 4 && f.wire === 2).map((f) => readAttribute(f.value))
}

function derNode(buf, pos) {
  const tag = buf[pos]
  let len = buf[pos + 1]
  let head = 2
  if (len & 0x80) {
    const n = len & 0x7f
    len = 0
    for (let i = 0; i < n; i++) len = len * 256 + buf[pos + 2 + i]
    head = 2 + n
  }
  return { tag, pos, start: pos + head, end: pos + head + len }
}

function* derChildren(buf, node) {
  let p = node.start
  while (p < node.end) {
    const c = derNode(buf, p)
    yield c
    p = c.end
  }
}

// The first certificate inside a PKCS#7 SignedData (META-INF/*.RSA): its SHA-256 fingerprint.
export function signerFingerprint(pkcs7) {
  try {
    const contentInfo = derNode(pkcs7, 0)
    const explicit = [...derChildren(pkcs7, contentInfo)].find((c) => c.tag === 0xa0)
    const signedData = derNode(pkcs7, explicit.start)
    const certs = [...derChildren(pkcs7, signedData)].find((c) => c.tag === 0xa0)
    const first = derNode(pkcs7, certs.start)
    return new X509Certificate(pkcs7.subarray(first.pos, first.end)).fingerprint256
  } catch {
    return null
  }
}

export function readBundleInfo(buf) {
  let entries
  let attrs
  try {
    entries = readZipEntries(buf)
    const manifest = entries.get('base/manifest/AndroidManifest.xml')
    if (!manifest) {
      throw new UserError(
        'There is no base/manifest/AndroidManifest.xml in this file. It is not an Android App Bundle (is it an .apk?).',
      )
    }
    attrs = parseManifest(readZipEntry(buf, manifest))
  } catch (e) {
    if (e instanceof UserError) throw e
    throw new UserError(`The bundle could not be read (${e.message}). Is the file damaged?`)
  }
  const attr = (ns, name) => attrs.find((a) => a.ns === ns && a.name === name)?.value
  const versionName = attr(ANDROID_NS, 'versionName') ?? ''
  const names = [...entries.keys()]
  const sf = names.filter((n) => /^META-INF\/[^/]+\.SF$/i.test(n))
  const sig = names.filter((n) => /^META-INF\/[^/]+\.(RSA|DSA|EC)$/i.test(n))
  const signed = sf.length > 0 && sig.length > 0
  return {
    packageName: attr('', 'package') ?? '',
    versionCode: Number(attr(ANDROID_NS, 'versionCode')),
    versionName,
    // The Play build's versionName is "0.12.0 (Play 854 · 01bece4)"; the number is what the docs use.
    semver: versionName.match(/^\d+(?:\.\d+)*/)?.[0] ?? versionName,
    signed,
    signer: signed ? signerFingerprint(readZipEntry(buf, entries.get(sig[0]))) : null,
    sha256: createHash('sha256').update(buf).digest('hex'),
  }
}

// ---------------------------------------------------------------------------------------
// Release notes: the Play block in docs/STORE_LISTING.md (English) and STORE_LISTING_DE.md.

const NOTE_SOURCES = [
  { file: 'docs/STORE_LISTING.md', heading: "What's new in v" },
  { file: 'docs/STORE_LISTING_DE.md', heading: 'Was ist neu in v' },
]

export function parseNoteBlocks(block) {
  const out = []
  for (const m of block.matchAll(/<([A-Za-z]{2,3}(?:-[A-Za-z0-9]+)*)>\n([\s\S]*?)\n<\/\1>/g)) {
    out.push({ language: m[1], text: m[2].trim() })
  }
  return out
}

function playNotesFromDoc(doc, heading, version) {
  const lines = doc.split('\n')
  const start = lines.findIndex((l) => l.startsWith(`## ${heading}${version}`))
  if (start < 0) return []
  let end = lines.findIndex((l, i) => i > start && l.startsWith('## '))
  if (end < 0) end = lines.length
  const section = lines.slice(start, end)
  const marker = section.findIndex((l) => l.startsWith('**Google Play'))
  if (marker < 0) return []
  const open = section.findIndex((l, i) => i > marker && l.startsWith('```'))
  const close = section.findIndex((l, i) => i > open && l.startsWith('```'))
  if (open < 0 || close < 0) return []
  return parseNoteBlocks(section.slice(open + 1, close).join('\n'))
}

export function readReleaseNotes({ repoRoot, version, languages, notesFile, readFile = readFileSync }) {
  let found = []
  if (notesFile) {
    found = parseNoteBlocks(readFile(notesFile, 'utf8'))
  } else {
    for (const src of NOTE_SOURCES) {
      let doc
      try {
        doc = readFile(join(repoRoot, src.file), 'utf8')
      } catch {
        continue
      }
      found.push(...playNotesFromDoc(doc, src.heading, version))
    }
  }
  const notes = languages.map((l) => found.find((n) => n.language === l)).filter(Boolean)
  const missing = languages.filter((l) => !notes.some((n) => n.language === l))
  return { notes, missing }
}

// ---------------------------------------------------------------------------------------
// Google: service account sign-in and the Play API

export function loadAccount(path) {
  let raw
  try {
    raw = readFileSync(path, 'utf8')
  } catch {
    throw new UserError(
      `There is no Play key at ${path}.\nOne-time setup (about 15 minutes, only you can do it): docs/PLAY_UPLOAD.md.`,
      2,
    )
  }
  let account
  try {
    account = JSON.parse(raw)
  } catch {
    throw new UserError(`The file ${path} is not a service account key (not valid JSON).`, 2)
  }
  if (
    !account ||
    account.type !== 'service_account' ||
    typeof account.client_email !== 'string' ||
    typeof account.private_key !== 'string'
  ) {
    throw new UserError(
      `The file ${path} is not a service account key. Make a new JSON key (docs/PLAY_UPLOAD.md, step 4).`,
      2,
    )
  }
  return account
}

export function makeJwt(account, nowMs) {
  const b64 = (s) => Buffer.from(s).toString('base64url')
  const iat = Math.floor(nowMs / 1000)
  const head = b64(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))
  const claims = b64(
    JSON.stringify({ iss: account.client_email, scope: SCOPE, aud: TOKEN_URL, iat, exp: iat + 3000 }),
  )
  let sig
  try {
    sig = createSign('RSA-SHA256').update(`${head}.${claims}`).sign(account.private_key)
  } catch {
    throw new UserError('The key in the Play key file cannot sign. Is the file complete?', 2)
  }
  return `${head}.${claims}.${sig.toString('base64url')}`
}

export class PlayError extends Error {
  constructor(status, message, reason = '') {
    super(message)
    this.status = status
    this.reason = reason
  }
}

export function explainPlayError(e) {
  const blob = `${e.message} ${e.reason}`
  if (e.status === 0) return 'The network failed. Check the connection and run it again.'
  if (e.status === 400 && /invalid_grant|Invalid JWT/i.test(blob)) {
    return 'Google did not accept the key. It may be deleted in Google Cloud, or this Mac\'s clock is wrong. Make a new JSON key (docs/PLAY_UPLOAD.md, step 4).'
  }
  if (e.status === 401) return 'Google did not accept the sign-in. Make a new JSON key (docs/PLAY_UPLOAD.md, step 4).'
  if (e.status === 403 && /disabled|not been used|accessNotConfigured|SERVICE_DISABLED/i.test(blob)) {
    return 'The "Google Play Android Developer API" is not switched on in the Google Cloud project (docs/PLAY_UPLOAD.md, step 2).'
  }
  if (e.status === 403 || e.status === 404) {
    return `Play does not let this account work on ${PACKAGE_NAME} (yet). In Play Console > Users and permissions, check that the service account is invited with access to Tabsend. A new invite can take a few minutes, sometimes a day (docs/PLAY_UPLOAD.md, step 7).`
  }
  return ''
}

function makePlay({ account, fetchImpl, now }) {
  let token = null
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

  async function send(method, url, { json, body, type, timeout = 60000, headers = {} } = {}) {
    const h = { ...headers }
    if (token) h.authorization = `Bearer ${token}`
    let payload = body
    if (json !== undefined) {
      h['content-type'] = 'application/json'
      payload = JSON.stringify(json)
    } else if (type) {
      h['content-type'] = type
    }
    let res
    try {
      res = await fetchImpl(url, { method, headers: h, body: payload, signal: AbortSignal.timeout(timeout) })
    } catch (e) {
      throw new PlayError(0, `Network error: ${e.message}`)
    }
    const raw = await res.text()
    let data = null
    try {
      data = raw ? JSON.parse(raw) : null
    } catch {
      data = null
    }
    if (!res.ok) {
      const msg = data?.error?.message || data?.error_description || data?.error || raw.slice(0, 300)
      const reason = data?.error?.errors?.[0]?.reason || (typeof data?.error === 'string' ? data.error : '')
      throw new PlayError(res.status, String(msg), reason)
    }
    return data
  }

  // Reads and deletes are safe to repeat, so a hiccup does not fail the whole run.
  async function retrying(method, url) {
    let last
    for (let i = 0; i < 3; i++) {
      try {
        return await send(method, url)
      } catch (e) {
        last = e
        if (!(e instanceof PlayError) || (e.status !== 0 && e.status < 500)) throw e
        await sleep(500 * (i + 1))
      }
    }
    throw last
  }

  const app = `${API}/${PACKAGE_NAME}`
  return {
    async signIn() {
      const assertion = makeJwt(account, now())
      const data = await send('POST', TOKEN_URL, {
        type: 'application/x-www-form-urlencoded',
        body: new URLSearchParams({
          grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
          assertion,
        }).toString(),
        timeout: 30000,
      })
      if (!data?.access_token) throw new PlayError(0, 'Google sent no access token.')
      token = data.access_token
    },
    async openEdit() {
      const data = await send('POST', `${app}/edits`, { json: {} })
      return data.id
    },
    async deleteEdit(id) {
      await retrying('DELETE', `${app}/edits/${id}`)
    },
    async listTracks(id) {
      return (await retrying('GET', `${app}/edits/${id}/tracks`))?.tracks ?? []
    },
    async listBundles(id) {
      return (await retrying('GET', `${app}/edits/${id}/bundles`))?.bundles ?? []
    },
    async uploadBundle(id, buf) {
      return send('POST', `${UPLOAD_API}/${PACKAGE_NAME}/edits/${id}/bundles?uploadType=media`, {
        body: buf,
        type: 'application/octet-stream',
        timeout: 600000,
      })
    },
    async setTrack(id, track, releases) {
      return send('PUT', `${app}/edits/${id}/tracks/${encodeURIComponent(track)}`, {
        json: { track, releases },
      })
    },
    async validate(id) {
      return send('POST', `${app}/edits/${id}:validate`, { json: {} })
    },
    async commit(id, notSentForReview) {
      const q = notSentForReview ? '?changesNotSentForReview=true' : ''
      return send('POST', `${app}/edits/${id}:commit${q}`, { json: {} })
    },
  }
}

// ---------------------------------------------------------------------------------------
// The run

const mb = (n) => `${(n / 1024 / 1024).toFixed(1)} MB`
const describeRelease = (r) => `${r.status ?? '?'} ${(r.versionCodes ?? []).join(', ') || '(none)'}`

export async function run(opts, io) {
  const log = io.log
  const problems = []
  const ok = (m) => log(`  ok       ${m}`)
  const bad = (m) => {
    problems.push(m)
    log(`  PROBLEM  ${m}`)
  }
  const fingerprintOf = (s) => String(s ?? '').replace(/[^0-9A-Fa-f]/g, '').toUpperCase()

  const track = normalizeTrack(opts.track)
  const real = !opts.dryRun && !opts.checkAccess
  if (real && !opts.yes && !io.canPrompt) {
    throw new UserError(
      'A real upload asks you to type a confirmation, and there is no terminal here. Run it in a Terminal tab, or add --yes if you mean it.',
      2,
    )
  }

  // 1. The bundle and the notes: everything that needs no network.
  let buf = null
  let info = null
  let notes = []
  if (!opts.checkAccess) {
    try {
      buf = io.readFile(opts.bundle)
    } catch {
      throw new UserError(`The file ${opts.bundle} cannot be read.`, 2)
    }
    info = readBundleInfo(buf)
    log(`Bundle     ${opts.bundle} (${mb(buf.length)})`)
    log(`Version    ${info.semver}, versionCode ${info.versionCode}`)
    log(`Track      ${track}${opts.dryRun ? '  [dry run: nothing will be uploaded]' : ''}`)
    log('Checks:')
    if (info.packageName === PACKAGE_NAME) ok(`package ${PACKAGE_NAME}`)
    else bad(`the bundle is for "${info.packageName}", not ${PACKAGE_NAME}`)
    if (Number.isInteger(info.versionCode) && info.versionCode > 0) ok(`versionCode ${info.versionCode}`)
    else bad('the bundle has no usable versionCode')
    if (!info.signed) {
      bad('the bundle is not signed (no META-INF signature). Sign it first: android/tools/sign-play-bundle.sh')
    } else if (!info.signer) {
      bad('the bundle is signed, but the signing certificate could not be read')
    } else if (fingerprintOf(info.signer) === fingerprintOf(opts.expectFingerprint)) {
      ok('signed with the Tabsend upload key')
    } else {
      bad(`signed with a different key (SHA-256 ${info.signer}); expected the upload key ${opts.expectFingerprint}`)
    }

    const version = opts.notesVersion ?? info.semver
    const read = readReleaseNotes({
      repoRoot: io.repoRoot,
      version,
      languages: opts.languages,
      notesFile: opts.notesFile,
      readFile: io.readFile,
    })
    notes = read.notes
    if (read.missing.includes('en-US')) {
      bad(`no en-US release notes found for v${version} (docs/STORE_LISTING.md, "What's new in v${version}")`)
    }
    for (const l of read.missing.filter((x) => x !== 'en-US')) {
      bad(`no ${l} release notes found for v${version}; use --languages to leave it out`)
    }
    for (const n of notes) {
      const len = [...n.text].length
      if (len === 0) bad(`${n.language} release notes are empty`)
      else if (len > NOTES_LIMIT) bad(`${n.language} release notes are ${len} characters; Play allows ${NOTES_LIMIT}`)
      else ok(`${n.language} release notes, ${len} of ${NOTES_LIMIT} characters`)
    }
    if (problems.length) {
      log('')
      log(`Stopped: ${problems.length} problem${problems.length === 1 ? '' : 's'} before Google was asked anything.`)
      return 1
    }
  }

  // 2. Google: sign in and look at what Play has.
  const account = loadAccount(opts.key)
  try {
    if ((statSync(opts.key).mode & 0o077) !== 0) {
      log(`  note     the key file can be read by other users on this Mac; run: chmod 600 "${opts.key}"`)
    }
  } catch {}
  const play = makePlay({ account, fetchImpl: io.fetch, now: io.now })
  let editId = null
  const dropEdit = async () => {
    if (!editId) return
    const id = editId
    editId = null
    try {
      await play.deleteEdit(id)
    } catch {}
  }

  try {
    await play.signIn()
    ok('signed in to Google')
    editId = await play.openEdit()
    ok(`Play lets this account work on ${PACKAGE_NAME}`)
    const tracks = await play.listTracks(editId)
    const bundles = await play.listBundles(editId)

    log('Play has:')
    if (tracks.length === 0) log('  (no tracks listed)')
    for (const t of tracks) {
      const rel = (t.releases ?? []).map(describeRelease).join('; ') || 'no releases'
      log(`  ${t.track.padEnd(12)} ${rel}`)
    }
    if (opts.checkAccess) {
      await dropEdit()
      log('')
      log('Access works. Nothing was changed.')
      return 0
    }

    const target = tracks.find((t) => t.track === track)
    const releases = target?.releases ?? []
    const known = new Set([...bundles.map((b) => Number(b.versionCode))])
    for (const t of tracks) for (const r of t.releases ?? []) for (const c of r.versionCodes ?? []) known.add(Number(c))
    const highest = known.size ? Math.max(...known) : 0

    if (known.has(info.versionCode)) bad(`versionCode ${info.versionCode} is already on Play`)
    else if (info.versionCode < highest) bad(`versionCode ${info.versionCode} is lower than ${highest}, which Play already has`)
    else ok(`versionCode ${info.versionCode} is newer than ${highest || 'anything on Play'}`)

    if (!target) {
      if (['internal', 'alpha', 'beta'].includes(track)) {
        log(`  note     Play lists no "${track}" track yet; it will be created with this release`)
      } else {
        bad(`Play has no track called "${track}". It has: ${tracks.map((t) => t.track).join(', ') || 'none'}`)
      }
    }
    const otherDrafts = releases.filter(
      (r) => r.status === 'draft' && !(r.versionCodes ?? []).includes(String(info.versionCode)),
    )
    if (otherDrafts.length && !opts.replaceDraft) {
      bad(
        `the ${track} track already has a draft release (${otherDrafts.map(describeRelease).join('; ')}). Look at it in Play Console, or add --replace-draft to replace it`,
      )
    } else if (otherDrafts.length) {
      log(`  note     replacing the draft on ${track}: ${otherDrafts.map(describeRelease).join('; ')}`)
    }

    if (problems.length) {
      await dropEdit()
      log('')
      log(`Stopped: ${problems.length} problem${problems.length === 1 ? '' : 's'}. Nothing was uploaded.`)
      return 1
    }

    if (opts.dryRun) {
      await dropEdit()
      log('')
      log('Dry run passed. Nothing was uploaded.')
      log('The release notes that would go out:')
      for (const n of notes) log(`  [${n.language}] ${n.text.replace(/\n/g, ' / ')}`)
      return 0
    }

    // 3. The real upload.
    log('')
    log(`Ready: ${info.semver}, versionCode ${info.versionCode}, to Google Play, track "${track}", as a draft release.`)
    if (!opts.yes) {
      const typed = await io.confirm(`Type "upload ${info.versionCode}" to go on, anything else stops: `)
      if (typed.trim() !== `upload ${info.versionCode}`) {
        await dropEdit()
        log('Stopped. Nothing was uploaded.')
        return 1
      }
    }

    log('Uploading the bundle...')
    const up = await play.uploadBundle(editId, buf)
    if (Number(up?.versionCode) !== info.versionCode) {
      throw new UserError(`Play reports versionCode ${up?.versionCode} for the upload, not ${info.versionCode}.`)
    }
    if (up?.sha256 && up.sha256.toLowerCase() !== info.sha256) {
      throw new UserError('Play received a different file than the one on this Mac (checksum differs).')
    }
    ok(`uploaded, checksum matches (${info.sha256.slice(0, 12)}...)`)

    const release = {
      name: `${info.versionCode} (${info.semver})`,
      versionCodes: [String(info.versionCode)],
      status: 'draft',
      releaseNotes: notes.map((n) => ({ language: n.language, text: n.text })),
    }
    // Keep what is already live on the track; only a draft is replaced.
    const kept = releases.filter((r) => r.status !== 'draft')
    await play.setTrack(editId, track, [...kept, release])
    ok(`draft release on ${track}`)
    await play.validate(editId)
    ok('Play validated the change')
    try {
      await play.commit(editId, false)
    } catch (e) {
      if (!/changesNotSentForReview/i.test(e.message)) throw e
      await play.commit(editId, true)
      log('  note     Play does not send this change for review by itself; do it in Play Console')
    }
    editId = null
    ok('committed')
    log('')
    log(`Done. versionCode ${info.versionCode} is on the ${track} track as a DRAFT.`)
    log('Next, by hand: Play Console > Testing > the track > open the draft > Review release > Start rollout.')
    return 0
  } catch (e) {
    await dropEdit()
    if (e instanceof PlayError) {
      const why = explainPlayError(e)
      throw new UserError(`Google Play said: ${e.status ? `${e.status} ` : ''}${e.message}${why ? `\n${why}` : ''}`)
    }
    throw e
  }
}

// ---------------------------------------------------------------------------------------
// Command line

function realIo() {
  return {
    log: (m) => console.log(m),
    fetch: (...a) => fetch(...a),
    now: () => Date.now(),
    readFile: (p, enc) => readFileSync(p, enc),
    repoRoot: REPO_ROOT,
    canPrompt: Boolean(process.stdin.isTTY && process.stdout.isTTY),
    async confirm(question) {
      const rl = createInterface({ input: process.stdin, output: process.stdout })
      try {
        return await rl.question(question)
      } finally {
        rl.close()
      }
    },
  }
}

async function main() {
  let code
  try {
    const opts = parseArgs(process.argv.slice(2))
    if (opts.help) {
      console.log(HELP)
      return
    }
    code = await run(opts, realIo())
  } catch (e) {
    console.error(e instanceof UserError ? e.message : `Unexpected error: ${e.message}`)
    code = e instanceof UserError ? e.code : 1
  }
  process.exit(code)
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main()
}

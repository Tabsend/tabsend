// Tests for android/tools/upload-play-bundle.mjs. No network and no real key: a fake Google
// answers, and the bundles are built here, byte by byte, in the shape aapt2 and jarsigner make.
//   node --test android/tools/upload-play-bundle.test.mjs
//
// Set TABSEND_TEST_AAB to a real signed bundle to also read that one (skipped otherwise).
import assert from 'node:assert/strict'
import { X509Certificate, createHash, createVerify, generateKeyPairSync } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { crc32, deflateRawSync } from 'node:zlib'
import {
  NOTES_LIMIT,
  PACKAGE_NAME,
  UPLOAD_KEY_SHA256,
  UserError,
  explainPlayError,
  PlayError,
  loadAccount,
  makeJwt,
  normalizeTrack,
  parseArgs,
  parseNoteBlocks,
  readBundleInfo,
  readReleaseNotes,
  run,
} from './upload-play-bundle.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const SCRIPT = join(here, 'upload-play-bundle.mjs')
const REPO_ROOT = resolve(here, '..', '..')
const ANDROID_NS = 'http://schemas.android.com/apk/res/android'
const TOKEN_URL = 'https://oauth2.googleapis.com/token'

// ---------------------------------------------------------------------------------------
// A throwaway certificate (public; its key was never kept) and a throwaway service account key.

const TEST_CERT_PEM = `-----BEGIN CERTIFICATE-----
MIIBejCCASCgAwIBAgIUUej4J67hzh0og7HGj43iNldZM0wwCgYIKoZIzj0EAwIw
IjEgMB4GA1UEAwwXVGFic2VuZCB0ZXN0IHVwbG9hZCBrZXkwIBcNMjYxMTEyMTYw
MDUzWhgPMjEyNjEwMTkxNjAwNTNaMCIxIDAeBgNVBAMMF1RhYnNlbmQgdGVzdCB1
cGxvYWQga2V5MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEITqc6M5kLePT8wdq
qvgd6h8DY3Hw/+LL1Equ7sGXzt6AAiyd+kZMdRzH/1Timds8Ju+W+Ugrq1V41P/1
y8wbPKMyMDAwHQYDVR0OBBYEFEKLvsjsyTwr+MkECEHE2GlLzTNnMA8GA1UdEwEB
/wQFMAMBAf8wCgYIKoZIzj0EAwIDSAAwRQIgRWgH0uJ7fKlyu9jRAzAXH1effNgw
CNOXdDnQnhHaTYACIQCu58Dxo83ngQHdSMGyjK0s9WsLwEHMzjpzL1N9fXR2lA==
-----END CERTIFICATE-----
`
const TEST_CERT = new X509Certificate(TEST_CERT_PEM)
const TEST_FP = TEST_CERT.fingerprint256

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
const KEY_PEM = privateKey.export({ type: 'pkcs8', format: 'pem' })
const tmp = mkdtempSync(join(tmpdir(), 'play-upload-test-'))
after(() => rmSync(tmp, { recursive: true, force: true }))

const KEY_PATH = join(tmp, 'play-key.json')
const ACCOUNT = {
  type: 'service_account',
  client_email: 'play-release@example.iam.gserviceaccount.com',
  private_key: KEY_PEM,
}
writeFileSync(KEY_PATH, JSON.stringify(ACCOUNT), { mode: 0o600 })

// ---------------------------------------------------------------------------------------
// Building a bundle: zip + aapt2 protobuf manifest + a PKCS#7 signature file

const varint = (n) => {
  const out = []
  while (n > 0x7f) {
    out.push((n & 0x7f) | 0x80)
    n = Math.floor(n / 128)
  }
  out.push(n)
  return Buffer.from(out)
}
const lenField = (num, payload) => {
  const b = Buffer.isBuffer(payload) ? payload : Buffer.from(payload)
  return Buffer.concat([varint(num * 8 + 2), varint(b.length), b])
}
const varintField = (num, v) => Buffer.concat([varint(num * 8), varint(v)])

const attribute = ({ ns = '', name, value, intValue }) =>
  Buffer.concat([
    ...(ns ? [lenField(1, ns)] : []),
    lenField(2, name),
    ...(value !== undefined ? [lenField(3, value)] : []),
    // Item.prim (7) -> int_decimal_value (6)
    ...(intValue !== undefined ? [lenField(6, lenField(7, varintField(6, intValue)))] : []),
  ])

function manifestXml({ pkg, code, name, codeAsItem }) {
  const versionCode = codeAsItem
    ? { intValue: code }
    : { value: String(code) }
  const element = Buffer.concat([
    lenField(3, 'manifest'),
    lenField(4, attribute({ name: 'package', value: pkg })),
    lenField(4, attribute({ ns: ANDROID_NS, name: 'versionCode', ...versionCode })),
    lenField(4, attribute({ ns: ANDROID_NS, name: 'versionName', value: name })),
  ])
  return lenField(1, element)
}

function makeZip(files) {
  const locals = []
  const central = []
  let offset = 0
  for (const f of files) {
    const name = Buffer.from(f.name)
    const method = f.deflate ? 8 : 0
    const data = f.deflate ? deflateRawSync(f.data) : f.data
    const crc = crc32(f.data)
    const lh = Buffer.alloc(30)
    lh.writeUInt32LE(0x04034b50, 0)
    lh.writeUInt16LE(20, 4)
    lh.writeUInt16LE(method, 8)
    lh.writeUInt32LE(crc, 14)
    lh.writeUInt32LE(data.length, 18)
    lh.writeUInt32LE(f.data.length, 22)
    lh.writeUInt16LE(name.length, 26)
    const local = Buffer.concat([lh, name, data])
    const ch = Buffer.alloc(46)
    ch.writeUInt32LE(0x02014b50, 0)
    ch.writeUInt16LE(20, 4)
    ch.writeUInt16LE(20, 6)
    ch.writeUInt16LE(method, 10)
    ch.writeUInt32LE(crc, 16)
    ch.writeUInt32LE(data.length, 20)
    ch.writeUInt32LE(f.data.length, 24)
    ch.writeUInt16LE(name.length, 28)
    ch.writeUInt32LE(offset, 42)
    central.push(Buffer.concat([ch, name]))
    locals.push(local)
    offset += local.length
  }
  const cd = Buffer.concat(central)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(files.length, 8)
  eocd.writeUInt16LE(files.length, 10)
  eocd.writeUInt32LE(cd.length, 12)
  eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, cd, eocd])
}

const derLen = (n) =>
  n < 0x80 ? Buffer.from([n]) : n < 0x100 ? Buffer.from([0x81, n]) : Buffer.from([0x82, n >> 8, n & 0xff])
const der = (tag, ...parts) => {
  const body = Buffer.concat(parts)
  return Buffer.concat([Buffer.from([tag]), derLen(body.length), body])
}
// ContentInfo { signedData OID, [0] SignedData { version, digests, content, [0] certs, signers } }
function pkcs7With(certDer) {
  const oid = Buffer.from('06092a864886f70d010702', 'hex')
  const signedData = der(0x30, der(0x02, Buffer.from([1])), der(0x31), der(0x30), der(0xa0, certDer), der(0x31))
  return der(0x30, oid, der(0xa0, signedData))
}

function makeBundle({
  pkg = PACKAGE_NAME,
  code = 900,
  name = '1.2.3 (Play 900 · abc1234)',
  codeAsItem = true,
  cert = TEST_CERT.raw,
  manifestPath = 'base/manifest/AndroidManifest.xml',
} = {}) {
  const files = [
    { name: manifestPath, data: manifestXml({ pkg, code, name, codeAsItem }), deflate: true },
    { name: 'BundleConfig.pb', data: Buffer.from('config') },
  ]
  if (cert) {
    files.push(
      { name: 'META-INF/UPLOAD.SF', data: Buffer.from('Signature-Version: 1.0\n') },
      { name: 'META-INF/UPLOAD.RSA', data: pkcs7With(cert) },
    )
  }
  return makeZip(files)
}

// ---------------------------------------------------------------------------------------
// Release notes in the shape of docs/STORE_LISTING.md

const FENCE = '```'
const notesDoc = ({ title, version, tag, lines }) =>
  [
    '# Store listing',
    '',
    `## ${title}${version} (release notes)`,
    '',
    '**Firefox release notes:**',
    '',
    `${FENCE}text`,
    'Not the Play block.',
    FENCE,
    '',
    '**Google Play release notes** (a few characters with the tags;',
    'a second line of the explanation):',
    '',
    `${FENCE}text`,
    `<${tag}>`,
    ...lines,
    `</${tag}>`,
    FENCE,
    '',
    '## Next section',
    '',
  ].join('\n')

const EN_DOC = notesDoc({
  title: "What's new in v",
  version: '1.2.3',
  tag: 'en-US',
  lines: ['Rename any device.', 'Fixes and small improvements.'],
})
const DE_DOC = notesDoc({
  title: 'Was ist neu in v',
  version: '1.2.3',
  tag: 'de-DE',
  lines: ['Geräte umbenennen.', 'Korrekturen und kleine Verbesserungen.'],
})

// ---------------------------------------------------------------------------------------
// A fake Google

const answer = (status, body) => ({
  ok: status < 400,
  status,
  text: async () => (body === undefined ? '' : JSON.stringify(body)),
})

function classify(method, url) {
  const u = new URL(url)
  const p = u.pathname
  if (u.origin + p === TOKEN_URL) return 'token'
  if (method === 'POST' && p.startsWith('/upload/') && p.endsWith('/bundles')) return 'upload'
  if (method === 'POST' && p.endsWith(`/applications/${PACKAGE_NAME}/edits`)) return 'open'
  if (method === 'DELETE') return 'delete'
  if (method === 'GET' && p.endsWith('/tracks')) return 'tracks'
  if (method === 'GET' && p.endsWith('/bundles')) return 'bundles'
  if (method === 'PUT' && /\/tracks\/[^/]+$/.test(p)) return 'setTrack'
  if (method === 'POST' && p.endsWith(':validate')) return 'validate'
  if (method === 'POST' && p.endsWith(':commit')) return 'commit'
  return 'unknown'
}

function fakePlay({ tracks = [], bundles = [], code = 900, respond } = {}) {
  const calls = []
  const fetch = async (url, init = {}) => {
    const method = init.method ?? 'GET'
    const call = { name: classify(method, url), method, url, headers: init.headers ?? {}, body: init.body }
    calls.push(call)
    const forced = respond?.(call)
    if (forced) return answer(forced.status, forced.body)
    switch (call.name) {
      case 'token':
        return answer(200, { access_token: 'ya29.fake-token', expires_in: 3600 })
      case 'open':
        return answer(200, { id: 'edit1', expiryTimeSeconds: '9999999999' })
      case 'delete':
        return answer(204)
      case 'tracks':
        return answer(200, { tracks })
      case 'bundles':
        return answer(200, { bundles })
      case 'upload':
        return answer(200, { versionCode: code, sha256: createHash('sha256').update(init.body).digest('hex') })
      case 'setTrack':
        return answer(200, JSON.parse(init.body))
      case 'validate':
        return answer(200, { id: 'edit1' })
      case 'commit':
        return answer(200, { id: 'edit1' })
      default:
        return answer(404, { error: { message: `unexpected request ${method} ${url}` } })
    }
  }
  return { calls, fetch, names: () => calls.map((c) => c.name) }
}

const defaultFiles = () => ({
  '/b/test.aab': makeBundle(),
  '/repo/docs/STORE_LISTING.md': EN_DOC,
  '/repo/docs/STORE_LISTING_DE.md': DE_DOC,
})

async function exec(extra, { play = fakePlay(), files = defaultFiles(), confirmAnswer = '', canPrompt = true, bundle = '/b/test.aab' } = {}) {
  const log = []
  const confirms = []
  const io = {
    log: (m) => log.push(m),
    fetch: play.fetch,
    now: () => 1_800_000_000_000,
    readFile: (p, enc) => {
      if (!(p in files)) throw Object.assign(new Error(`ENOENT ${p}`), { code: 'ENOENT' })
      const v = files[p]
      return enc && Buffer.isBuffer(v) ? v.toString(enc) : v
    },
    repoRoot: '/repo',
    canPrompt,
    confirm: async (q) => {
      confirms.push(q)
      return confirmAnswer
    },
  }
  const argv = [...(bundle ? [bundle] : []), '--key', KEY_PATH, '--expect-fingerprint', TEST_FP, ...extra]
  let code
  let error
  try {
    code = await run(parseArgs(argv), io)
  } catch (e) {
    error = e
  }
  return { code, error, log, text: log.join('\n'), confirms, play }
}

const parsedBody = (call) => JSON.parse(call.body)

// ---------------------------------------------------------------------------------------
// Arguments

test('arguments: defaults, flags and what they refuse', () => {
  const o = parseArgs(['x.aab'])
  assert.equal(o.track, 'internal')
  assert.deepEqual(o.languages, ['en-US', 'de-DE'])
  assert.equal(o.dryRun, false)
  assert.equal(o.yes, false)
  assert.equal(o.expectFingerprint, UPLOAD_KEY_SHA256)

  const p = parseArgs(['x.aab', '--dry-run', '--track', 'closed', '--languages', 'en-US', '--notes-version', '1.0.0'])
  assert.equal(p.dryRun, true)
  assert.equal(p.track, 'closed')
  assert.deepEqual(p.languages, ['en-US'])
  assert.equal(p.notesVersion, '1.0.0')

  assert.equal(parseArgs(['--check-access']).checkAccess, true)
  assert.equal(parseArgs(['--help']).help, true)

  for (const bad of [[], ['x.aab', 'y.aab'], ['x.aab', '--nope'], ['x.aab', '--track'], ['x.aab', '--track', '--yes'], ['x.aab', '--dry-run', '--yes']]) {
    assert.throws(() => parseArgs(bad), (e) => e instanceof UserError && e.code === 2, bad.join(' '))
  }
})

test('tracks: friendly names, custom tracks, and no production', () => {
  assert.equal(normalizeTrack('internal'), 'internal')
  assert.equal(normalizeTrack('closed'), 'alpha')
  assert.equal(normalizeTrack('Open'), 'beta')
  assert.equal(normalizeTrack('qa-group'), 'qa-group')
  for (const name of ['production', 'Prod']) {
    assert.throws(() => normalizeTrack(name), (e) => e.code === 2 && /Play Console/.test(e.message))
  }
  assert.throws(() => normalizeTrack('a b/c'), (e) => e.code === 2)
})

// ---------------------------------------------------------------------------------------
// Reading the bundle

test('the bundle: package, versionCode, version, signer and checksum are read', () => {
  const buf = makeBundle()
  const info = readBundleInfo(buf)
  assert.equal(info.packageName, PACKAGE_NAME)
  assert.equal(info.versionCode, 900)
  assert.equal(info.versionName, '1.2.3 (Play 900 · abc1234)')
  assert.equal(info.semver, '1.2.3')
  assert.equal(info.signed, true)
  assert.equal(info.signer, TEST_FP)
  assert.equal(info.sha256, createHash('sha256').update(buf).digest('hex'))
})

test('the bundle: a versionCode stored as plain text reads the same as a compiled number', () => {
  assert.equal(readBundleInfo(makeBundle({ codeAsItem: false, code: 123 })).versionCode, 123)
  assert.equal(readBundleInfo(makeBundle({ codeAsItem: true, code: 70000 })).versionCode, 70000)
})

test('the bundle: unsigned, and not-a-bundle, are told apart', () => {
  const unsigned = readBundleInfo(makeBundle({ cert: null }))
  assert.equal(unsigned.signed, false)
  assert.equal(unsigned.signer, null)
  assert.throws(() => readBundleInfo(Buffer.from('this is not a zip file at all')), (e) => e instanceof UserError)
  assert.throws(
    () => readBundleInfo(makeBundle({ manifestPath: 'AndroidManifest.xml' })),
    (e) => e instanceof UserError && /not an Android App Bundle/.test(e.message),
  )
})

test('the bundle: a signature that holds no readable certificate gives no signer', () => {
  const buf = makeZip([
    { name: 'base/manifest/AndroidManifest.xml', data: manifestXml({ pkg: PACKAGE_NAME, code: 5, name: '1.0.0', codeAsItem: true }) },
    { name: 'META-INF/UPLOAD.SF', data: Buffer.from('x') },
    { name: 'META-INF/UPLOAD.RSA', data: Buffer.from('garbage') },
  ])
  const info = readBundleInfo(buf)
  assert.equal(info.signed, true)
  assert.equal(info.signer, null)
})

test('a real bundle (TABSEND_TEST_AAB) reads as signed with the upload key', { skip: !process.env.TABSEND_TEST_AAB || !existsSync(process.env.TABSEND_TEST_AAB ?? '') }, () => {
  const info = readBundleInfo(readFileSync(process.env.TABSEND_TEST_AAB))
  assert.equal(info.packageName, PACKAGE_NAME)
  assert.ok(info.versionCode > 0)
  assert.equal(info.signer, UPLOAD_KEY_SHA256)
})

// ---------------------------------------------------------------------------------------
// Release notes

test('notes: the Play block of the right version is found, in both languages', () => {
  const files = { '/repo/docs/STORE_LISTING.md': EN_DOC, '/repo/docs/STORE_LISTING_DE.md': DE_DOC }
  const readFile = (p) => {
    if (!(p in files)) throw new Error('missing')
    return files[p]
  }
  const r = readReleaseNotes({ repoRoot: '/repo', version: '1.2.3', languages: ['en-US', 'de-DE'], readFile })
  assert.deepEqual(r.missing, [])
  assert.equal(r.notes[0].language, 'en-US')
  assert.equal(r.notes[0].text, 'Rename any device.\nFixes and small improvements.')
  assert.equal(r.notes[1].language, 'de-DE')
  assert.match(r.notes[1].text, /^Geräte umbenennen/)

  const other = readReleaseNotes({ repoRoot: '/repo', version: '9.9.9', languages: ['en-US', 'de-DE'], readFile })
  assert.deepEqual(other.missing, ['en-US', 'de-DE'])
  const onlyEn = readReleaseNotes({ repoRoot: '/repo', version: '1.2.3', languages: ['en-US', 'fr-FR'], readFile })
  assert.deepEqual(onlyEn.missing, ['fr-FR'])
})

test('notes: a notes file replaces the docs', () => {
  const file = join(tmp, 'notes.txt')
  writeFileSync(file, '<en-US>\nHello\n</en-US>\n<de-DE>\nHallo\n</de-DE>\n')
  const r = readReleaseNotes({ repoRoot: '/nowhere', version: '0', languages: ['en-US', 'de-DE'], notesFile: file })
  assert.deepEqual(
    r.notes.map((n) => [n.language, n.text]),
    [['en-US', 'Hello'], ['de-DE', 'Hallo']],
  )
  assert.deepEqual(parseNoteBlocks('no tags here'), [])
})

test("notes: the repository's own docs still hold usable Play notes for v0.12.0", () => {
  const r = readReleaseNotes({ repoRoot: REPO_ROOT, version: '0.12.0', languages: ['en-US', 'de-DE'] })
  assert.deepEqual(r.missing, [])
  for (const n of r.notes) assert.ok([...n.text].length <= NOTES_LIMIT, `${n.language} is too long`)
})

test('notes: missing, empty and over-long notes stop the run before Google is asked anything', async () => {
  const noDe = await exec(['--dry-run'], { files: { ...defaultFiles(), '/repo/docs/STORE_LISTING_DE.md': 'nothing' } })
  assert.equal(noDe.code, 1)
  assert.match(noDe.text, /no de-DE release notes/)
  assert.equal(noDe.play.calls.length, 0)

  const noEn = await exec(['--dry-run', '--languages', 'en-US'], { files: { ...defaultFiles(), '/repo/docs/STORE_LISTING.md': 'nothing' } })
  assert.equal(noEn.code, 1)
  assert.match(noEn.text, /no en-US release notes/)

  const long = await exec(['--dry-run', '--languages', 'en-US'], {
    files: { ...defaultFiles(), '/repo/docs/STORE_LISTING.md': notesDoc({ title: "What's new in v", version: '1.2.3', tag: 'en-US', lines: ['x'.repeat(501)] }) },
  })
  assert.equal(long.code, 1)
  assert.match(long.text, /501 characters; Play allows 500/)
  assert.equal(long.play.calls.length, 0)

  const exactly = await exec(['--dry-run', '--languages', 'en-US'], {
    files: { ...defaultFiles(), '/repo/docs/STORE_LISTING.md': notesDoc({ title: "What's new in v", version: '1.2.3', tag: 'en-US', lines: ['x'.repeat(500)] }) },
  })
  assert.equal(exactly.code, 0)

  const wrongVersion = await exec(['--dry-run', '--notes-version', '7.7.7'])
  assert.equal(wrongVersion.code, 1)
  assert.match(wrongVersion.text, /v7\.7\.7/)
})

// ---------------------------------------------------------------------------------------
// The key file

test('the key: missing, unreadable and wrong files stop with exit 2 and never echo the file', () => {
  assert.throws(() => loadAccount(join(tmp, 'no-such.json')), (e) => e.code === 2 && /docs\/PLAY_UPLOAD\.md/.test(e.message))

  const junk = join(tmp, 'junk.json')
  writeFileSync(junk, 'S3CR3T-LOOKING-GARBAGE {')
  assert.throws(() => loadAccount(junk), (e) => e.code === 2 && !e.message.includes('S3CR3T'))

  const notAccount = join(tmp, 'other.json')
  writeFileSync(notAccount, JSON.stringify({ type: 'authorized_user', refresh_token: 'S3CR3T' }))
  assert.throws(() => loadAccount(notAccount), (e) => e.code === 2 && !e.message.includes('S3CR3T'))

  assert.equal(loadAccount(KEY_PATH).client_email, ACCOUNT.client_email)
})

test('the key: the sign-in token is a proper RS256 JWT for the Play scope, signed with the key', () => {
  const jwt = makeJwt(ACCOUNT, 1_800_000_000_000)
  const [h, c, s] = jwt.split('.')
  assert.deepEqual(JSON.parse(Buffer.from(h, 'base64url')), { alg: 'RS256', typ: 'JWT' })
  const claims = JSON.parse(Buffer.from(c, 'base64url'))
  assert.equal(claims.iss, ACCOUNT.client_email)
  assert.equal(claims.scope, 'https://www.googleapis.com/auth/androidpublisher')
  assert.equal(claims.aud, TOKEN_URL)
  assert.equal(claims.iat, 1_800_000_000)
  assert.equal(claims.exp, claims.iat + 3000)
  assert.ok(createVerify('RSA-SHA256').update(`${h}.${c}`).verify(publicKey, Buffer.from(s, 'base64url')))
  assert.throws(() => makeJwt({ ...ACCOUNT, private_key: 'not a key' }, 0), (e) => e.code === 2)
})

test('the key: a key file other users can read gets a warning', async () => {
  const loose = join(tmp, 'loose.json')
  writeFileSync(loose, JSON.stringify(ACCOUNT), { mode: 0o644 })
  const r = await exec(['--check-access', '--key', loose], { bundle: null })
  assert.equal(r.code, 0)
  assert.match(r.text, /chmod 600/)
  const fine = await exec(['--check-access'], { bundle: null })
  assert.doesNotMatch(fine.text, /chmod/)
})

// ---------------------------------------------------------------------------------------
// The checks that need no Google

test('local checks: an unsigned bundle, another app, or another key never reach Google', async () => {
  const unsigned = await exec(['--dry-run'], { files: { ...defaultFiles(), '/b/test.aab': makeBundle({ cert: null }) } })
  assert.equal(unsigned.code, 1)
  assert.match(unsigned.text, /not signed/)
  assert.equal(unsigned.play.calls.length, 0)

  const other = await exec(['--dry-run'], { files: { ...defaultFiles(), '/b/test.aab': makeBundle({ pkg: 'com.example.other' }) } })
  assert.equal(other.code, 1)
  assert.match(other.text, /com\.example\.other/)
  assert.equal(other.play.calls.length, 0)

  const wrongKey = await exec(['--dry-run', '--expect-fingerprint', 'AA:BB:CC'])
  assert.equal(wrongKey.code, 1)
  assert.match(wrongKey.text, /different key/)
  assert.equal(wrongKey.play.calls.length, 0)

  const missing = await exec(['--dry-run'], { bundle: '/b/nope.aab' })
  assert.equal(missing.error?.code, 2)
  assert.equal(missing.play.calls.length, 0)
})

test('local checks: production is refused, and a real upload without a terminal needs --yes', async () => {
  const prod = await exec(['--dry-run', '--track', 'production'])
  assert.equal(prod.error?.code, 2)
  assert.match(prod.error.message, /Play Console/)
  assert.equal(prod.play.calls.length, 0)

  const noTty = await exec([], { canPrompt: false })
  assert.equal(noTty.error?.code, 2)
  assert.match(noTty.error.message, /no terminal/)
  assert.equal(noTty.play.calls.length, 0)
  assert.equal(noTty.confirms.length, 0)

  const missingKey = await exec(['--dry-run', '--key', join(tmp, 'absent.json')])
  assert.equal(missingKey.error?.code, 2)
  assert.match(missingKey.error.message, /PLAY_UPLOAD\.md/)
  assert.equal(missingKey.play.calls.length, 0)
  assert.match(missingKey.text, /ok +package/)
})

// ---------------------------------------------------------------------------------------
// Against the fake Play

const INTERNAL_WITH_LIVE = [
  { track: 'internal', releases: [{ name: '800', status: 'completed', versionCodes: ['800'] }] },
  { track: 'alpha', releases: [{ name: '700', status: 'completed', versionCodes: ['700'] }] },
]

test('access check: signs in, lists the tracks, changes nothing', async () => {
  const play = fakePlay({ tracks: INTERNAL_WITH_LIVE })
  const r = await exec(['--check-access'], { play, bundle: null })
  assert.equal(r.code, 0)
  assert.deepEqual(play.names(), ['token', 'open', 'tracks', 'bundles', 'delete'])
  assert.match(r.text, /internal +completed 800/)
  assert.match(r.text, /alpha +completed 700/)
  assert.match(r.text, /Nothing was changed/)
})

test('dry run: every check passes, nothing is uploaded, the edit is thrown away', async () => {
  const play = fakePlay({ tracks: INTERNAL_WITH_LIVE, bundles: [{ versionCode: 800 }] })
  const r = await exec(['--dry-run'], { play })
  assert.equal(r.code, 0)
  assert.deepEqual(play.names(), ['token', 'open', 'tracks', 'bundles', 'delete'])
  assert.match(r.text, /ok +versionCode 900 is newer than 800/)
  assert.match(r.text, /Dry run passed/)
  assert.match(r.text, /\[en-US\] Rename any device\. \/ Fixes/)
  assert.equal(r.confirms.length, 0)
  const token = play.calls[0]
  assert.match(String(token.body), /grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer/)
  assert.match(String(token.body), /assertion=[\w-]+\.[\w-]+\.[\w-]+/)
  assert.equal(play.calls[1].headers.authorization, 'Bearer ya29.fake-token')
})

test('dry run: a versionCode that is already on Play, or older than Play has, fails', async () => {
  const same = fakePlay({ tracks: INTERNAL_WITH_LIVE, bundles: [{ versionCode: 900 }] })
  const a = await exec(['--dry-run'], { play: same })
  assert.equal(a.code, 1)
  assert.match(a.text, /versionCode 900 is already on Play/)
  assert.equal(same.names().at(-1), 'delete')

  const older = fakePlay({ tracks: [{ track: 'internal', releases: [{ status: 'completed', versionCodes: ['950'] }] }] })
  const b = await exec(['--dry-run'], { play: older })
  assert.equal(b.code, 1)
  assert.match(b.text, /lower than 950/)
  assert.equal(older.names().at(-1), 'delete')
})

test('dry run: tracks that are missing, unknown, or hold another draft', async () => {
  // No internal track yet: fine, it is created with the release.
  const fresh = await exec(['--dry-run'], { play: fakePlay({ tracks: [] }) })
  assert.equal(fresh.code, 0)
  assert.match(fresh.text, /will be created/)

  // A custom track that Play does not list is a typo, not a new track.
  const typo = await exec(['--dry-run', '--track', 'qa-group'], { play: fakePlay({ tracks: INTERNAL_WITH_LIVE }) })
  assert.equal(typo.code, 1)
  assert.match(typo.text, /no track called "qa-group"/)
  const known = await exec(['--dry-run', '--track', 'qa-group'], { play: fakePlay({ tracks: [{ track: 'qa-group', releases: [] }] }) })
  assert.equal(known.code, 0)

  // "closed" means the alpha track.
  const closed = await exec(['--dry-run', '--track', 'closed'], { play: fakePlay({ tracks: INTERNAL_WITH_LIVE }) })
  assert.equal(closed.code, 0)
  assert.match(closed.text, /Track +alpha/)

  const drafted = [{ track: 'internal', releases: [{ status: 'draft', versionCodes: ['850'] }] }]
  const blocked = await exec(['--dry-run'], { play: fakePlay({ tracks: drafted }) })
  assert.equal(blocked.code, 1)
  assert.match(blocked.text, /already has a draft release/)
  const replaced = await exec(['--dry-run', '--replace-draft'], { play: fakePlay({ tracks: drafted }) })
  assert.equal(replaced.code, 0)
  assert.match(replaced.text, /replacing the draft/)
})

test('real run: declined or mistyped confirmation uploads nothing and drops the edit', async () => {
  for (const typed of ['', 'yes', 'upload', 'upload 901']) {
    const play = fakePlay({ tracks: INTERNAL_WITH_LIVE })
    const r = await exec([], { play, confirmAnswer: typed })
    assert.equal(r.code, 1, typed)
    assert.match(r.confirms[0], /upload 900/)
    assert.deepEqual(play.names(), ['token', 'open', 'tracks', 'bundles', 'delete'], typed)
  }
})

test('real run: upload, draft on the track keeping what is live, validate, commit', async () => {
  const play = fakePlay({ tracks: INTERNAL_WITH_LIVE, bundles: [{ versionCode: 800 }] })
  const r = await exec([], { play, confirmAnswer: '  upload 900 ' })
  assert.equal(r.code, 0, r.text)
  assert.deepEqual(play.names(), ['token', 'open', 'tracks', 'bundles', 'upload', 'setTrack', 'validate', 'commit'])

  const upload = play.calls.find((c) => c.name === 'upload')
  assert.match(upload.url, /\/edits\/edit1\/bundles\?uploadType=media$/)
  assert.equal(upload.headers['content-type'], 'application/octet-stream')
  assert.equal(upload.headers.authorization, 'Bearer ya29.fake-token')
  assert.ok(Buffer.from(upload.body).equals(defaultFiles()['/b/test.aab']))

  const set = play.calls.find((c) => c.name === 'setTrack')
  assert.match(set.url, /\/edits\/edit1\/tracks\/internal$/)
  assert.deepEqual(parsedBody(set), {
    track: 'internal',
    releases: [
      { name: '800', status: 'completed', versionCodes: ['800'] },
      {
        name: '900 (1.2.3)',
        versionCodes: ['900'],
        status: 'draft',
        releaseNotes: [
          { language: 'en-US', text: 'Rename any device.\nFixes and small improvements.' },
          { language: 'de-DE', text: 'Geräte umbenennen.\nKorrekturen und kleine Verbesserungen.' },
        ],
      },
    ],
  })
  assert.doesNotMatch(play.calls.find((c) => c.name === 'commit').url, /changesNotSentForReview/)
  assert.match(r.text, /DRAFT/)
  assert.match(r.text, /Start rollout/)
})

test('real run: --yes skips the question; a different draft is replaced only on request', async () => {
  const withDraft = [
    {
      track: 'internal',
      releases: [
        { name: '800', status: 'completed', versionCodes: ['800'] },
        { name: '850', status: 'draft', versionCodes: ['850'] },
      ],
    },
  ]
  const refused = fakePlay({ tracks: withDraft })
  const a = await exec(['--yes'], { play: refused })
  assert.equal(a.code, 1)
  assert.equal(refused.names().includes('upload'), false)
  assert.equal(a.confirms.length, 0)

  const play = fakePlay({ tracks: withDraft })
  const b = await exec(['--yes', '--replace-draft'], { play })
  assert.equal(b.code, 0, b.text)
  assert.equal(b.confirms.length, 0)
  const releases = parsedBody(play.calls.find((c) => c.name === 'setTrack')).releases
  assert.deepEqual(releases.map((r) => [r.status, r.versionCodes]), [['completed', ['800']], ['draft', ['900']]])
})

test('real run: when Play says the change cannot go to review by itself, commit is retried the allowed way', async () => {
  let commits = 0
  const play = fakePlay({
    tracks: INTERNAL_WITH_LIVE,
    respond: (c) => {
      if (c.name !== 'commit') return undefined
      commits += 1
      return commits === 1
        ? { status: 400, body: { error: { code: 400, message: 'Changes cannot be sent for review automatically. Please set the query parameter changesNotSentForReview to true.' } } }
        : undefined
    },
  })
  const r = await exec(['--yes'], { play })
  assert.equal(r.code, 0, r.text)
  const commitCalls = play.calls.filter((c) => c.name === 'commit')
  assert.equal(commitCalls.length, 2)
  assert.doesNotMatch(commitCalls[0].url, /changesNotSentForReview/)
  assert.match(commitCalls[1].url, /\?changesNotSentForReview=true$/)
  assert.equal(play.names().includes('delete'), false)
  assert.match(r.text, /do it in Play Console/)
})

test('real run: a rejection from Play at any step drops the edit and says what Play said', async () => {
  for (const step of ['upload', 'setTrack', 'validate', 'commit']) {
    const play = fakePlay({
      tracks: INTERNAL_WITH_LIVE,
      respond: (c) => (c.name === step ? { status: 400, body: { error: { code: 400, message: `broken at ${step}` } } } : undefined),
    })
    const r = await exec(['--yes'], { play })
    assert.ok(r.error instanceof UserError, step)
    assert.equal(r.error.code, 1, step)
    assert.match(r.error.message, new RegExp(`Google Play said: 400 broken at ${step}`), step)
    assert.equal(play.names().at(-1), 'delete', step)
  }
})

test('real run: Play receiving a different file than ours stops before the track is touched', async () => {
  const wrongHash = fakePlay({
    tracks: INTERNAL_WITH_LIVE,
    respond: (c) => (c.name === 'upload' ? { status: 200, body: { versionCode: 900, sha256: 'ab'.repeat(32) } } : undefined),
  })
  const a = await exec(['--yes'], { play: wrongHash })
  assert.match(a.error?.message ?? '', /checksum differs/)
  assert.equal(wrongHash.names().includes('setTrack'), false)
  assert.equal(wrongHash.names().at(-1), 'delete')

  const wrongCode = fakePlay({
    tracks: INTERNAL_WITH_LIVE,
    respond: (c) => (c.name === 'upload' ? { status: 200, body: { versionCode: 901 } } : undefined),
  })
  const b = await exec(['--yes'], { play: wrongCode })
  assert.match(b.error?.message ?? '', /901/)
  assert.equal(wrongCode.names().includes('setTrack'), false)
})

test('Play errors come with a plain next step', async () => {
  const denied = fakePlay({ respond: (c) => (c.name === 'open' ? { status: 403, body: { error: { code: 403, message: 'The caller does not have permission' } } } : undefined) })
  const r = await exec(['--dry-run'], { play: denied })
  assert.match(r.error?.message ?? '', /Users and permissions/)
  assert.equal(denied.names().includes('delete'), false)

  const noApi = fakePlay({
    respond: (c) =>
      c.name === 'open'
        ? { status: 403, body: { error: { code: 403, message: 'Google Play Android Developer API has not been used in project 1 before or it is disabled.', errors: [{ reason: 'accessNotConfigured' }] } } }
        : undefined,
  })
  const n = await exec(['--dry-run'], { play: noApi })
  assert.match(n.error?.message ?? '', /switched on/)

  const badKey = fakePlay({ respond: (c) => (c.name === 'token' ? { status: 400, body: { error: 'invalid_grant', error_description: 'Invalid JWT Signature.' } } : undefined) })
  const k = await exec(['--dry-run'], { play: badKey })
  assert.match(k.error?.message ?? '', /new JSON key/)
  assert.equal(badKey.names().length, 1)

  assert.match(explainPlayError(new PlayError(0, 'x')), /network/i)
  assert.equal(explainPlayError(new PlayError(500, 'x')), '')
})

test('a hiccup while reading is retried; a hiccup while uploading is not', async () => {
  let failed = false
  const reads = fakePlay({
    tracks: INTERNAL_WITH_LIVE,
    respond: (c) => {
      if (c.name === 'tracks' && !failed) {
        failed = true
        return { status: 503, body: { error: { message: 'busy' } } }
      }
      return undefined
    },
  })
  const a = await exec(['--check-access'], { play: reads, bundle: null })
  assert.equal(a.code, 0)
  assert.equal(reads.names().filter((n) => n === 'tracks').length, 2)

  const uploads = fakePlay({ tracks: INTERNAL_WITH_LIVE, respond: (c) => (c.name === 'upload' ? { status: 503, body: { error: { message: 'busy' } } } : undefined) })
  const b = await exec(['--yes'], { play: uploads })
  assert.ok(b.error)
  assert.equal(uploads.names().filter((n) => n === 'upload').length, 1)
})

test('the key and the tokens are never printed or sent anywhere but the sign-in', async () => {
  const play = fakePlay({ tracks: INTERNAL_WITH_LIVE })
  const r = await exec(['--yes'], { play })
  assert.equal(r.code, 0, r.text)
  const out = r.text
  for (const secret of ['PRIVATE KEY', 'ya29.fake-token', ACCOUNT.client_email]) assert.equal(out.includes(secret), false, secret)
  for (const call of play.calls) {
    const body = Buffer.isBuffer(call.body) ? '' : String(call.body ?? '')
    assert.equal(body.includes('PRIVATE KEY'), false, call.name)
  }
})

// ---------------------------------------------------------------------------------------
// The command line itself

test('command line: help is exit 0, a missing key is exit 2 with the way out, no arguments is exit 2', () => {
  const help = spawnSync(process.execPath, [SCRIPT, '--help'], { encoding: 'utf8' })
  assert.equal(help.status, 0)
  assert.match(help.stdout, /Usage:/)

  const none = spawnSync(process.execPath, [SCRIPT], { encoding: 'utf8' })
  assert.equal(none.status, 2)
  assert.match(none.stderr, /\.aab/)

  const bundle = join(tmp, 'cli.aab')
  writeFileSync(bundle, makeBundle())
  const notes = join(tmp, 'cli-notes.txt')
  writeFileSync(notes, '<en-US>\nHello\n</en-US>\n')
  const cli = spawnSync(
    process.execPath,
    [SCRIPT, '--dry-run', bundle, '--languages', 'en-US', '--notes-file', notes, '--expect-fingerprint', TEST_FP, '--key', join(tmp, 'absent.json')],
    { encoding: 'utf8' },
  )
  assert.equal(cli.status, 2, cli.stdout + cli.stderr)
  assert.match(cli.stderr, /docs\/PLAY_UPLOAD\.md/)
  assert.match(cli.stdout, /ok +package io\.tabsend\.app/)
})

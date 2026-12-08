import { readFileSync } from 'node:fs'
import { PopupConnection, PopupWindow } from '@libid/popup'
import { type FakeConnection, fakeConnection } from '@libid/popup/testing'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { CCDP_VERSION, VERSIONS_PATH } from '../../assets/keys.js'
import type { CeremonyEvent } from '../../events.js'
import { deriveAuthorizationDigest } from '../../platforms/authorization.js'
import { buildGooglePublicInputs } from '../../platforms/google/1/validation.js'
import { b64urlDecode, b64urlEncode } from '../../primitives.js'
import { BRIDGE, CEREMONY_ID, ccdpClient, testnet } from '../../testing/index.js'
import { bundledVersions } from '../../testing/platforms.js'
import { createCCDPClient } from '../client/client.js'
import { isCeremonyId } from '../navigation.js'
import { messages } from '../uiMessages.js'
import { type Action, type Content, palette } from './dialog.js'
import {
  type HandoffClient,
  type HandoffStore,
  type HandoffView,
  type Link,
  receiveHandoff,
} from './handoff.js'
import {
  decodeValue,
  exportPublicKey,
  type HandoffId,
  handoffId,
  importPublicKey,
  newReplyKeys,
  newSecret,
  open,
  openWith,
  requestRecord,
  resultRecord,
  seal,
  sealTo,
  storeKey,
} from './records.js'

/** The dialogs libID opened, in order, with what each showed. */
const dialogs = vi.hoisted(
  () => [] as { contents: Content[]; closed: boolean; closes: number; dismiss: () => void }[],
)
vi.mock('./dialog.js', async (original) => {
  const dialog = await original<typeof import('./dialog.js')>()
  return {
    ...dialog,
    dialogSurface: () =>
      dialog.dialogSurface((dismiss) => {
        const opened = { contents: [] as Content[], closed: false, closes: 0, dismiss }
        dialogs.push(opened)
        return {
          show: (content: Content) => void opened.contents.push(content),
          close: () => {
            opened.closed = true
            opened.closes++
          },
        }
      }),
  }
})

const text = messages.handoff
const WALLET = 'https://app.test/wallet?a=1'
const config = { ccdpOrigin: 'https://ccdp.test', platforms: { google: { clientId: 'client' } } }
const identity = {
  platformId: 'google' as const,
  oauthClientId: 'client',
  userId: '123456789012345678901',
  userName: 'a@b.c',
}
const domain = new Uint8Array(32)
const data = new Uint8Array([1, 2])
const describeOperation = (_: Uint8Array, transactionData: Uint8Array) =>
  `Link wallet ${transactionData.join('.')}`

/** The application's store: write-once, in memory. */
function memoryStore() {
  const values = new Map<string, string>()
  return {
    values,
    put: vi.fn(async (key: string, value: string) => {
      if (values.has(key)) throw new Error('Already written')
      values.set(key, value)
    }),
    get: vi.fn(async (key: string) => values.get(key) ?? null),
  } satisfies HandoffStore & { values: Map<string, string> }
}

/** One origin's storage, kept across simulated reloads. */
const saved = new Map<string, string>()
const storage = {
  getItem: (key: string) => saved.get(key) ?? null,
  setItem: (key: string, value: string) => void saved.set(key, value),
  removeItem: (key: string) => void saved.delete(key),
  get length() {
    return saved.size
  },
  key: (index: number) => [...saved.keys()][index] ?? null,
}
/** The pending handoffs kept, by storage key. */
const pendings = () =>
  [...saved].map(([key, value]) => ({ key, ...JSON.parse(value) }) as { key: string; url: string })

/** Web Locks across this origin's documents; one that unloaded holds nothing. */
const held = new Map<string, number>()
const live = new Set<number>()
let documents = 0
/** Holds back every lock request while set. */
const locking: { until?: Promise<void> } = {}
const lockManager = (document: number) => ({
  async request(name: string, _: object, callback: (lock: object | null) => unknown) {
    await locking.until
    const holder = held.get(name)
    if (holder !== undefined && live.has(holder)) return callback(null)
    held.set(name, document)
    try {
      return await callback({ name })
    } finally {
      if (held.get(name) === document) held.delete(name)
    }
  },
})

/**
 * A page's address, history, storage, locks and visibility, embedded or not. It replaces the page
 * before it, as a reload does, unless it opens as another tab.
 */
function browser(href: string, embedding: object = {}, { tab = false } = {}) {
  if (!tab) live.clear()
  const document = ++documents
  live.add(document)
  const { userAgent, userAgentData } = navigator as Navigator & { userAgentData?: object }
  vi.stubGlobal('navigator', { userAgent, userAgentData, locks: lockManager(document) })
  const location = Object.assign(new URL(href), { assign: vi.fn(), reload: vi.fn() })
  vi.stubGlobal('location', location)
  const replaceState = vi.fn((_: unknown, __: string, url: string) => {
    location.href = new URL(url, location).href
  })
  vi.stubGlobal('history', { state: null, replaceState })
  const open = vi.fn()
  vi.stubGlobal('window', { ...embedding, open, location })
  const page = Object.assign(new EventTarget(), { visibilityState: 'visible' })
  vi.stubGlobal('document', page)
  vi.stubGlobal('localStorage', storage)
  // Where libID learned that popups fail: an app's webview, which these tests spell as one.
  const { brands = [] } = (userAgentData ?? {}) as { brands?: { brand: string }[] }
  popups(!('webkit' in embedding) && !brands.some(({ brand }) => brand === 'Android WebView'))
  return { location, replaceState, open, page }
}
const iosWebview = { webkit: { messageHandlers: {} } }
/**
 * Whether popups work on this page, as `PopupWindow.supported` reports what libID learned; a run
 * that forgets the record learns again only from its own outcome.
 */
const popups = (work: boolean) => {
  vi.spyOn(PopupWindow, 'forget').mockImplementation(() => void popups(true))
  return vi.spyOn(PopupWindow, 'supported', 'get').mockReturnValue(work)
}

/** A page in the system browser, its own document, on the address and storage before it. */
const systemPage = () => {
  popups(true)
  vi.stubGlobal('window', {})
  const page = Object.assign(new EventTarget(), { visibilityState: 'visible' })
  vi.stubGlobal('document', page)
  return page
}
/** An application's way to the system browser, as Rabby's Android app hands new windows there. */
const OPENS = { systemBrowser: (url: string) => () => void window.open(url, '_blank') }

afterEach(() => {
  // Ends polling and runs a test left open.
  for (const dialog of dialogs) if (!dialog.closed) dialog.dismiss()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  dialogs.length = 0
  saved.clear()
  held.clear()
  live.clear()
  locking.until = undefined
})

const last = (index = 0) => dialogs[index].contents.at(-1)!
const shown = (index: number, title: string) =>
  vi.waitFor(() => expect(last(index)?.title).toBe(title))
const action = (index: number, label: string): Action => {
  const found = last(index).actions.find((a) => a.label === label)
  if (!found) throw new Error(`No ${label} in ${JSON.stringify(last(index))}`)
  return found
}
/** The person's own tap, long after its view appeared. */
const tap = (timeStamp = Number.POSITIVE_INFINITY, isTrusted = true) =>
  ({
    type: 'click',
    isTrusted,
    timeStamp,
    currentTarget: null,
    preventDefault: vi.fn(),
  }) as unknown as Event
const press = (index: number, label: string) => action(index, label).run(tap())

const linkParts = (url: string) => {
  const params = new URLSearchParams(new URL(url).hash.slice(1))
  return { id: params.get('handoff') as HandoffId, secret: b64urlDecode(params.get('secret')!)! }
}

/** A Google proof for `digest` and the identity it claims, as CCDP delivers one. */
function proof(digest: Uint8Array, claimed: object = identity) {
  const fields = { tokenExpiresAt: 42, signingKeyModulus: new Uint8Array(256) }
  return {
    identityProof: new Uint8Array([1]),
    ...fields,
    publicInputs: buildGooglePublicInputs(digest, claimed as typeof identity, fields),
  }
}

const event = (event: string, phase: 'started' | 'finished', timestamp: number) => ({
  type: 'event',
  event,
  phase,
  timestamp,
})

/** Drive a run to the point where CCDP delivers its outcome. */
function reachProving(c: FakeConnection) {
  c.receive(event('prefetch-dispatch', 'finished', 1))
  c.receive(event('prover', 'started', 3))
}

/** The digest the run authorized, from its provider navigation. */
const authorized = (c: FakeConnection) =>
  b64urlDecode(new URL(c.navigations.filter((n) => n.away).at(-1)!.url).searchParams.get('nonce')!)!

/** A Result record sealed to a Request's raw reply key. */
const sealFor = async (replyKey: Uint8Array, id: HandoffId, record: unknown) =>
  sealTo(await importPublicKey(replyKey), id, record)

/** A renderer drawing into a `{ show, close }` surface. */
const drawing =
  (surface: { show(view: HandoffView): unknown; close(): void }) => (view: HandoffView | null) =>
    view ? surface.show(view) : surface.close()

const options = (store: HandoffStore, extra: object = {}) => ({
  handoff: { store, ledger: testnet, describe: describeOperation, ...extra },
})

/** A wallet page that requests a Google ceremony, once its link shows. */
async function requested(
  store = memoryStore(),
  embedding: object = iosWebview,
  extra = {},
  at = WALLET,
) {
  const page = browser(at, embedding)
  const index = dialogs.length
  const client = await ccdpClient(config, undefined, options(store, extra))
  const conn = fakeConnection({ connectionId: CEREMONY_ID })
  const ceremony = client.new(conn, 'google', testnet, domain, data)
  const result = ceremony.proveUserIdentity()
  result.catch(() => {})
  await vi.waitFor(() => expect(last(index).link).toMatch(/#handoff=/))
  const link = last(index).link!
  const { id, secret } = linkParts(link)
  const value = store.values.get(storeKey(id, 'request'))!
  const request = requestRecord(await open(secret, id, 'request', value))
  return { store, ceremony, link, result, id, secret, request, page, index }
}

/** The Requesting Document reads again once it is shown. */
const reshow = (page: EventTarget) => page.dispatchEvent(new Event('visibilitychange'))

/** A Result as a Handoff Document seals it, for `transactionData`'s digest unless malformed. */
async function result(
  replyKey: Uint8Array,
  id: HandoffId,
  {
    transactionData = data,
    claimed = identity as object,
    proven = claimed,
    nonce = crypto.getRandomValues(new Uint8Array(32)),
    malformed = false,
  }: {
    transactionData?: Uint8Array
    claimed?: object
    proven?: object
    nonce?: Uint8Array
    malformed?: boolean
  } = {},
) {
  const digest = deriveAuthorizationDigest({
    operationDomain: domain,
    transactionData,
    authorizationNonce: nonce.length === 32 ? nonce : new Uint8Array(32),
    platformCeremonyVersion: 1,
  })
  return sealFor(replyKey, id, {
    version: 1,
    status: 'accepted',
    authorizationNonce: nonce,
    identityProof: malformed
      ? {}
      : { type: 'identity-proof', identity: claimed, proof: proof(digest, proven) },
  })
}

describe('Handoff records [TEST-HANDOFF-01]', () => {
  it('open the Request only under its own secret, handoff and kind', async () => {
    const secret = newSecret()
    const record = { version: 1, status: 'denied' }
    const sealed = await seal(secret, CEREMONY_ID, 'request', record)
    await expect(open(secret, CEREMONY_ID, 'request', sealed)).resolves.toEqual(record)
    const flipped = b64urlDecode(sealed)!
    flipped[20] ^= 1
    for (const [key, id, kind, value] of [
      [newSecret(), CEREMONY_ID, 'request', sealed],
      [secret, crypto.randomUUID(), 'request', sealed],
      [secret, CEREMONY_ID, 'result', sealed],
      [secret, CEREMONY_ID, 'request', b64urlEncode(flipped)],
      [secret, CEREMONY_ID, 'request', 'AAAA'],
    ] as const)
      await expect(open(key, id, kind, value)).rejects.toThrow(/^Invalid handoff record$/)
  })

  it('open the Result only with the reply key it was sealed to', async () => {
    const keys = await newReplyKeys()
    const record = { version: 1, status: 'denied', bytes: new Uint8Array([7]) }
    const sealed = await sealTo(keys.publicKey, CEREMONY_ID, record)
    await expect(openWith(keys.privateKey, CEREMONY_ID, sealed)).resolves.toEqual(record)
    const flipped = b64urlDecode(sealed)!
    flipped[80] ^= 1
    const offCurve = b64urlDecode(sealed)!
    offCurve.fill(1, 1, 65)
    // The negated ephemeral point shares its x-coordinate, so its ECDH secret too.
    const negated = b64urlDecode(sealed)!
    const p = 2n ** 256n - 2n ** 224n + 2n ** 192n + 2n ** 96n - 1n
    const y = BigInt(`0x${Buffer.from(negated.subarray(33, 65)).toString('hex')}`)
    negated.set(Buffer.from((p - y).toString(16).padStart(64, '0'), 'hex'), 33)
    for (const [key, id, value] of [
      [(await newReplyKeys()).privateKey, CEREMONY_ID, sealed],
      [keys.privateKey, crypto.randomUUID(), sealed],
      [keys.privateKey, CEREMONY_ID, b64urlEncode(flipped)],
      [keys.privateKey, CEREMONY_ID, b64urlEncode(offCurve)],
      [keys.privateKey, CEREMONY_ID, b64urlEncode(negated)],
      [keys.privateKey, CEREMONY_ID, 'AAAA'],
    ] as const)
      await expect(openWith(key, id, value)).rejects.toThrow(/^Invalid handoff record$/)
    const secret = newSecret()
    await expect(seal(secret, CEREMONY_ID, 'request', { $bytes: 'AA' })).rejects.toThrow('Reserved')
    await expect(seal(secret, CEREMONY_ID, 'request', { n: Number.NaN })).rejects.toThrow(
      'Unencodable',
    )
  })

  it('name the handoff by its reply key, as a version 4 UUID', () => {
    // Independently computed: SHA-256 of 65 bytes of 4, first 16 bytes, version and variant set.
    expect(handoffId(new Uint8Array(65).fill(4))).toBe('9bda95bd-a1ef-4f1b-a1f6-d47223f4a119')
    const key = new Uint8Array(65).fill(4)
    key[64] = 5
    expect(isCeremonyId(handoffId(key))).toBe(true)
    expect(handoffId(key)).not.toBe('9bda95bd-a1ef-4f1b-a1f6-d47223f4a119')
  })

  it('accept only their exact fields', () => {
    const request = {
      version: 1,
      platformId: 'google',
      platformCeremonyVersion: 1,
      operationDomain: domain,
      transactionData: data,
      replyKey: new Uint8Array(65),
    }
    const { replyKey: _, ...missing } = request
    for (const value of [
      { ...request, extra: 1 },
      missing,
      { ...request, version: 2 },
      { ...request, replyKey: new Uint8Array(33) },
    ])
      expect(() => requestRecord(value)).toThrow('Invalid handoff request')
    for (const value of [
      { version: 1, status: 'denied', extra: 1 },
      { version: 1, status: 'accepted', authorizationNonce: 'AA', identityProof: {} },
      { version: 1, status: 'accepted', identityProof: {} },
    ])
      expect(() => resultRecord(value)).toThrow('Invalid handoff result')
  })

  it('draw in the brand palette', () => {
    const file = new URL('../../../../../../brand/palette.json', import.meta.url)
    expect(palette).toEqual(JSON.parse(readFileSync(file, 'utf8')))
  })
})

describe('Client options', () => {
  it('refuse malformed handoff options', async () => {
    const store = memoryStore()
    const describe = describeOperation
    for (const handoff of [
      { store, ledger: testnet },
      { store: { put: store.put }, ledger: testnet, describe },
      { store, ledger: {}, describe },
      { store, ledger: testnet, describe, page: 'http://app.test/' },
      { store, ledger: testnet, describe, page: 'app.test/wallet' },
      { store, ledger: testnet, describe, page: `${WALLET}#a` },
      { store, ledger: testnet, describe, page: `${WALLET}#` },
      { store, ledger: testnet, describe, extra: 1 },
      { store, ledger: testnet, describe, render: {} },
      { store, ledger: testnet, describe, confirm: 'no' },
    ])
      await expect(ccdpClient(config, undefined, { handoff } as never)).rejects.toThrow(
        'Invalid handoff options',
      )
  })

  it('run popups as before outside embedded browsers, or without handoff', async () => {
    browser(WALLET)
    const client = await ccdpClient(config, undefined, options(memoryStore()))
    const conn = fakeConnection({ connectionId: CEREMONY_ID })
    expect(client.new(conn, 'google', testnet, domain, data).launchUrl).toMatch(/prefetch#/)
    await conn.close()
    browser(WALLET, iosWebview)
    const plain = await ccdpClient(config)
    const other = fakeConnection({ connectionId: CEREMONY_ID })
    expect(plain.new(other, 'google', testnet, domain, data).launchUrl).toMatch(/prefetch#/)
    await other.close()
    expect(dialogs).toEqual([])
  })
})

describe('Requesting Document [TEST-HANDOFF-03] [TEST-HANDOFF-04]', () => {
  it('goes on as a handoff on the same page when its popup fails and libID records the browser', async () => {
    browser(WALLET)
    const store = memoryStore()
    const client = await ccdpClient(config, undefined, options(store))
    const conn = fakeConnection({ connectionId: CEREMONY_ID })
    const ceremony = client.new(conn, 'google', testnet, domain, data)
    const stages: string[] = []
    ceremony.onStage((stage) => void stages.push(stage.status))
    const result = ceremony.proveUserIdentity()
    result.catch(() => {})
    expect(dialogs).toEqual([])
    // The popup package records the browser as the window fails, before the run hears of it.
    popups(false)
    conn.end({ outcome: 'failed', code: 'popup-unsupported' })
    await vi.waitFor(() => expect(last(0).link).toMatch(/#handoff=/))
    const { id } = linkParts(last(0).link!)
    expect([...store.values.keys()]).toEqual([storeKey(id, 'request')])
    // The popup's failure does not show: the handoff took its place.
    expect(stages).not.toContain('failed')
    expect(ceremony.launchUrl).toMatch(/prefetch#/)
  })

  it('starts one handoff, however often the run is started again', async () => {
    browser(WALLET)
    const client = await ccdpClient(config, undefined, options(memoryStore()))
    const conn = fakeConnection({ connectionId: CEREMONY_ID })
    const ceremony = client.new(conn, 'google', testnet, domain, data)
    ceremony.proveUserIdentity().catch(() => {})
    popups(false)
    conn.end({ outcome: 'failed', code: 'popup-unsupported' })
    await vi.waitFor(() => expect(last(0).link).toMatch(/#handoff=/))
    await expect(ceremony.proveUserIdentity()).rejects.toThrow('one-shot')
    expect([dialogs.length, pendings().length]).toEqual([1, 1])
  })

  it('hands off its first start alone, though started again as its popup fails', async () => {
    browser(WALLET)
    const client = await ccdpClient(config, undefined, options(memoryStore()))
    const conn = fakeConnection({ connectionId: CEREMONY_ID })
    let again: Promise<unknown> | undefined
    // Heard before the run hears its popup failed.
    void conn.closed.then(() => {
      again = ceremony.proveUserIdentity()
      // Awaited below, once the handoff shows.
      again.catch(() => {})
    })
    const ceremony = client.new(conn, 'google', testnet, domain, data)
    let settled = false
    ceremony.proveUserIdentity().then(
      () => (settled = true),
      () => (settled = true),
    )
    popups(false)
    conn.end({ outcome: 'failed', code: 'popup-unsupported' })
    await vi.waitFor(() => expect(last(0).link).toMatch(/#handoff=/))
    await expect(again).rejects.toThrow('one-shot')
    expect(settled).toBe(false)
    expect([dialogs.length, pendings().length]).toEqual([1, 1])
  })

  it('fails as before when its popup fails otherwise, though the browser is recorded', async () => {
    browser(WALLET)
    const client = await ccdpClient(config, undefined, options(memoryStore()))
    const lost = fakeConnection({ connectionId: CEREMONY_ID })
    const ceremony = client.new(lost, 'google', testnet, domain, data)
    const stages: string[] = []
    ceremony.onStage((stage) => void stages.push(stage.status))
    const run = ceremony.proveUserIdentity()
    // Another run on this origin recorded the browser; this one's window was closed.
    popups(false)
    lost.end({ outcome: 'failed', code: 'popup-unavailable' })
    await expect(run).rejects.toMatchObject({ status: 'failed' })
    expect(stages.at(-1)).toBe('failed')
    expect(dialogs).toEqual([])
  })

  it('ends its observers too when the application stops it as the popup fails', async () => {
    browser(WALLET)
    const client = await ccdpClient(config, undefined, options(memoryStore()))
    const conn = fakeConnection({ connectionId: CEREMONY_ID })
    const stopping = new AbortController()
    const ceremony = client.new(conn, 'google', testnet, domain, data)
    void conn.closed.then(() => stopping.abort())
    const stages: string[] = []
    ceremony.onStage((stage) => void stages.push(stage.status))
    const run = ceremony.proveUserIdentity(stopping.signal)
    popups(false)
    conn.end({ outcome: 'failed', code: 'popup-unsupported' })
    await expect(run).rejects.toMatchObject({ status: 'failed' })
    expect(stages.at(-1)).toBe('failed')
    expect(dialogs).toEqual([])
  })

  it('fails as before when the person stops it', async () => {
    browser(WALLET)
    const client = await ccdpClient(config, undefined, options(memoryStore()))
    const stopping = new AbortController()
    const stopped = fakeConnection({ connectionId: crypto.randomUUID() })
    const closed = client.new(stopped, 'google', testnet, domain, data)
    const result = closed.proveUserIdentity(stopping.signal)
    popups(false)
    stopping.abort()
    await expect(result).rejects.toMatchObject({ status: 'closed' })
    expect(dialogs).toEqual([])
  })

  it('stores the Request before it shows the link, and never the secret', async () => {
    const { store, ceremony, link, id, secret, request } = await requested()
    // The link opens the page and commits to the reply key; the ceremony names the page only.
    expect(link.startsWith(`${WALLET}#handoff=${id}&secret=`)).toBe(true)
    expect([ceremony.launchUrl, handoffId(request.replyKey)]).toEqual([WALLET, id])
    expect([...store.values.keys()]).toEqual([storeKey(id, 'request')])
    expect(request).toMatchObject({ platformId: 'google', platformCeremonyVersion: 1 })
    expect(request.replyKey).toHaveLength(65)
    expect([...store.values.values()].join()).not.toContain(b64urlEncode(secret))
    expect(dialogs[0].contents[0]).toMatchObject({ status: text.preparing, busy: true })
  })

  it('ends as closed when the renderer closes the link view as it draws it', async () => {
    browser(WALLET, iosWebview)
    const render = (view: HandoffView | null) => {
      if (view?.kind === 'link') view.close()
    }
    const client = await ccdpClient(config, undefined, options(memoryStore(), { render }))
    const conn = fakeConnection({ connectionId: CEREMONY_ID })
    const result = client.new(conn, 'google', testnet, domain, data).proveUserIdentity()
    await expect(result).rejects.toMatchObject({ status: 'closed' })
  })

  it('settles its pending handoff though the renderer fails to remove its view', async () => {
    browser(WALLET, iosWebview)
    const views: HandoffView[] = []
    const render = drawing({
      show: (view: HandoffView) => void views.push(view),
      close: () => {
        throw new Error('Already removed')
      },
    })
    const client = await ccdpClient(config, undefined, options(memoryStore(), { render }))
    const conn = fakeConnection({ connectionId: CEREMONY_ID })
    const result = client.new(conn, 'google', testnet, domain, data).proveUserIdentity()
    await vi.waitFor(() => expect(views.at(-1)?.kind).toBe('link'))
    expect([pendings().length, held.size]).toEqual([1, 1])
    views.at(-1)!.close()
    await expect(result).rejects.toThrow()
    expect([pendings(), held.size]).toEqual([[], 0])
  })

  it("keeps a run waiting when its page receives the run's own link, which then copies [REQ-HANDOFF-09] [REQ-HANDOFF-05]", async () => {
    const events = new EventTarget()
    vi.stubGlobal('addEventListener', events.addEventListener.bind(events))
    vi.stubGlobal('navigator', {
      userAgentData: { brands: [{ brand: 'Android WebView' }] },
    })
    const wallet = await requested(memoryStore(), { ReactNativeWebView: {} }, OPENS)
    expect(last(wallet.index).actions.map((a) => a.label)).toEqual([text.open, text.cancel])
    // Open went to the system browser; a minute later, the person pastes the link into the
    // wallet's own address bar: a fragment navigation of this page.
    press(wallet.index, text.open)
    const later = Date.now() + 60_000
    vi.spyOn(Date, 'now').mockImplementation(() => later)
    // Even once another tab on this storage cleared the record, as its Start does.
    popups(true)
    wallet.page.location.hash = new URL(wallet.link).hash
    events.dispatchEvent(new Event('popstate'))
    expect([dialogs.length, dialogs[wallet.index].closed, wallet.page.location.hash]).toEqual([
      1,
      false,
      '',
    ])
    // From its next read, it says the link opened here and offers only the link, reading no
    // sooner for it.
    const reads = wallet.store.get.mock.calls.length
    reshow(wallet.page.page)
    await vi.waitFor(() => expect(last(wallet.index).text).toBe(text.stayed))
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(wallet.store.get.mock.calls.length - reads).toBe(2)
    // Open shows no more here; pasted long after Open, the link says nothing of later handoffs'.
    expect(last(wallet.index).actions.map((a) => a.label)).toEqual([text.cancel])
    expect(saved.has('libid-handoff-open-stays')).toBe(false)
    const sealed = await sealFor(wallet.request.replyKey, wallet.id, {
      version: 1,
      status: 'denied',
    })
    await wallet.store.put(storeKey(wallet.id, 'result'), sealed)
    reshow(wallet.page.page)
    await expect(wallet.result).resolves.toEqual({ status: 'denied' })
  })

  it('hands nothing off from a frame [REQ-HANDOFF-07]', async () => {
    browser(WALLET, { ...iosWebview, top: {} })
    const store = memoryStore()
    const client = await ccdpClient(config, undefined, options(store))
    const conn = fakeConnection({ connectionId: CEREMONY_ID })
    await expect(
      client.new(conn, 'google', testnet, domain, data).proveUserIdentity(),
    ).rejects.toMatchObject({ status: 'failed', message: text.framedRequest })
    expect([dialogs, store.put.mock.calls, saved.size]).toEqual([[], [], 0])
  })

  it('hands nothing off for an operation the application cannot describe [REQ-HANDOFF-04]', async () => {
    browser(WALLET, iosWebview)
    const store = memoryStore()
    const describe = () => {
      throw new Error('Unknown operation')
    }
    const client = await ccdpClient(config, undefined, options(store, { describe }))
    const conn = fakeConnection({ connectionId: CEREMONY_ID })
    await expect(
      client.new(conn, 'google', testnet, domain, data).proveUserIdentity(),
    ).rejects.toMatchObject({ status: 'failed', message: text.undescribedRequest })
    expect([dialogs, store.put.mock.calls, saved.size]).toEqual([[], [], 0])
  })

  it('shows one handoff at a time: a new one ends the one before, as its Close does', async () => {
    browser(WALLET, iosWebview)
    const views: (HandoffView | null)[] = []
    const render = (view: HandoffView | null) => void views.push(view)
    const client = await ccdpClient(config, undefined, options(memoryStore(), { render }))
    const conn = fakeConnection({ connectionId: CEREMONY_ID })
    const ceremony = () => client.new(conn, 'google', testnet, domain, data)
    const before = ceremony().proveUserIdentity()
    await vi.waitFor(() => expect(views.at(-1)?.kind).toBe('link'))
    const after = ceremony().proveUserIdentity()
    await expect(before).rejects.toMatchObject({ status: 'closed' })
    await vi.waitFor(() => expect(views.at(-1)?.kind).toBe('link'))
    // Closed before the new one drew, and nothing of it after.
    expect(views.map((view) => view?.kind ?? null).slice(-3)).toEqual([null, 'preparing', 'link'])
    views.at(-1)!.close()
    await expect(after).rejects.toMatchObject({ status: 'closed' })
  })

  it('ends a handoff whose renderer fails as a failed one', async () => {
    browser(WALLET, iosWebview)
    const render = () => {
      throw new Error('No container')
    }
    const client = await ccdpClient(config, undefined, options(memoryStore(), { render }))
    const conn = fakeConnection({ connectionId: CEREMONY_ID })
    const ceremony = client.new(conn, 'google', testnet, domain, data)
    const stages: string[] = []
    ceremony.onStage((update) => stages.push(update.status))
    const signal = new AbortController().signal
    const listen = vi.spyOn(signal, 'addEventListener')
    await expect(ceremony.proveUserIdentity(signal)).rejects.toMatchObject({
      status: 'failed',
      message: 'No container',
    })
    expect(stages.at(-1)).toBe('failed')
    // The caller's signal keeps no listener for it.
    expect(
      listen.mock.calls.map(([, , o]) => (o as AddEventListenerOptions).signal?.aborted),
    ).toEqual([true])
  })

  it('links to the configured page', async () => {
    const { link } = await requested(memoryStore(), iosWebview, {
      page: 'http://localhost:5173/handoff',
    })
    expect(link).toMatch(/^http:\/\/localhost:5173\/handoff#handoff=/)
  })

  it('confirms the account that came back before delivering it', async () => {
    const { store, ceremony, result: delivered, id, request, page } = await requested()
    const stages: string[] = []
    ceremony.onStage((update) => stages.push(update.status))
    let settled = false
    const settle = () => {
      settled = true
    }
    delivered.then(settle, settle)
    await store.put(storeKey(id, 'result'), await result(request.replyKey, id))
    reshow(page.page)
    await shown(0, text.checkTitle)
    expect(last().text).toBe(text.signedIn('Google', 'a@b.c'))
    // Nothing is delivered until the person confirms.
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect([settled, stages, dialogs[0].closed]).toEqual([false, [], false])
    // Confirming commits the person: a scripted tap, or one too soon after its view, does nothing.
    action(0, text.continue).run(tap(performance.now()))
    action(0, text.continue).run(tap(Number.POSITIVE_INFINITY, false))
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(settled).toBe(false)
    press(0, text.continue)
    await expect(delivered).resolves.toMatchObject({ status: 'accepted', identity })
    expect(stages).toEqual(['completed'])
    expect(dialogs[0].closed).toBe(true)
    expect(saved.size).toBe(0)
    await expect(ceremony.proveUserIdentity()).rejects.toThrow('one-shot')
  })

  it('delivers the account at once when the application confirms it itself', async () => {
    const {
      store,
      result: delivered,
      id,
      request,
      page,
    } = await requested(memoryStore(), iosWebview, { confirm: false })
    await store.put(storeKey(id, 'result'), await result(request.replyKey, id))
    reshow(page.page)
    await expect(delivered).resolves.toMatchObject({ status: 'accepted', identity })
    expect(dialogs[0].closed).toBe(true)
    expect(dialogs[0].contents.map(({ title }) => title)).not.toContain(text.checkTitle)
  })

  it.each([
    ['another request', { transactionData: new Uint8Array([3]) }, undefined],
    // A proof consistent with another app's client passes the platform and fails only here.
    [
      'another client',
      { claimed: { ...identity, oauthClientId: 'other' } },
      'OAuth client ID mismatch',
    ],
    [
      'another platform',
      { claimed: { ...identity, platformId: 'x' }, proven: identity },
      undefined,
    ],
    ['a short nonce', { nonce: new Uint8Array(31) }, undefined],
    ['a malformed proof', { malformed: true }, undefined],
  ])('rejects a result for %s', async (_, variant, cause) => {
    const { store, result: delivered, id, request, page } = await requested()
    await store.put(storeKey(id, 'result'), await result(request.replyKey, id, variant))
    reshow(page.page)
    await expect(delivered).rejects.toMatchObject({
      name: 'CeremonyError',
      event: 'handoff',
      message: text.mismatch,
      ...(cause && { cause: { message: cause } }),
    })
    expect(dialogs[0].closed).toBe(true)
  })

  it("refuses a ledger other than the handoff's, which the system browser would not use", async () => {
    browser(WALLET, iosWebview)
    const client = await ccdpClient(config, undefined, options(memoryStore()))
    const other = { notaryAddress: () => 'https://notary.other.test' } as typeof testnet
    const conn = fakeConnection({ connectionId: CEREMONY_ID })
    expect(() => client.new(conn, 'google', other, domain, data)).toThrow(
      'Ledger differs from the handoff ledger',
    )
  })

  it('rejects a result sealed to another key', async () => {
    const { store, result: delivered, id, page } = await requested()
    const other = await exportPublicKey((await newReplyKeys()).publicKey)
    await store.put(storeKey(id, 'result'), await result(other, id))
    reshow(page.page)
    await expect(delivered).rejects.toThrow(text.mismatch)
  })

  it('delivers a denial; rejects on Cancel, Escape, "Not you" and an expired Request', async () => {
    const denied = await requested()
    const sealed = await sealFor(denied.request.replyKey, denied.id, {
      version: 1,
      status: 'denied',
    })
    await denied.store.put(storeKey(denied.id, 'result'), sealed)
    reshow(denied.page.page)
    await expect(denied.result).resolves.toEqual({ status: 'denied' })

    const cancelled = await requested()
    press(cancelled.index, text.cancel)
    await expect(cancelled.result).rejects.toMatchObject({
      status: 'closed',
      message: text.cancelled,
    })

    const escaped = await requested()
    dialogs[escaped.index].dismiss()
    await expect(escaped.result).rejects.toMatchObject({ status: 'closed' })

    // Cancel still counts while a returned denial is being opened.
    const late = await requested()
    await late.store.put(
      storeKey(late.id, 'result'),
      await sealFor(late.request.replyKey, late.id, {
        version: 1,
        status: 'denied',
      }),
    )
    const derive = crypto.subtle.deriveBits.bind(crypto.subtle)
    vi.spyOn(crypto.subtle, 'deriveBits').mockImplementationOnce((...args) => {
      press(late.index, text.cancel)
      return derive(...args)
    })
    reshow(late.page.page)
    await expect(late.result).rejects.toMatchObject({ status: 'closed' })

    const other = await requested()
    await other.store.put(
      storeKey(other.id, 'result'),
      await result(other.request.replyKey, other.id),
    )
    reshow(other.page.page)
    await shown(other.index, text.checkTitle)
    press(other.index, text.notYou)
    await expect(other.result).rejects.toThrow(text.notYouError)

    const expired = await requested()
    expired.store.values.clear()
    reshow(expired.page.page)
    await expect(expired.result).rejects.toThrow(text.expired)
  })

  it('resumes a pending handoff after a reload, for the same inputs only', async () => {
    const first = await requested()
    expect(saved.size).toBe(1)
    // The page reloads; the person taps again.
    const { store } = first
    const page = browser(WALLET, iosWebview)
    const client = await ccdpClient(config, undefined, options(store))
    const conn = () => fakeConnection({ connectionId: CEREMONY_ID })
    const again = client.new(conn(), 'google', testnet, domain, data)
    const delivered = again.proveUserIdentity()
    await vi.waitFor(() => expect(last(1).link).toBe(first.link))
    expect(store.put).toHaveBeenCalledOnce()
    // Other inputs, in another tab, start a handoff of their own.
    browser(WALLET, iosWebview, { tab: true })
    const tab = await ccdpClient(config, undefined, options(store))
    const other = tab.new(conn(), 'google', testnet, domain, new Uint8Array([9]))
    other.proveUserIdentity().catch(() => {})
    await vi.waitFor(() => expect(last(2).link).toMatch(/#handoff=/))
    expect(last(2).link).not.toBe(first.link)
    expect(store.put).toHaveBeenCalledTimes(2)
    const sealed = await sealFor(first.request.replyKey, first.id, { version: 1, status: 'denied' })
    await store.put(storeKey(first.id, 'result'), sealed)
    reshow(page.page)
    await expect(delivered).resolves.toEqual({ status: 'denied' })
    // Settling clears its own pending handoff, not the newer one.
    expect(pendings().map((entry) => entry.url)).toEqual([last(2).link])
    press(2, text.cancel)
    await vi.waitFor(() => expect(saved.size).toBe(0))
  })

  it.each([
    ['knows none', {}],
    // Its failure leaves the link.
    [
      'knows none',
      {
        systemBrowser: () => {
          throw new Error('no wallet')
        },
      },
    ],
    ['gives one', OPENS],
  ])(
    "offers Open only where the application %s, during the person's activation [REQ-HANDOFF-05]",
    async (_, extra) => {
      const { link, page } = await requested(memoryStore(), iosWebview, extra)
      const labels = last().actions.map((a) => a.label)
      if (extra !== OPENS) return expect(labels).toEqual([text.cancel])
      // Not outside the person's activation, as from a renderer that opens on its own.
      const userActivation = { isActive: false }
      vi.stubGlobal('navigator', { ...navigator, userActivation })
      press(0, text.open)
      expect(page.open).not.toHaveBeenCalled()
      userActivation.isActive = true
      press(0, text.open)
      expect(page.open).toHaveBeenCalledWith(link, '_blank')
    },
  )
})

describe('Handoff Document [TEST-HANDOFF-02] [TEST-HANDOFF-05]', () => {
  /** A stored Request, as a Requesting Document leaves it, and its link. */
  async function stored(store = memoryStore()) {
    const keys = await newReplyKeys()
    const replyKey = await exportPublicKey(keys.publicKey)
    const id = handoffId(replyKey)
    const secret = newSecret()
    const request = {
      version: 1,
      platformId: 'google',
      platformCeremonyVersion: 1,
      operationDomain: domain,
      transactionData: data,
      replyKey,
    }
    await store.put(storeKey(id, 'request'), await seal(secret, id, 'request', request))
    const url = `${WALLET}#handoff=${id}&secret=${b64urlEncode(secret)}`
    return { store, id, secret, url }
  }

  /** The client the handoff borrows, with a scripted popup connection per run. */
  async function lent(store: HandoffStore, connections: FakeConnection[]): Promise<HandoffClient> {
    const ccdp = await ccdpClient(config)
    return {
      options: { store, ledger: testnet, describe: describeOperation },
      select: (platformId, operationDomain, transactionData, version) => ({
        platformId,
        version: version ?? (1 as never),
        operationDomain,
        transactionData,
      }),
      clientId: () => 'client',
      connect: () => {
        const c = fakeConnection({ connectionId: CEREMONY_ID, peerOrigin: 'https://ccdp.test' })
        connections.push(c)
        return c
      },
      run: (conn, s) =>
        ccdp.new(conn, s.platformId, testnet, s.operationDomain, s.transactionData, s.version),
    }
  }

  /** The system browser's page, opened from `wallet`'s link. */
  async function systemBrowser(wallet: Awaited<ReturnType<typeof requested>>) {
    const link: Link = { id: wallet.id, secret: wallet.secret, url: wallet.link }
    systemPage()
    vi.spyOn(PopupWindow, 'open').mockReturnValue({ opened: true } as PopupWindow)
    const connections: FakeConnection[] = []
    const index = dialogs.length
    void receiveHandoff(await lent(wallet.store, connections), link)
    await shown(index, text.confirmTitle('Google'))
    return { link, connections, index }
  }

  it("reads the link's Request while the client fetches its configuration", async () => {
    const { store, id, url } = await stored()
    browser(url)
    let configured = () => {}
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      if (!String(input).endsWith(VERSIONS_PATH))
        await new Promise<void>((resolve) => (configured = resolve))
      return Response.json(
        String(input).endsWith(VERSIONS_PATH)
          ? { ccdpVersions: [CCDP_VERSION], platforms: bundledVersions }
          : config,
      )
    })
    const creating = createCCDPClient({ oauthBridge: BRIDGE, ...options(store) })
    // The Request, before the Bridge answers.
    await vi.waitFor(() =>
      expect(store.get.mock.calls.map(([key]) => key)).toEqual([storeKey(id, 'request')]),
    )
    configured()
    await creating
    await shown(0, text.confirmTitle('Google'))
    // The view used it: nothing read again.
    expect(store.get).toHaveBeenCalledTimes(1)
  })

  it('takes and clears the link before any fetch, then shows the operation', async () => {
    const { store, url } = await stored()
    const { replaceState, location } = browser(url)
    const hashes: string[] = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      hashes.push(location.hash)
      return Response.json(
        String(input).endsWith(VERSIONS_PATH)
          ? { ccdpVersions: [CCDP_VERSION], platforms: bundledVersions }
          : config,
      )
    })
    await createCCDPClient({ oauthBridge: BRIDGE, ...options(store) })
    expect(replaceState).toHaveBeenCalledWith(null, '', WALLET)
    expect(hashes).toEqual(['', ''])
    await shown(0, text.confirmTitle('Google'))
    expect(last()).toMatchObject({ quote: 'Link wallet 1.2', text: text.confirm('Google') })
    expect(last().actions.map((a) => [a.label, a.anchor])).toEqual([
      [text.start('Google'), true],
      [text.close, undefined],
    ])
  })

  it('leaves other fragments, and every fragment without handoff options', async () => {
    const { store, url } = await stored()
    const first = browser(`${WALLET}#section`)
    await ccdpClient(config, undefined, options(store))
    expect(first.replaceState).not.toHaveBeenCalled()
    const second = browser(url)
    await ccdpClient(config)
    expect(second.replaceState).not.toHaveBeenCalled()
    expect(dialogs).toEqual([])
  })

  it('explains a truncated, extended or expired link', async () => {
    const { store, url, id } = await stored()
    for (const link of [url.slice(0, -3), `${url}&x=1`]) {
      browser(link)
      await ccdpClient(config, undefined, options(store))
      await vi.waitFor(() => expect(last(dialogs.length - 1).text).toBe(text.invalid))
    }
    store.values.delete(storeKey(id, 'request'))
    browser(url)
    await ccdpClient(config, undefined, options(store))
    await vi.waitFor(() => expect(last(2)).toMatchObject({ title: text.unusableTitle }))
    expect(last(2).text).toBe(text.linkExpired)
  })

  it('ends a handoff whose renderer fails to draw, leaving the link to the next client', async () => {
    const { store, url } = await stored()
    browser(url)
    const surface = {
      show: vi.fn(() => {
        throw new Error('No container')
      }),
      close: vi.fn(),
    }
    const render = drawing(surface)
    await expect(ccdpClient(config, undefined, options(store, { render }))).rejects.toThrow(
      'No container',
    )
    expect(surface.close).toHaveBeenCalledOnce()
    await ccdpClient(config, undefined, options(store))
    await shown(0, text.confirmTitle('Google'))
  })

  it('keeps the client before as the receiver when a newer one fails to show its link', async () => {
    const { store, url } = await stored()
    const { location } = browser(WALLET)
    const events = new EventTarget()
    vi.stubGlobal('addEventListener', events.addEventListener.bind(events))
    await ccdpClient(config, undefined, options(store))
    const surface = {
      show: vi.fn(() => {
        throw new Error('No container')
      }),
      close: vi.fn(),
    }
    location.hash = new URL(url).hash
    await expect(
      ccdpClient(config, undefined, options(store, { render: drawing(surface) })),
    ).rejects.toThrow('No container')
    // A link a fragment navigation brings goes to the client before, not to the one that failed.
    location.hash = new URL((await stored(store)).url).hash
    events.dispatchEvent(new Event('popstate'))
    await shown(0, text.confirmTitle('Google'))
    expect(surface.show).toHaveBeenCalledOnce()
  })

  it('leaves a link to the next client when the handoff before fails to close', async () => {
    const { store, url } = await stored()
    const { location } = browser(url)
    const views: HandoffView[] = []
    const render = drawing({
      show: (view: HandoffView) => void views.push(view),
      close: () => {
        throw new Error('Already removed')
      },
    })
    await ccdpClient(config, undefined, options(store, { render }))
    await vi.waitFor(() => expect(views.at(-1)?.kind).toBe('ready'))
    location.hash = new URL((await stored(store)).url).hash
    await expect(ccdpClient(config, undefined, options(store))).rejects.toThrow('Already removed')
    await ccdpClient(config, undefined, options(store))
    await shown(0, text.confirmTitle('Google'))
  })

  it('ends a handoff whose renderer later fails to draw a view', async () => {
    const wallet = await requested()
    systemPage()
    const views: HandoffView[] = []
    const show = (view: HandoffView) => {
      views.push(view)
      return view.kind === 'ready' ? Promise.reject(new Error('No font')) : undefined
    }
    const surface = { show: vi.fn(show), close: vi.fn() }
    const client = await lent(wallet.store, [])
    client.options = { ...client.options, render: drawing(surface) }
    onTestFinished(
      receiveHandoff(client, { id: wallet.id, secret: wallet.secret, url: wallet.link }),
    )
    await vi.waitFor(() => expect(surface.close).toHaveBeenCalledOnce())
    expect(views.map((view) => view.kind)).toEqual(['loading', 'ready'])
  })

  it('explains a request it cannot read or describe', async () => {
    const { store, url, id, secret } = await stored()
    browser(url)
    const failing = () => {
      throw new Error('x')
    }
    await ccdpClient(config, undefined, options(store, { describe: failing }))
    await vi.waitFor(() => expect(last(0).text).toBe(text.undescribed))
    const forged = memoryStore()
    await forged.put(storeKey(id, 'request'), await seal(secret, id, 'request', { version: 1 }))
    browser(url)
    await ccdpClient(config, undefined, options(forged))
    await vi.waitFor(() => expect(last(1).text).toBe(text.invalid))
    browser(url)
    await ccdpClient(config, undefined, options(store, { describe: () => ' ' }))
    await vi.waitFor(() => expect(last(2).text).toBe(text.undescribed))
    browser(url)
    await ccdpClient(config, undefined, options(store, { describe: () => undefined }))
    await vi.waitFor(() => expect(last(3).text).toBe(text.undescribed))
    // A reply key that is not a curve point fails here, not after the run, even in its own link.
    const offCurve = memoryStore()
    const request = {
      version: 1,
      platformId: 'google',
      platformCeremonyVersion: 1,
      operationDomain: domain,
      transactionData: data,
      replyKey: new Uint8Array(65).fill(4),
    }
    const offId = handoffId(request.replyKey)
    await offCurve.put(storeKey(offId, 'request'), await seal(secret, offId, 'request', request))
    browser(url.replace(id, offId))
    await ccdpClient(config, undefined, options(offCurve))
    await vi.waitFor(() => expect(last(4).text).toBe(text.invalid))
    // A link holder's own Request, sealed to their key, does not fit the link, even once the
    // store has discarded the original.
    const replaced = memoryStore()
    const holder = await exportPublicKey((await newReplyKeys()).publicKey)
    const theirs = await seal(secret, id, 'request', { ...request, replyKey: holder })
    await replaced.put(storeKey(id, 'request'), theirs)
    browser(url)
    await ccdpClient(config, undefined, options(replaced))
    await vi.waitFor(() => expect(last(5).text).toBe(text.invalid))
    // A whole link, for a version this page's client does not run.
    const other = memoryStore()
    const key = await exportPublicKey((await newReplyKeys()).publicKey)
    const otherId = handoffId(key)
    const unrun = { ...request, replyKey: key, platformCeremonyVersion: 99 }
    await other.put(storeKey(otherId, 'request'), await seal(secret, otherId, 'request', unrun))
    browser(url.replace(id, otherId))
    await ccdpClient(config, undefined, options(other))
    await vi.waitFor(() => expect(last(6).text).toBe(text.unsupported))
  })

  it('takes links a fragment navigation brings, during creation too, for the newest client', async () => {
    const { store, url } = await stored()
    const { location } = browser(WALLET)
    const events = new EventTarget()
    const listen = vi.fn(events.addEventListener.bind(events))
    vi.stubGlobal('addEventListener', listen)
    // A fragment navigation fires popstate, then hashchange with the URL it went to.
    const navigate = (hash: string) => {
      const newURL = new URL(hash, location).href
      location.hash = hash
      events.dispatchEvent(new Event('popstate'))
      events.dispatchEvent(Object.assign(new Event('hashchange'), { newURL }))
    }
    // An older client is ready; a link that arrives while a newer one loads leaves the address at
    // once and waits for the newer client and its store.
    await ccdpClient(config, undefined, options(memoryStore()))
    // Analytics loaded after a client never sees a link's hashchange [REQ-HANDOFF-02].
    const analytics = vi.fn((event: Event & { newURL?: string }) => event.newURL)
    events.addEventListener('hashchange', analytics)
    const loaded = Promise.withResolvers<void>()
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      await loaded.promise
      return Response.json(
        String(input).endsWith(VERSIONS_PATH)
          ? { ccdpVersions: [CCDP_VERSION], platforms: bundledVersions }
          : config,
      )
    })
    const creating = createCCDPClient({ oauthBridge: BRIDGE, ...options(store) })
    navigate(new URL(url).hash)
    expect([location.href, dialogs]).toEqual([WALLET, []])
    loaded.resolve()
    await creating
    await shown(0, text.confirmTitle('Google'))
    vi.mocked(fetch).mockRestore()
    // Other fragments stay, a section named handoff too; a later link goes to the newest client
    // and its store.
    navigate('#handoff')
    expect([location.hash, dialogs.length]).toEqual(['#handoff', 1])
    const later = await stored()
    await ccdpClient(config, undefined, options(memoryStore()))
    await ccdpClient(config, undefined, options(later.store))
    navigate(new URL(later.url).hash)
    await shown(1, text.confirmTitle('Google'))
    // The later link replaces the earlier one's dialog.
    expect(dialogs.map((d) => d.closed)).toEqual([true, false])
    expect(analytics.mock.results.map(({ value }) => new URL(value).hash)).toEqual(['#handoff'])
    // Capturing, since at the window capturing listeners run first, even ones added later.
    const navigation = listen.mock.calls.filter(([type]) => /popstate|hashchange/.test(type))
    expect(navigation.map(([type, , options]) => [type, options])).toEqual([
      ['popstate', { capture: true }],
      ['hashchange', { capture: true }],
    ])
  })

  it("lets the application's renderer close a view as it shows it", async () => {
    browser(`${WALLET}#handoff=truncated`)
    const surface = { show: vi.fn((view: HandoffView) => view.close()), close: vi.fn() }
    const render = drawing(surface)
    await expect(
      ccdpClient(config, undefined, options(memoryStore(), { render })),
    ).resolves.toBeDefined()
    expect([surface.show.mock.calls[0][0].kind, surface.close.mock.calls.length]).toEqual([
      'unusable',
      1,
    ])
  })

  it('lets go of a closed dialog: a later link does not close it again', async () => {
    const { store, url } = await stored()
    const { location } = browser(url)
    const events = new EventTarget()
    vi.stubGlobal('addEventListener', events.addEventListener.bind(events))
    await ccdpClient(config, undefined, options(store))
    await shown(0, text.confirmTitle('Google'))
    press(0, text.close)
    location.hash = new URL((await stored(store)).url).hash
    events.dispatchEvent(new Event('hashchange'))
    await shown(1, text.confirmTitle('Google'))
    expect(dialogs.map((d) => d.closes)).toEqual([1, 0])
  })

  it('shows a link with the client whose creation started last, without waiting for older ones', async () => {
    const { store, url } = await stored()
    browser(url)
    const SLOW = 'https://slow.test'
    const slow = Promise.withResolvers<void>()
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      if (String(input).startsWith(SLOW)) await slow.promise
      return Response.json(
        String(input).endsWith(VERSIONS_PATH)
          ? { ccdpVersions: [CCDP_VERSION], platforms: bundledVersions }
          : config,
      )
    })
    // An older creation stalls; the newer client shows the link at once, and keeps it.
    const older = createCCDPClient({ oauthBridge: SLOW, ...options(memoryStore()) })
    await createCCDPClient({ oauthBridge: BRIDGE, ...options(store) })
    await shown(0, text.confirmTitle('Google'))
    slow.resolve()
    await older
    expect(dialogs.map((d) => d.closed)).toEqual([false])
  })

  it('hides a link it could not take from later listeners [REQ-HANDOFF-02]', async () => {
    const { url } = await stored()
    const { location, replaceState } = browser(WALLET)
    const events = new EventTarget()
    vi.stubGlobal('addEventListener', events.addEventListener.bind(events))
    await ccdpClient(config, undefined, options(memoryStore()))
    const analytics = vi.fn()
    events.addEventListener('hashchange', analytics)
    replaceState.mockImplementationOnce(() => {
      throw new DOMException('Too many calls', 'SecurityError')
    })
    location.hash = new URL(url).hash
    events.dispatchEvent(Object.assign(new Event('hashchange'), { newURL: url }))
    expect([analytics.mock.calls, location.hash]).toEqual([[], new URL(url).hash])
  })

  it('keeps a link whose clearing the browser refused for the next client', async () => {
    const { store, url } = await stored()
    const { replaceState } = browser(url)
    replaceState.mockImplementationOnce(() => {
      throw new DOMException('Too many calls', 'SecurityError')
    })
    await expect(createCCDPClient({ oauthBridge: BRIDGE, ...options(store) })).rejects.toThrow()
    await ccdpClient(config, undefined, options(store))
    await shown(0, text.confirmTitle('Google'))
  })

  it('shows a link with an older client when a newer creation fails', async () => {
    const { store, url } = await stored()
    const { location } = browser(WALLET)
    await ccdpClient(config, undefined, options(store))
    location.href = url
    vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new TypeError('offline'))
    const failing = createCCDPClient({ oauthBridge: BRIDGE, ...options(memoryStore()) })
    await expect(failing).rejects.toThrow()
    await shown(0, text.confirmTitle('Google'))
  })

  it('reads the records again for a client created after a failed creation [REQ-HANDOFF-08] [REQ-HANDOFF-10]', async () => {
    const { store, id, url } = await stored()
    browser(url)
    vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new TypeError('offline'))
    await expect(createCCDPClient({ oauthBridge: BRIDGE, ...options(store) })).rejects.toThrow()
    // The Request expired meanwhile.
    store.values.delete(storeKey(id, 'request'))
    await ccdpClient(config, undefined, options(store))
    await vi.waitFor(() => expect(last(0).text).toBe(text.linkExpired))
  })

  it("passes the page's diagnostics listener to the popup connection it creates", async () => {
    const { store, url } = await stored()
    browser(url)
    vi.spyOn(PopupWindow, 'open').mockReturnValue({ opened: true } as PopupWindow)
    const connect = vi
      .spyOn(PopupConnection, 'connect')
      .mockReturnValue(fakeConnection({ connectionId: CEREMONY_ID }) as never)
    const onDiagnostic = vi.fn()
    await ccdpClient(config, undefined, options(store, { onDiagnostic }))
    await shown(0, text.confirmTitle('Google'))
    press(0, text.start('Google'))
    await vi.waitFor(() =>
      expect(connect).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ onDiagnostic }),
      ),
    )
  })

  it('keeps a taken link for the next client when creation fails, and shows it once', async () => {
    const { store, url } = await stored()
    browser(url)
    vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new TypeError('offline'))
    await expect(createCCDPClient({ oauthBridge: BRIDGE, ...options(store) })).rejects.toThrow()
    expect(dialogs).toEqual([])
    await Promise.all([
      ccdpClient(config, undefined, options(store)),
      ccdpClient(config, undefined, options(store)),
    ])
    await shown(0, text.confirmTitle('Google'))
    expect(dialogs).toHaveLength(1)
  })

  it('offers the run where libID learned that popups fail, which may not repeat [REQ-HANDOFF-09]', async () => {
    const { store, url } = await stored()
    browser(url)
    popups(false)
    await ccdpClient(config, undefined, options(store))
    await shown(0, text.confirmTitle('Google'))
  })

  it('runs the popup itself where libID learned that popups fail, not another handoff [REQ-HANDOFF-09]', async () => {
    const { store, url } = await stored()
    browser(url)
    popups(false)
    // Still recorded as the run starts, as when the browser records itself again at once: the
    // run must not consult the record.
    const forget = vi.spyOn(PopupWindow, 'forget').mockImplementation(() => {})
    const open = vi.spyOn(PopupWindow, 'open').mockReturnValue({ opened: true } as PopupWindow)
    const conn = fakeConnection({ connectionId: CEREMONY_ID })
    vi.spyOn(PopupConnection, 'connect').mockReturnValue(conn as never)
    await ccdpClient(config, undefined, options(store))
    await shown(0, text.confirmTitle('Google'))
    const records = [...store.values.keys()]
    press(0, text.start('Google'))
    // The run's first navigation, to Prefetch, over the popup's own connection.
    await vi.waitFor(() => expect(conn.navigations).toHaveLength(1))
    expect([...store.values.keys()]).toEqual(records)
    // The record no longer withholds the window, which libID creates only once it is forgotten.
    expect(forget.mock.invocationCallOrder[0]).toBeLessThan(open.mock.invocationCallOrder[0])
  })

  it('starts again on the requesting page once Open loaded the link inside its app, which then copies [REQ-HANDOFF-05]', async () => {
    vi.stubGlobal('navigator', {
      userAgentData: { brands: [{ brand: 'Android WebView' }] },
    })
    // A page that routes by its fragment gets its route back.
    const from = `${WALLET}#/link`
    const wallet = await requested(memoryStore(), { ReactNativeWebView: {} }, OPENS, from)
    expect(last().actions.map((a) => a.label)).toEqual([text.open, text.cancel])
    press(0, text.open)
    // The app loads the link in a tab of its own, on the waiting page's storage, which the person
    // may have no way back to: the tab tries to close, and offers to start again there.
    const close = vi.fn()
    const entry = `libid-handoff:${wallet.id}`
    const before = saved.get(entry)
    const inside = browser(wallet.link, { ReactNativeWebView: {}, close }, { tab: true })
    await ccdpClient(config, undefined, options(wallet.store))
    await shown(1, text.unusableTitle)
    expect([last(1).text, last(1).actions.map((a) => a.label), close.mock.calls.length]).toEqual([
      text.requester,
      [text.restart, text.close],
      1,
    ])
    // The mark is a key of its own: it never rewrites the entry, which its requester may clear.
    expect(saved.get(entry)).toBe(before)
    press(1, text.restart)
    expect(inside.replaceState).toHaveBeenLastCalledWith(null, '', from)
    expect(inside.location.reload).toHaveBeenCalledOnce()
    // Where the person can return, the waiting page offers only the link from its next read.
    reshow(wallet.page.page)
    await vi.waitFor(() => expect(last(0).text).toBe(text.stayed))
    expect(last(0)).toMatchObject({ link: wallet.link, actions: [{ label: text.cancel }] })
    // Reloaded, the waiting page resumes that handoff and says the same.
    const resumed = await requested(wallet.store, { ReactNativeWebView: {} }, OPENS, from)
    const first = dialogs[resumed.index].contents.find((content) => content.link)
    expect([first?.link, first?.text]).toEqual([wallet.link, text.stayed])
    // A fresh handoff in this app, once that one has settled, offers no Open either.
    for (const key of [...saved.keys()]) if (key.startsWith('libid-handoff:')) saved.delete(key)
    const again = await requested(wallet.store, { ReactNativeWebView: {} }, OPENS)
    expect(again.link).not.toBe(wallet.link)
    expect(last(again.index).actions.map((a) => a.label)).toEqual([text.cancel])
  })

  it.each([
    ['on request where its engine tells the app', true],
    ['first where only a record tells it', false],
  ])(
    'runs a link pasted into its app %s, and once that run fails, recorded, offers the link again where told, or else starts again on the requesting page [REQ-HANDOFF-05] [REQ-HANDOFF-09]',
    async (_, told) => {
      // Told by its brand; or recorded only, as the helper takes a webview this engine doesn't tell.
      if (told) {
        vi.stubGlobal('navigator', {
          userAgentData: { brands: [{ brand: 'Android WebView' }] },
        })
      }
      const app = told ? { ReactNativeWebView: {} } : iosWebview
      const wallet = await requested(memoryStore(), app, OPENS)
      // No tap on Open: the person brought the link here, where popups may work after all.
      const close = vi.fn()
      browser(wallet.link, { ...app, close }, { tab: true })
      expect(PopupWindow.embedded).toBe(told)
      await ccdpClient(config, undefined, options(wallet.store))
      if (told) {
        // Its app's browser would strand a popup's tab: the link first, and the run on request.
        await shown(1, text.embeddedTitle)
        expect(last(1).text).toBe(text.mayEmbed)
        press(1, text.tryHere)
      }
      await shown(1, text.confirmTitle('Google'))
      expect([close.mock.calls.length, saved.has(`libid-handoff-stayed:${wallet.id}`)]).toEqual([
        0,
        false,
      ])
      vi.spyOn(PopupWindow, 'open').mockImplementation(() => {
        // No window came for the tap: libID records the browser again.
        popups(false)
        return { opened: false } as PopupWindow
      })
      press(1, text.start('Google'))
      if (told) {
        // Told as before, recorded or not: the link first again, the run still on request.
        await shown(1, text.embeddedTitle)
        expect([
          last(1).text,
          last(1).actions.map((a) => a.label),
          close.mock.calls.length,
          saved.has(`libid-handoff-stayed:${wallet.id}`),
        ]).toEqual([text.mayEmbed, expect.arrayContaining([text.tryHere]), 0, false])
        return
      }
      await shown(1, text.unusableTitle)
      expect([
        last(1).text,
        last(1).actions.map((a) => a.label),
        close.mock.calls.length,
        saved.has(`libid-handoff-stayed:${wallet.id}`),
        saved.has('libid-handoff-open-stays'),
      ]).toEqual([text.requester, [text.restart, text.close], 1, true, false])
    },
  )

  it('offers the link first again where its engine tells the app, once a run tried there fails unrecorded [REQ-HANDOFF-09]', async () => {
    vi.stubGlobal('navigator', {
      userAgentData: { brands: [{ brand: 'Android WebView' }] },
    })
    const wallet = await requested(memoryStore(), { ReactNativeWebView: {} })
    browser(wallet.link, { ReactNativeWebView: {} }, { tab: true })
    await ccdpClient(config, undefined, options(wallet.store))
    await shown(1, text.embeddedTitle)
    press(1, text.tryHere)
    await shown(1, text.confirmTitle('Google'))
    // Blocked, as where no activation tells a refusal: nothing is recorded, and the trial is spent
    // on it, so the engine tells the browser again; the link waits in this browser's storage.
    vi.spyOn(PopupWindow, 'open').mockImplementation(() => {
      popups(false)
      return { opened: false } as PopupWindow
    })
    press(1, text.start('Google'))
    await shown(1, text.embeddedTitle)
    expect(last(1)).toMatchObject({ text: text.mayEmbed, link: wallet.link })
    press(1, text.tryHere)
    await shown(1, text.confirmTitle('Google'))
    expect(last(1).status).toBe(text.blocked)
  })

  it('keeps the run on request where its engine tells the app, once one tried there finds no window [REQ-HANDOFF-09]', async () => {
    vi.stubGlobal('navigator', {
      userAgentData: { brands: [{ brand: 'Android WebView' }] },
    })
    const { store, url } = await stored()
    browser(url, {})
    await ccdpClient(config, undefined, options(store))
    await shown(0, text.embeddedTitle)
    press(0, text.tryHere)
    await shown(0, text.confirmTitle('Google'))
    // Nothing came for the tap, unrecorded, and the trial spent: the engine tells the browser again.
    vi.spyOn(PopupWindow, 'open').mockImplementation(() => {
      popups(false)
      return { opened: false } as PopupWindow
    })
    press(0, text.start('Google'))
    await vi.waitFor(() => expect(last().actions.map((a) => a.label)).toContain(text.tryHere))
    expect(last()).toMatchObject({ text: text.mayEmbed, link: url })
    press(0, text.tryHere)
    await shown(0, text.confirmTitle('Google'))
    expect(last().status).toBe(text.blocked)
  })

  it('only copies where Open loaded a link whose requesting page it cannot name', async () => {
    vi.stubGlobal('navigator', {
      userAgentData: { brands: [{ brand: 'Android WebView' }] },
    })
    const wallet = await requested(memoryStore(), { ReactNativeWebView: {} }, OPENS)
    press(0, text.open)
    const entry = `libid-handoff:${wallet.id}`
    const { from: _, ...nameless } = JSON.parse(saved.get(entry)!)
    saved.set(entry, JSON.stringify(nameless))
    browser(wallet.link, { ReactNativeWebView: {}, close: vi.fn() }, { tab: true })
    await ccdpClient(config, undefined, options(wallet.store))
    await shown(1, text.embeddedTitle)
    expect(last(1)).toMatchObject({ link: wallet.link, actions: [{ label: text.close }] })
  })

  it.each([
    [
      'cannot mark it',
      {},
      () =>
        vi.spyOn(storage, 'setItem').mockImplementation(() => {
          throw new DOMException('Full', 'QuotaExceededError')
        }),
    ],
    ['is framed, where nothing closes or could request', { top: {} }, () => {}],
  ])(
    'only copies where Open loaded the link inside its app but the page %s',
    async (_, extra, refuse) => {
      vi.stubGlobal('navigator', {
        userAgentData: { brands: [{ brand: 'Android WebView' }] },
      })
      const wallet = await requested(memoryStore(), { ReactNativeWebView: {} }, OPENS)
      press(0, text.open)
      const close = vi.fn()
      browser(wallet.link, { ReactNativeWebView: {}, close, ...extra }, { tab: true })
      refuse()
      await ccdpClient(config, undefined, options(wallet.store))
      await shown(1, text.embeddedTitle)
      expect([
        last(1).link,
        close.mock.calls.length,
        saved.has('libid-handoff-open-stays'),
        saved.has(`libid-handoff-stayed:${wallet.id}`),
      ]).toEqual([wallet.link, 0, false, false])
    },
  )

  it('marks nothing for an expired handoff whose link a long-open page in its app takes', async () => {
    vi.stubGlobal('navigator', {
      userAgentData: { brands: [{ brand: 'Android WebView' }] },
    })
    const wallet = await requested(memoryStore(), { ReactNativeWebView: {} }, OPENS)
    press(0, text.open)
    const close = vi.fn()
    const { location } = browser(WALLET, { ReactNativeWebView: {}, close }, { tab: true })
    const events = new EventTarget()
    vi.stubGlobal('addEventListener', events.addEventListener.bind(events))
    await ccdpClient(config, undefined, options(wallet.store))
    // The page outlives the handoff's hour, which its requester never settled.
    const entry = `libid-handoff:${wallet.id}`
    saved.set(entry, JSON.stringify({ ...JSON.parse(saved.get(entry)!), expires: Date.now() - 1 }))
    location.hash = new URL(wallet.link).hash
    events.dispatchEvent(new Event('popstate'))
    await shown(1, text.embeddedTitle)
    press(1, text.tryHere)
    await shown(1, text.confirmTitle('Google'))
    expect([
      close.mock.calls.length,
      saved.has('libid-handoff-open-stays'),
      saved.has(`libid-handoff-stayed:${wallet.id}`),
    ]).toEqual([0, false, false])
  })

  it.each([
    ['framed', { top: {} }, false],
    ['in a browser its engine tells embedded', {}, true],
  ])('offers the link when %s and the store does not answer', async (_, embedding, told) => {
    if (told) {
      vi.stubGlobal('navigator', { userAgentData: { brands: [{ brand: 'Android WebView' }] } })
    }
    const { store, url } = await stored()
    browser(url, embedding)
    store.get = vi.fn().mockRejectedValue(new Error('offline'))
    await ccdpClient(config, undefined, options(store))
    await shown(0, text.embeddedTitle)
    expect(last()).toMatchObject({ link: url, actions: [{ label: text.close }] })
  })

  it('offers only the link when framed', async () => {
    const { store, url } = await stored()
    browser(url, { top: {} })
    await ccdpClient(config, undefined, options(store))
    await shown(0, text.embeddedTitle)
    expect(last()).toMatchObject({ text: text.framed, link: url, actions: [{ label: text.close }] })
  })

  it('returns the run result once, and the requester accepts it as its own', async () => {
    const wallet = await requested()
    const { link, connections, index } = await systemBrowser(wallet)
    // A second tab of the same link, opened before the first finishes.
    const other = dialogs.length
    systemPage()
    void receiveHandoff(await lent(wallet.store, connections), link)
    await shown(other, text.confirmTitle('Google'))
    press(index, text.start('Google'))
    const [c] = connections
    reachProving(c)
    await vi.waitFor(() =>
      expect(last(index)).toMatchObject({ busy: true, status: messages.proofPreparation }),
    )
    c.receive({ type: 'identity-proof', identity, proof: proof(authorized(c)) })
    await shown(index, text.doneTitle)
    expect(last(index).text).toBe(text.done)
    expect(c.ended).toBe(true)
    const first = wallet.store.values.get(storeKey(wallet.id, 'result'))

    reshow(wallet.page.page)
    await shown(wallet.index, text.checkTitle)
    press(wallet.index, text.continue)
    await expect(wallet.result).resolves.toMatchObject({ status: 'accepted', identity })

    // The second tab's run cannot replace the first Result.
    press(other, text.start('Google'))
    const second = connections[1]
    reachProving(second)
    second.receive({ type: 'identity-proof', identity, proof: proof(authorized(second)) })
    await vi.waitFor(() => expect(last(other).text).toBe(text.used))
    expect(wallet.store.values.get(storeKey(wallet.id, 'result'))).toBe(first)

    // Opened again later, the link runs again; only its write is refused.
    const again = dialogs.length
    void receiveHandoff(await lent(wallet.store, connections), link)
    await shown(again, text.confirmTitle('Google'))
    expect(connections).toHaveLength(2)
  })

  it("gives the page the system browser's run events and popup diagnostics", async () => {
    const wallet = await requested()
    systemPage()
    vi.spyOn(PopupWindow, 'open').mockReturnValue({ opened: true } as PopupWindow)
    const connections: FakeConnection[] = []
    const client = await lent(wallet.store, connections)
    const events: string[] = []
    const onDiagnostic = vi.fn()
    client.options = {
      ...client.options,
      onEvent: (event) => {
        events.push('event' in event ? `${event.event} ${event.status}` : event.status)
        throw new Error('A failing listener changes nothing')
      },
      onDiagnostic,
    }
    const connect = client.connect
    const given: unknown[] = []
    client.connect = (popup, options) => {
      given.push(options)
      return connect(popup, options)
    }
    const index = dialogs.length
    void receiveHandoff(client, { id: wallet.id, secret: wallet.secret, url: wallet.link })
    await shown(index, text.confirmTitle('Google'))
    press(index, text.start('Google'))
    const [c] = connections
    reachProving(c)
    c.receive({ type: 'identity-proof', identity, proof: proof(authorized(c)) })
    await shown(index, text.doneTitle)
    expect(given).toEqual([{ onDiagnostic }])
    // Every event, the run's end included, despite the listener throwing.
    expect(events).toContain('authorization active')
    expect(events.at(-1)).toMatch(/ completed$/)
  })

  it('starts no run once a diagnostics listener closes the handoff as its connection opens', async () => {
    const wallet = await requested()
    systemPage()
    vi.spyOn(PopupWindow, 'open').mockReturnValue({ opened: true } as PopupWindow)
    const connections: FakeConnection[] = []
    const client = await lent(wallet.store, connections)
    const index = dialogs.length
    client.options = { ...client.options, onDiagnostic: () => dialogs[index].dismiss() }
    const connect = client.connect
    // As a popup connection reports its window before it returns.
    client.connect = (popup, options) => {
      const c = connect(popup, options)
      options?.onDiagnostic?.({ code: 'window-opened', timestamp: 0 } as never)
      return c
    }
    const run = vi.spyOn(client, 'run')
    void receiveHandoff(client, { id: wallet.id, secret: wallet.secret, url: wallet.link })
    await shown(index, text.confirmTitle('Google'))
    press(index, text.start('Google'))
    await vi.waitFor(() => expect(connections[0].ended).toBe(true))
    expect(run).not.toHaveBeenCalled()
  })

  it.each([
    ['Close', (index: number) => dialogs[index].dismiss()],
    ['Cancel', (index: number) => press(index, text.cancel)],
  ])(
    'closes once when a diagnostics listener closes the handoff as %s closes its connection',
    async (_, leave) => {
      const wallet = await requested()
      systemPage()
      vi.spyOn(PopupWindow, 'open').mockReturnValue({ opened: true } as PopupWindow)
      const connections: FakeConnection[] = []
      const client = await lent(wallet.store, connections)
      const index = dialogs.length
      client.options = { ...client.options, onDiagnostic: () => dialogs[index].dismiss() }
      let closes = 0
      const connect = client.connect
      // As a popup connection closed before its window navigated reports so as it closes.
      client.connect = (popup, options) => {
        const c = connect(popup, options)
        const close = c.close.bind(c)
        c.close = () => {
          closes++
          options?.onDiagnostic?.({ code: 'window-uncommitted', timestamp: 0 } as never)
          return close()
        }
        return c
      }
      void receiveHandoff(client, { id: wallet.id, secret: wallet.secret, url: wallet.link })
      await shown(index, text.confirmTitle('Google'))
      press(index, text.start('Google'))
      await vi.waitFor(() => expect(last(index).busy).toBe(true))
      leave(index)
      expect([closes, dialogs[index].closed]).toEqual([1, true])
    },
  )

  it('ends a run on Cancel or Escape, and keeps the tapped anchor until its tap ends', async () => {
    const wallet = await requested()
    const { connections, index } = await systemBrowser(wallet)
    const views = dialogs[index].contents.length
    press(index, text.start('Google'))
    // A second tap before the view changes starts nothing.
    press(index, text.start('Google'))
    expect(connections).toHaveLength(1)
    // A blocked popup opens from the anchor's own activation, so the view changes after it.
    expect(dialogs[index].contents).toHaveLength(views)
    await vi.waitFor(() => expect(last(index).busy).toBe(true))
    press(index, text.cancel)
    expect(connections[0].ended).toBe(true)
    await vi.waitFor(() => expect(last(index).actions[0].label).toBe(text.tryAgain))
    press(index, text.tryAgain)
    await vi.waitFor(() => expect(last(index).busy).toBe(true))
    const reads = wallet.store.get.mock.calls.length
    dialogs[index].dismiss()
    expect([connections[1].ended, dialogs[index].closed]).toEqual([true, true])
    expect(wallet.store.values.size).toBe(1)
    // Nothing follows once the person left: no read before another run.
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(wallet.store.get).toHaveBeenCalledTimes(reads)
  })

  it("draws through the application's renderer; starts only from the person's unhurried tap", async () => {
    const wallet = await requested()
    const page = systemPage()
    const opened = vi.spyOn(PopupWindow, 'open').mockReturnValue({ opened: true } as PopupWindow)
    const connections: FakeConnection[] = []
    const views: HandoffView[] = []
    // An activation replayed while a view draws, though long after the one before.
    const replay = (view: HandoffView) => view.kind === 'ready' && view.start(tap(2_000))
    const surface = {
      show: vi.fn((view: HandoffView) => {
        views.push(view)
        replay(view)
      }),
      close: vi.fn(),
    }
    const client = await lent(wallet.store, connections)
    client.options = { ...client.options, render: drawing(surface) }
    const events = new EventTarget()
    vi.stubGlobal('addEventListener', events.addEventListener.bind(events))
    vi.stubGlobal('removeEventListener', events.removeEventListener.bind(events))
    const clock = vi.spyOn(performance, 'now').mockReturnValue(1_000)
    // A failure here leaves no run for the next test.
    onTestFinished(
      receiveHandoff(client, { id: wallet.id, secret: wallet.secret, url: wallet.link }),
    )
    await vi.waitFor(() => expect(views.at(-1)?.kind).toBe('ready'))
    const ready = views.at(-1) as Extract<HandoffView, { kind: 'ready' }>
    expect(views.map((view) => view.kind)).toEqual(['loading', 'ready'])
    expect(ready).toMatchObject({
      platform: 'google',
      description: describeOperation(domain, data),
    })
    // Scripted, too soon after the view, or too soon after the window or page shows again.
    ready.start(tap(2_000, false))
    // Trusted, but an event scripts cause, or one in another window, with its own clock.
    ready.start(Object.assign(tap(2_600), { type: 'abort' }))
    ready.start(Object.assign(tap(2_600), { view: {} }))
    ready.start(tap(1_400))
    clock.mockReturnValue(1_600)
    events.dispatchEvent(new Event('focus'))
    ready.start(tap(2_000))
    clock.mockReturnValue(2_000)
    page.dispatchEvent(new Event('visibilitychange'))
    ready.start(tap(2_400))
    expect(opened).not.toHaveBeenCalled()
    ready.start(tap(2_600))
    expect(opened).toHaveBeenCalledTimes(1)
    await vi.waitFor(() => expect(views.at(-1)?.kind).toBe('running'))
    // A replaced view does nothing, a tap on its anchor included; the current one closes, ending
    // the run, and nothing follows.
    const stale = tap(2_600)
    ready.start(stale)
    ready.close()
    expect([
      vi.mocked(stale.preventDefault).mock.calls.length,
      surface.close.mock.calls.length,
    ]).toEqual([1, 0])
    const shows = views.length
    views.at(-1)!.close()
    expect([surface.close.mock.calls.length, connections[0].ended]).toEqual([1, true])
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(views).toHaveLength(shows)
  })

  it.each([
    ['a click', 'click', false, true],
    ['a click the renderer cancelled', 'click', true, false],
    ['a key press', 'keydown', false, false],
  ] as const)(
    'opens the popup through the tapped anchor only on a click it may follow: %s',
    async (_, type, defaultPrevented, through) => {
      const { index } = await systemBrowser(await requested())
      class Anchor {}
      vi.stubGlobal('HTMLAnchorElement', Anchor)
      const fromAnchor = vi.spyOn(PopupWindow, 'fromAnchor').mockReturnValue({} as PopupWindow)
      const event = Object.assign(tap(), { type, defaultPrevented, currentTarget: new Anchor() })
      action(index, text.start('Google')).run(event)
      expect([fromAnchor.mock.calls, vi.mocked(PopupWindow.open).mock.calls]).toEqual(
        through ? [[[event, 'width=480,height=720']], []] : [[], [['width=480,height=720', event]]],
      )
      // A popup of its own leaves this page where it is.
      expect(event.preventDefault).toHaveBeenCalledTimes(through ? 0 : 1)
    },
  )

  it('reports a popup blocked where no activation can be read, and no anchor opens, starting once per view', async () => {
    const { index, connections } = await systemBrowser(await requested())
    const opened = vi.mocked(PopupWindow.open).mockReturnValue({ opened: false } as PopupWindow)
    const start = action(index, text.start('Google'))
    // The second tap comes before the view the first one left is drawn.
    start.run(tap())
    start.run(tap())
    expect(opened).toHaveBeenCalledOnce()
    await vi.waitFor(() => expect(last(index).status).toBe(text.blocked))
    expect(connections).toHaveLength(0)
  })

  it('sends the link elsewhere once a run finds popups failing here too [REQ-HANDOFF-09]', async () => {
    const wallet = await requested()
    const { index, connections } = await systemBrowser(wallet)
    // Another app's webview, with storage of its own, where the link's handoff is not pending.
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {} })
    vi.mocked(PopupWindow.open).mockImplementation(() => {
      // No window came for the tap: libID records the browser as it opens.
      popups(false)
      return { opened: false } as PopupWindow
    })
    press(index, text.start('Google'))
    await shown(index, text.embeddedTitle)
    expect(last(index)).toMatchObject({ link: wallet.link, actions: [{ label: text.close }] })
    expect(connections).toHaveLength(0)
  })

  it('offers its run again when it fails otherwise, though another tab recorded the browser [REQ-HANDOFF-09]', async () => {
    const wallet = await requested()
    const { connections, index } = await systemBrowser(wallet)
    // Another app's webview, with storage of its own, where the link's handoff is not pending.
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {} })
    press(index, text.start('Google'))
    await vi.waitFor(() => expect(connections).toHaveLength(1))
    // Another tab of this origin recorded the browser as this run's window was closed.
    popups(false)
    connections[0].end({ outcome: 'failed', code: 'popup-unavailable' })
    await vi.waitFor(() => expect(action(index, text.tryAgain)).toBeDefined())
    // Its own window failing as libID records it sends the link elsewhere.
    press(index, text.tryAgain)
    await vi.waitFor(() => expect(connections).toHaveLength(2))
    popups(false)
    connections[1].end({ outcome: 'failed', code: 'popup-unsupported' })
    await shown(index, text.embeddedTitle)
    expect(last(index)).toMatchObject({ link: wallet.link, actions: [{ label: text.close }] })
  })

  it('hands off from the creation after libID learned that popups fail here [REQ-HANDOFF-04]', async () => {
    browser(WALLET, {})
    const store = memoryStore()
    const client = await ccdpClient(config, undefined, options(store))
    const connection = () => fakeConnection({ connectionId: crypto.randomUUID() })
    // Popups work here, as far as libID knows: the ceremony runs over its connection.
    client.new(connection(), 'google', testnet, domain, data)
    expect([dialogs.length, store.values.size]).toEqual([0, 0])
    // That run's popup failed, and libID recorded the browser.
    popups(false)
    client
      .new(connection(), 'google', testnet, domain, data)
      .proveUserIdentity()
      .catch(() => {})
    await vi.waitFor(() => expect(last(0).link).toMatch(/#handoff=/))
  })

  it('counts the pause from when the renderer draws the view [REQ-HANDOFF-10]', async () => {
    const wallet = await requested()
    systemPage()
    const opened = vi.spyOn(PopupWindow, 'open').mockReturnValue({ opened: true } as PopupWindow)
    const views: HandoffView[] = []
    const draws: PromiseWithResolvers<void>[] = []
    // A thenable, as a promise from another realm is to this one.
    const show = (view: HandoffView) => {
      views.push(view)
      draws.push(Promise.withResolvers<void>())
      const { promise } = draws.at(-1)!
      // biome-ignore lint/suspicious/noThenProperty: it stands in for another realm's promise.
      return { then: promise.then.bind(promise) }
    }
    const client = await lent(wallet.store, [])
    client.options = { ...client.options, render: drawing({ show, close() {} }) }
    const clock = vi.spyOn(performance, 'now').mockReturnValue(1_000)
    onTestFinished(
      receiveHandoff(client, { id: wallet.id, secret: wallet.secret, url: wallet.link }),
    )
    await vi.waitFor(() => expect(views.at(-1)?.kind).toBe('ready'))
    const ready = views.at(-1) as Extract<HandoffView, { kind: 'ready' }>
    // Not drawn yet, however long ago it was handed over; then not too soon after it is.
    ready.start(tap(9_000))
    clock.mockReturnValue(4_000)
    draws.at(-1)!.resolve()
    await new Promise((resolve) => setTimeout(resolve, 0))
    ready.start(tap(4_400))
    expect(opened).not.toHaveBeenCalled()
    ready.start(tap(4_600))
    expect(opened).toHaveBeenCalledOnce()
  })

  it('counts the pause from when a renderer that draws as it is called returns', async () => {
    const wallet = await requested()
    systemPage()
    const opened = vi.spyOn(PopupWindow, 'open').mockReturnValue({ opened: true } as PopupWindow)
    let now = 1_000
    vi.spyOn(performance, 'now').mockImplementation(() => now)
    const views: HandoffView[] = []
    // Each view takes 600 ms to draw.
    const show = (view: HandoffView) => {
      views.push(view)
      now += 600
    }
    const client = await lent(wallet.store, [])
    client.options = { ...client.options, render: drawing({ show, close() {} }) }
    onTestFinished(
      receiveHandoff(client, { id: wallet.id, secret: wallet.secret, url: wallet.link }),
    )
    await vi.waitFor(() => expect(views.at(-1)?.kind).toBe('ready'))
    const ready = views.at(-1) as Extract<HandoffView, { kind: 'ready' }>
    ready.start(tap(now + 400))
    expect(opened).not.toHaveBeenCalled()
    ready.start(tap(now + 600))
    expect(opened).toHaveBeenCalledOnce()
  })

  it('shows sending while the Result is sealed, and sends nothing once the person left', async () => {
    const wallet = await requested()
    const { connections, index } = await systemBrowser(wallet)
    press(index, text.start('Google'))
    const [c] = connections
    reachProving(c)
    await vi.waitFor(() => expect(last(index).busy).toBe(true))
    const keys = await newReplyKeys()
    const sealing = Promise.withResolvers<CryptoKeyPair>()
    const generate = vi.spyOn(crypto.subtle, 'generateKey').mockReturnValueOnce(sealing.promise)
    c.receive({ type: 'identity-proof', identity, proof: proof(authorized(c)) })
    await vi.waitFor(() => expect(generate).toHaveBeenCalled())
    // The run is over: no Cancel that would no longer stop it.
    expect(last(index)).toMatchObject({ status: text.sending, actions: [{ label: text.close }] })
    dialogs[index].dismiss()
    sealing.resolve(keys)
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(wallet.store.put).toHaveBeenCalledOnce()
  })

  it('sends nothing when the renderer closes as it draws the sending view', async () => {
    const wallet = await requested()
    systemPage()
    vi.spyOn(PopupWindow, 'open').mockReturnValue({ opened: true } as PopupWindow)
    const connections: FakeConnection[] = []
    const views: HandoffView[] = []
    // As when its host component unmounts.
    const show = (view: HandoffView) => {
      views.push(view)
      if (view.kind === 'sending') view.close()
    }
    const client = await lent(wallet.store, connections)
    client.options = { ...client.options, render: drawing({ show, close() {} }) }
    onTestFinished(
      receiveHandoff(client, { id: wallet.id, secret: wallet.secret, url: wallet.link }),
    )
    await vi.waitFor(() => expect(views.at(-1)?.kind).toBe('ready'))
    ;(views.at(-1) as Extract<HandoffView, { kind: 'ready' }>).start(tap())
    // Drawn once the tap's activation ends, as before any result could come.
    await vi.waitFor(() => expect(views.at(-1)?.kind).toBe('running'))
    const [c] = connections
    reachProving(c)
    c.receive({ type: 'identity-proof', identity, proof: proof(authorized(c)) })
    await vi.waitFor(() => expect(views.at(-1)?.kind).toBe('sending'))
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(wallet.store.put).toHaveBeenCalledOnce()
  })

  it('lets the person try again when the store does not answer, keeping the proof', async () => {
    const wallet = await requested()
    const store = {
      get: vi.fn((key: string) => wallet.store.get(key)),
      put: vi.fn((key: string, value: string) => wallet.store.put(key, value)),
    }
    store.get.mockRejectedValueOnce(new Error('offline'))
    const link: Link = { id: wallet.id, secret: wallet.secret, url: wallet.link }
    systemPage()
    vi.spyOn(PopupWindow, 'open').mockReturnValue({ opened: true } as PopupWindow)
    const connections: FakeConnection[] = []
    const first = dialogs.length
    void receiveHandoff(await lent(store, connections), link)
    await shown(first, text.unreachableTitle)
    expect(last(first).text).toBe(text.unreachable)
    press(first, text.tryAgain)
    // The same dialog loads again.
    const index = first
    await shown(index, text.confirmTitle('Google'))
    expect(dialogs).toHaveLength(first + 1)
    store.put.mockRejectedValueOnce(new Error('offline'))
    store.get.mockRejectedValueOnce(new Error('offline'))
    press(index, text.start('Google'))
    const [c] = connections
    reachProving(c)
    c.receive({ type: 'identity-proof', identity, proof: proof(authorized(c)) })
    await shown(index, text.unreachableTitle)
    expect(last(index).text).toBe(text.unsent)
    // This write lands but its answer is lost: the stored Result is this one.
    store.put.mockImplementationOnce(async (key, value) => {
      await wallet.store.put(key, value)
      throw new Error('offline')
    })
    press(index, text.tryAgain)
    // While the write runs, nothing offers a second one; Close leaves it.
    expect(last(index)).toMatchObject({ status: text.sending, actions: [{ label: text.close }] })
    await shown(index, text.doneTitle)
    reshow(wallet.page.page)
    await shown(wallet.index, text.checkTitle)
  })

  it('offers a run again after a failure, whose write a Result another tab sent refuses', async () => {
    const wallet = await requested()
    const { connections, index } = await systemBrowser(wallet)
    press(index, text.start('Google'))
    await wallet.store.put(storeKey(wallet.id, 'result'), 'from another tab')
    connections[0].receive({ type: 'ceremony-failed', event: 'identity-fetch', message: 'Failed' })
    await vi.waitFor(() => expect(last(index).status).toBe('Failed'))
    press(index, text.tryAgain)
    reachProving(connections[1])
    connections[1].receive({ type: 'user-denied' })
    await vi.waitFor(() => expect(last(index).text).toBe(text.used))
    expect(wallet.store.values.get(storeKey(wallet.id, 'result'))).toBe('from another tab')
  })

  it('stores a denial, and nothing for a failed run', async () => {
    const wallet = await requested()
    const { connections, index } = await systemBrowser(wallet)
    press(index, text.start('Google'))
    connections[0].receive({ type: 'ceremony-failed', event: 'identity-fetch', message: 'Failed' })
    await vi.waitFor(() => expect(last(index).status).toBe('Failed'))
    expect(wallet.store.values.size).toBe(1)
    press(index, text.tryAgain)
    reachProving(connections[1])
    connections[1].receive({ type: 'user-denied' })
    await vi.waitFor(() => expect(last(index).text).toBe(text.declined))
    reshow(wallet.page.page)
    await expect(wallet.result).resolves.toEqual({ status: 'denied' })
  })
})

describe('Edges', () => {
  it('reject malformed bytes and values that are not records [TEST-HANDOFF-01]', async () => {
    for (const value of [{ $bytes: 1 }, { $bytes: 'AA', extra: 1 }, { $bytes: '*' }])
      expect(() => decodeValue(value)).toThrow('Invalid handoff bytes')
    const keys = await newReplyKeys()
    await expect(open(newSecret(), CEREMONY_ID, 'request', 42 as never)).rejects.toThrow(
      'Invalid handoff record',
    )
    await expect(openWith(keys.privateKey, CEREMONY_ID, 42 as never)).rejects.toThrow(
      'Invalid handoff record',
    )
    expect(() => resultRecord({ version: 1, status: 'accepted' })).toThrow('Invalid handoff result')
  })

  it('refuses an oversized Request, a page it cannot link, and a failed store', async () => {
    const big = memoryStore()
    browser(WALLET, iosWebview)
    const client = await ccdpClient(config, undefined, options(big))
    const conn = () => fakeConnection({ connectionId: CEREMONY_ID })
    const large = client.new(conn(), 'google', testnet, domain, new Uint8Array(100_000))
    await expect(large.proveUserIdentity()).rejects.toMatchObject({
      event: 'handoff',
      message: 'Handoff request is too large',
    })
    expect(big.values.size).toBe(0)

    const failing = memoryStore()
    failing.put.mockRejectedValueOnce(new Error('Store unavailable'))
    const other = await ccdpClient(config, undefined, options(failing))
    await expect(
      other.new(conn(), 'google', testnet, domain, data).proveUserIdentity(),
    ).rejects.toMatchObject({ event: 'handoff', message: 'Store unavailable' })

    browser('http://app.test/wallet', iosWebview)
    const plain = await ccdpClient(config, undefined, options(memoryStore()))
    expect(() => plain.new(conn(), 'google', testnet, domain, data)).toThrow('Invalid handoff page')
  })

  it('ends a handoff whose signal aborts as Cancel does, and starts none for an aborted or invalid one', async () => {
    browser(WALLET, iosWebview)
    const client = await ccdpClient(config, undefined, options(memoryStore()))
    const conn = () => fakeConnection({ connectionId: CEREMONY_ID })
    const ceremony = () => client.new(conn(), 'google', testnet, domain, data)
    // Anything else is refused before it starts.
    const first = ceremony()
    const events: CeremonyEvent[] = []
    first.onEvent((event) => events.push(event))
    await expect(first.proveUserIdentity(new AbortController() as never)).rejects.toThrow(TypeError)
    await expect(first.proveUserIdentity(AbortSignal.abort())).rejects.toMatchObject({
      status: 'closed',
    })
    expect([dialogs, events.map((event) => event.status)]).toEqual([[], ['closed']])
    // Aborted as the handoff before it closes: nothing shows or is stored.
    const unmounted = new AbortController()
    const views: (string | null)[] = []
    const render = (view: HandoffView | null) => {
      views.push(view?.kind ?? null)
      if (view === null) unmounted.abort()
    }
    const rendering = await ccdpClient(config, undefined, options(memoryStore(), { render }))
    const replaced = () => rendering.new(conn(), 'google', testnet, domain, data)
    const before = replaced().proveUserIdentity()
    await expect(replaced().proveUserIdentity(unmounted.signal)).rejects.toMatchObject({
      status: 'closed',
    })
    await expect(before).rejects.toMatchObject({ status: 'closed' })
    expect([views, saved.size]).toEqual([['preparing', null, null], 0])
    const abort = new AbortController()
    const result = ceremony().proveUserIdentity(abort.signal)
    await vi.waitFor(() => expect(last(0).link).toMatch(/#handoff=/))
    abort.abort('Left the page')
    await expect(result).rejects.toMatchObject({ status: 'closed', cause: 'Left the page' })
    expect([dialogs[0].closed, saved.size]).toEqual([true, 0])
  })

  it('hands off without storage, losing only the resume [REQ-HANDOFF-06]', async () => {
    browser(WALLET, iosWebview)
    const denied = () => {
      throw new DOMException('Storage is disabled', 'SecurityError')
    }
    vi.stubGlobal('localStorage', {
      get length() {
        return denied()
      },
      key: denied,
      getItem: denied,
      setItem: denied,
      removeItem: denied,
    })
    const client = await ccdpClient(config, undefined, options(memoryStore()))
    const conn = fakeConnection({ connectionId: CEREMONY_ID })
    client
      .new(conn, 'google', testnet, domain, data)
      .proveUserIdentity()
      .catch(() => {})
    await vi.waitFor(() => expect(last(0).link).toMatch(/#handoff=/))
  })

  it('snapshots its inputs, and shows the link only once the Request is stored', async () => {
    const store = memoryStore()
    const put = Promise.withResolvers<void>()
    store.put.mockImplementationOnce(async (key, value) => {
      await put.promise
      store.values.set(key, value)
    })
    browser(WALLET, iosWebview)
    const client = await ccdpClient(config, undefined, options(store))
    // A Buffer, whose `slice` is a view of the caller's bytes.
    const bytes = Buffer.from(data)
    const conn = fakeConnection({ connectionId: CEREMONY_ID })
    const ceremony = client.new(conn, 'google', testnet, domain, bytes)
    bytes[0] = 9
    const delivered = ceremony.proveUserIdentity()
    await vi.waitFor(() => expect(store.put).toHaveBeenCalledOnce())
    expect(dialogs[0].contents.some((content) => content.link)).toBe(false)
    put.resolve()
    await vi.waitFor(() => expect(last().link).toMatch(/#handoff=/))
    const { id, secret } = linkParts(last().link!)
    const value = store.values.get(storeKey(id, 'request'))!
    expect(requestRecord(await open(secret, id, 'request', value)).transactionData).toEqual(data)
    press(0, text.cancel)
    await expect(delivered).rejects.toMatchObject({ status: 'closed' })
  })

  it('leaves nothing to resume when cancelled while storing', async () => {
    const store = memoryStore()
    const put = Promise.withResolvers<void>()
    store.put.mockImplementationOnce(() => put.promise)
    browser(WALLET, iosWebview)
    const client = await ccdpClient(config, undefined, options(store))
    const conn = fakeConnection({ connectionId: CEREMONY_ID })
    const delivered = client.new(conn, 'google', testnet, domain, data).proveUserIdentity()
    await vi.waitFor(() => expect(store.put).toHaveBeenCalledOnce())
    press(0, text.cancel)
    await expect(delivered).rejects.toMatchObject({ status: 'closed' })
    put.resolve()
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(saved.size).toBe(0)
  })

  it('leaves nothing to resume when cancelled while resuming', async () => {
    const { store } = await requested()
    expect(saved.size).toBe(1)
    // The page reloads; the person taps again and cancels before the saved key is ready.
    browser(WALLET, iosWebview)
    const client = await ccdpClient(config, undefined, options(store))
    const importing = Promise.withResolvers<CryptoKey>()
    const importKey = vi.spyOn(crypto.subtle, 'importKey').mockReturnValueOnce(importing.promise)
    const conn = fakeConnection({ connectionId: CEREMONY_ID })
    const delivered = client.new(conn, 'google', testnet, domain, data).proveUserIdentity()
    await vi.waitFor(() => expect(importKey).toHaveBeenCalled())
    press(1, text.cancel)
    await expect(delivered).rejects.toMatchObject({ status: 'closed' })
    expect(saved.size).toBe(0)
    // A key that then fails to import starts no fresh handoff.
    importing.reject(new Error('Unusable key'))
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(store.put).toHaveBeenCalledOnce()
  })

  it('leaves nothing to resume when cancelled while waiting for its lock [REQ-HANDOFF-06]', async () => {
    const { store } = await requested()
    browser(WALLET, iosWebview)
    const client = await ccdpClient(config, undefined, options(store))
    const lock = Promise.withResolvers<void>()
    locking.until = lock.promise
    const conn = fakeConnection({ connectionId: CEREMONY_ID })
    const delivered = client.new(conn, 'google', testnet, domain, data).proveUserIdentity()
    await vi.waitFor(() => expect(dialogs).toHaveLength(2))
    press(1, text.cancel)
    await expect(delivered).rejects.toMatchObject({ status: 'closed' })
    lock.resolve()
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect([saved.size, store.put.mock.calls.length]).toEqual([0, 1])
  })

  it('leaves nothing to resume when cancelled as its new handoff is kept [REQ-HANDOFF-06]', async () => {
    browser(WALLET, iosWebview)
    const client = await ccdpClient(config, undefined, options(memoryStore()))
    // The person cancels just as the pending handoff is written.
    vi.spyOn(storage, 'setItem').mockImplementation((key, value) => {
      saved.set(key, value)
      press(0, text.cancel)
    })
    const conn = fakeConnection({ connectionId: CEREMONY_ID })
    const delivered = client.new(conn, 'google', testnet, domain, data).proveUserIdentity()
    await expect(delivered).rejects.toMatchObject({ status: 'closed' })
    expect(saved.size).toBe(0)
  })

  it('leaves nothing to resume when cancelled as its new handoff gets its lock [REQ-HANDOFF-06]', async () => {
    browser(WALLET, iosWebview)
    const store = memoryStore()
    const client = await ccdpClient(config, undefined, options(store))
    const lock = Promise.withResolvers<void>()
    locking.until = lock.promise
    const conn = fakeConnection({ connectionId: CEREMONY_ID })
    const delivered = client.new(conn, 'google', testnet, domain, data).proveUserIdentity()
    await vi.waitFor(() => expect(store.put).toHaveBeenCalledOnce())
    await new Promise((resolve) => setTimeout(resolve, 10))
    lock.resolve()
    press(0, text.cancel)
    await expect(delivered).rejects.toMatchObject({ status: 'closed' })
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(saved.size).toBe(0)
  })

  it('resumes only what is still pending as its run starts [REQ-HANDOFF-06]', async () => {
    const first = await requested()
    const conn = () => fakeConnection({ connectionId: CEREMONY_ID })
    const client = await ccdpClient(config, undefined, options(first.store))
    // Created while the first is pending, run once it was cancelled.
    const later = client.new(conn(), 'google', testnet, domain, data)
    press(0, text.cancel)
    await expect(first.result).rejects.toMatchObject({ status: 'closed' })
    const running = later.proveUserIdentity()
    running.catch(() => {})
    await vi.waitFor(() => expect(last(1).link).toMatch(/#handoff=/))
    expect(last(1).link).not.toBe(first.link)
    // One that settles while a run waits for its lock is not resumed either.
    const lock = Promise.withResolvers<void>()
    locking.until = lock.promise
    const third = client.new(conn(), 'google', testnet, domain, data).proveUserIdentity()
    third.catch(() => {})
    await vi.waitFor(() => expect(dialogs).toHaveLength(3))
    press(1, text.cancel)
    await expect(running).rejects.toMatchObject({ status: 'closed' })
    await vi.waitFor(() => expect(held.size).toBe(0))
    lock.resolve()
    await vi.waitFor(() => expect(last(2).link).toMatch(/#handoff=/))
    expect(last(2).link).not.toBe(last(1).link)
  })

  it('resumes only a pending handoff no open tab runs [REQ-HANDOFF-06]', async () => {
    const first = await requested()
    const conn = () => fakeConnection({ connectionId: CEREMONY_ID })
    // Another tab with the same inputs starts its own, and its Cancel leaves the first one's.
    browser(WALLET, iosWebview, { tab: true })
    const client = await ccdpClient(config, undefined, options(first.store))
    const other = client.new(conn(), 'google', testnet, domain, data).proveUserIdentity()
    other.catch(() => {})
    await vi.waitFor(() => expect(last(1).link).toMatch(/#handoff=/))
    expect(last(1).link).not.toBe(first.link)
    press(1, text.cancel)
    await expect(other).rejects.toMatchObject({ status: 'closed' })
    expect(pendings().map((entry) => entry.url)).toEqual([first.link])
    // Once the first tab reloads, its handoff resumes there.
    browser(WALLET, iosWebview)
    const reloaded = await ccdpClient(config, undefined, options(first.store))
    reloaded
      .new(conn(), 'google', testnet, domain, data)
      .proveUserIdentity()
      .catch(() => {})
    await vi.waitFor(() => expect(last(2).link).toBe(first.link))
  })

  it('drops a pending entry that does not parse, and resumes the others [REQ-HANDOFF-06]', async () => {
    const first = await requested()
    saved.set('libid-handoff:bad', '{')
    saved.set('libid-handoff:odd', JSON.stringify({ url: 'no url', expires: Date.now() + 1_000 }))
    browser(WALLET, iosWebview)
    const client = await ccdpClient(config, undefined, options(first.store))
    const conn = fakeConnection({ connectionId: CEREMONY_ID })
    client
      .new(conn, 'google', testnet, domain, data)
      .proveUserIdentity()
      .catch(() => {})
    await vi.waitFor(() => expect(last(1).link).toBe(first.link))
    expect([...saved.keys()]).toEqual([`libid-handoff:${first.id}`])
  })

  it('reads a Result written as its Request expires [REQ-HANDOFF-06]', async () => {
    const { store, id, request, page } = await requested()
    const sealed = await result(request.replyKey, id)
    // The Handoff Document writes as the store discards the Request.
    store.get.mockImplementation(async (key: string) => {
      if (key === storeKey(id, 'request')) {
        store.values.delete(key)
        store.values.set(storeKey(id, 'result'), sealed)
        return null
      }
      return store.values.get(key) ?? null
    })
    reshow(page.page)
    await shown(0, text.checkTitle)
  })

  it('concludes expiry only from two answered reads [REQ-HANDOFF-06]', async () => {
    const { store, id, request, page } = await requested()
    const sealed = await result(request.replyKey, id)
    // The Request is gone and the Result read fails: the next interval reads again.
    store.get.mockImplementationOnce(async () => null)
    store.get.mockImplementationOnce(async () => {
      store.values.set(storeKey(id, 'result'), sealed)
      throw new Error('offline')
    })
    const reads = store.get.mock.calls.length
    reshow(page.page)
    await vi.waitFor(() => expect(store.get).toHaveBeenCalledTimes(reads + 2))
    reshow(page.page)
    await shown(0, text.checkTitle)
  })

  it('stops reading once cancelled, even during a read [REQ-HANDOFF-06]', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const { store, result: delivered, index } = await requested()
      await vi.waitFor(() => expect(store.get).toHaveBeenCalledTimes(2))
      const read = Promise.withResolvers<string | null>()
      store.get.mockImplementationOnce(() => read.promise)
      await vi.advanceTimersByTimeAsync(2_000)
      expect(store.get).toHaveBeenCalledTimes(3)
      press(index, text.cancel)
      await expect(delivered).rejects.toMatchObject({ status: 'closed' })
      read.resolve(null)
      await vi.advanceTimersByTimeAsync(10_000)
      expect(store.get).toHaveBeenCalledTimes(3)
    } finally {
      vi.useRealTimers()
    }
  })

  it('drops an expired pending handoff, and resumes one only for its own page', async () => {
    const first = await requested()
    const conn = () => fakeConnection({ connectionId: CEREMONY_ID })
    // Reloaded, so the first run holds no lock: only its page keeps it from resuming.
    browser(WALLET, iosWebview)
    const moved = await ccdpClient(
      config,
      undefined,
      options(first.store, { page: 'https://app.test/handoff' }),
    )
    moved
      .new(conn(), 'google', testnet, domain, data)
      .proveUserIdentity()
      .catch(() => {})
    await vi.waitFor(() => expect(last(1).link).toMatch(/^https:\/\/app\.test\/handoff#/))
    expect(pendings()).toHaveLength(2)
    for (const { key, ...entry } of pendings())
      saved.set(key, JSON.stringify({ ...entry, expires: Date.now() - 1 }))
    await ccdpClient(config, undefined, options(first.store))
    // Creating a handoff client drops it, whether or not a ceremony follows.
    expect(saved.size).toBe(0)
  })

  it("starts afresh when a pending handoff's key no longer imports", async () => {
    const first = await requested()
    const [{ key, ...pending }] = pendings()
    expect(key).toBe(`libid-handoff:${first.id}`)
    saved.set(key, JSON.stringify({ ...pending, privateKey: { kty: 'EC' } }))
    // A reload: the same inputs on the same page.
    const again = await requested(first.store)
    expect(again.link).not.toBe(first.link)
    expect(pendings().map((entry) => entry.url)).toEqual([again.link])
  })

  it('keeps a pending handoff for each of its inputs [REQ-HANDOFF-06]', async () => {
    const first = await requested()
    const conn = () => fakeConnection({ connectionId: CEREMONY_ID })
    browser(WALLET, iosWebview, { tab: true })
    const client = await ccdpClient(config, undefined, options(first.store))
    client
      .new(conn(), 'google', testnet, domain, new Uint8Array([9]))
      .proveUserIdentity()
      .catch(() => {})
    await vi.waitFor(() => expect(last(1).link).toMatch(/#handoff=/))
    // The first page reloads after another tab's handoff started: its own still resumes.
    browser(WALLET, iosWebview)
    const reloaded = await ccdpClient(config, undefined, options(first.store))
    reloaded
      .new(conn(), 'google', testnet, domain, data)
      .proveUserIdentity()
      .catch(() => {})
    await vi.waitFor(() => expect(last(2).link).toBe(first.link))
    expect(pendings()).toHaveLength(2)
  })

  it('reads every interval while shown, and not while hidden [REQ-HANDOFF-06]', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const { store, result: delivered, id, request, page } = await requested()
      const reads = () =>
        store.get.mock.calls.filter(([key]) => key === storeKey(id, 'result')).length
      await vi.waitFor(() => expect(reads()).toBe(1))
      await vi.advanceTimersByTimeAsync(2_000)
      await vi.waitFor(() => expect(reads()).toBe(2))
      page.page.visibilityState = 'hidden'
      await vi.advanceTimersByTimeAsync(4_000)
      expect(reads()).toBe(2)
      const sealed = await sealFor(request.replyKey, id, { version: 1, status: 'denied' })
      await store.put(storeKey(id, 'result'), sealed)
      page.page.visibilityState = 'visible'
      reshow(page.page)
      await expect(delivered).resolves.toEqual({ status: 'denied' })
    } finally {
      vi.useRealTimers()
    }
  })
})

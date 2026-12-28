import { ed25519 } from '@noble/curves/ed25519.js'
import { p256 } from '@noble/curves/nist.js'
import { secp256k1 } from '@noble/curves/secp256k1.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { keccak_256 } from '@noble/hashes/sha3.js'
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js'
import {
  type KeyInfo,
  type KeyTypeName,
  Lock,
  type UnlockMethod,
  type UnlockMethodInfo,
  Vault,
  VaultError,
} from '../src/index.js'

const elState = document.getElementById('lock-state')!
const elSupport = document.getElementById('protection-support')!
const elMethods = document.getElementById('unlock-methods')!
const elPassword = document.getElementById('password') as HTMLInputElement
const elPasskeySource = document.getElementById('passkey-source') as HTMLSelectElement
const elOnePrompt = document.getElementById('one-prompt') as HTMLInputElement
const elVault = document.getElementById('vault-input') as HTMLInputElement
const elKeyType = document.getElementById('key-type') as HTMLSelectElement
const elKeyLabel = document.getElementById('key-label') as HTMLInputElement
const elMessage = document.getElementById('sign-message') as HTMLInputElement
const elContext = document.getElementById('sign-context') as HTMLInputElement
const elSecpPrehashed = document.getElementById('secp-prehashed') as HTMLInputElement
const elKeyList = document.getElementById('key-list')!
const elOutput = document.getElementById('output')!
const elResult = document.getElementById('result')!

const utf8 = new TextEncoder()
// RFC 5480 DER SPKI prefix length preceding the 65-byte uncompressed P-256 point.
const P256_SPKI_PREFIX_BYTES = 26

function hex(bytes: Uint8Array, limit = 16): string {
  const full = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
  return bytes.byteLength > limit
    ? `${full.slice(0, limit * 2)}… (${bytes.byteLength} B)`
    : `${full} (${bytes.byteLength} B)`
}

function log(message: string): void {
  const line = `[${new Date().toLocaleTimeString()}] ${message}`
  elOutput.textContent = `${line}\n${elOutput.textContent ?? ''}`
}

function describeError(error: unknown): string {
  if (!(error instanceof Error)) return String(error)
  const name = error instanceof VaultError ? `VaultError(${error.code})` : error.name
  const cause = error.cause === undefined ? '' : ` <- ${describeError(error.cause)}`
  return `${name}: ${error.message}${cause}`
}

// What a phone shows of an error while the page loads, as it has no console.
for (const type of ['error', 'unhandledrejection'] as const) {
  addEventListener(type, (event) => {
    log(describeError(event instanceof ErrorEvent ? event.error : event.reason))
  })
}

const since = (start: number) => `${Math.round(performance.now() - start)} ms`

let prompts = 0
// Some browsers have no passkeys at all.
for (const kind of navigator.credentials ? (['create', 'get'] as const) : []) {
  const original = navigator.credentials[kind].bind(navigator.credentials)
  navigator.credentials[kind] = async (options?: object) => {
    const start = performance.now()
    prompts++
    try {
      const credential = await original(options)
      log(`  prompt ${kind}: answered after ${since(start)}`)
      return credential
    } catch (error) {
      log(`  prompt ${kind}: ${describeError(error)} after ${since(start)}`)
      throw error
    }
  }
}

/** Starts `action` at once, so that its prompt comes from the click, and logs how it ended. */
async function run(name: string, action: () => Promise<unknown>): Promise<void> {
  const start = performance.now()
  prompts = 0
  let result: string
  try {
    const answer = await action()
    result = typeof answer === 'string' ? answer : 'done'
  } catch (error) {
    result = describeError(error)
  }
  const line = `${name}: ${result} [prompts: ${prompts}, ${since(start)}]`
  log(line)
  // Stays in view, as the log is far below the buttons on a phone.
  elResult.textContent = line
  elResult.hidden = false
  await refresh()
}

function onClick(id: string, name: string, action: () => Promise<unknown>): void {
  document.getElementById(id)!.addEventListener('click', () => void run(name, action))
}

log(navigator.userAgent)

const lock = await Lock.open({ name: 'libid-vault-demo' })
elSupport.textContent = (await Lock.hasDevicePasskey()) ? 'available' : 'unavailable'

/** Tells the passkeys of one test from those of another in the browser's list. */
const passkeyLabel = () => elKeyLabel.value.trim() || `Demo ${new Date().toLocaleTimeString()}`

function newPasskey(): UnlockMethod {
  const source = elPasskeySource.value
  if (source === 'existing') return { type: 'passkey', use: 'existing' }
  return { type: 'passkey', external: source === 'external', label: passkeyLabel() }
}

/** The password if one is filled in, or else `passkey`. */
function chosenMethod(passkey: UnlockMethod): UnlockMethod {
  const password = elPassword.value
  if (password === '') return passkey
  elPassword.value = ''
  return { type: 'password', password }
}

function currentVault() {
  return new Vault(lock, elVault.value.trim() || 'https://app.example')
}

let refreshToken = 0

async function refresh(): Promise<void> {
  const token = ++refreshToken
  try {
    const vault = currentVault()
    const [state, methods, { keys, unreadable }] = await Promise.all([
      lock.state(),
      lock.unlockMethods(),
      vault.list(),
    ])
    if (token !== refreshToken) return
    elState.textContent = state
    renderMethods(methods)
    renderKeys(keys)
    for (const { id, error } of unreadable) log(`Unreadable key ${id}: ${describeError(error)}`)
  } catch (error) {
    if (token !== refreshToken) return
    const replaced = error instanceof VaultError && error.code === 'replaced'
    elState.textContent = replaced ? 'replaced' : 'error'
    renderErrorState(
      replaced
        ? 'The protected lock this page opened is gone. Reload the page to open what is stored now.'
        : 'Unable to load keys for this vault.',
    )
    log(describeError(error))
  }
}

function renderErrorState(message: string): void {
  elKeyList.replaceChildren()
  const item = document.createElement('li')
  item.className = 'key-item'
  item.textContent = message
  elKeyList.append(item)
}

function button(text: string, action: () => Promise<unknown>): HTMLButtonElement {
  const element = document.createElement('button')
  element.type = 'button'
  element.textContent = text
  element.addEventListener('click', () => void run(text, action))
  return element
}

function renderMethods(methods: UnlockMethodInfo[]): void {
  elMethods.replaceChildren(
    ...methods.map((method) => {
      const li = document.createElement('li')
      li.className = 'key-item'
      const name =
        method.type === 'passkey'
          ? `passkey ${hex(method.credentialId, 6)} of ${method.rpId}`
          : method.type
      li.append(
        name,
        button('Remove', () => lock.removeUnlockMethod(method.id)),
      )
      return li
    }),
  )
}

function renderKeys(keys: KeyInfo[]): void {
  elKeyList.replaceChildren()
  if (keys.length === 0) {
    const empty = document.createElement('li')
    empty.className = 'key-item'
    empty.textContent = 'No keys in this vault.'
    elKeyList.append(empty)
    return
  }
  for (const key of keys) {
    const li = document.createElement('li')
    li.className = 'key-item'

    const meta = document.createElement('div')
    meta.className = 'key-meta'
    const title = document.createElement('strong')
    title.className = 'key-title'
    title.textContent = `${key.type}${key.label ? ` — ${key.label}` : ''}`
    const idCode = document.createElement('code')
    idCode.textContent = `id: ${key.id}`
    const pkCode = document.createElement('code')
    pkCode.textContent = `pk: ${hex(key.publicKey)}`
    meta.append(title, idCode, pkCode)

    const actions = document.createElement('div')
    actions.className = 'actions'
    actions.append(button('Sign & Verify', () => signAndVerify(key)))
    if (key.type === 'passkey') {
      actions.append(
        button('Protect with It', () =>
          lock.protect({ type: 'passkey', use: key as KeyInfo<'passkey'> }),
        ),
      )
    }
    const btnDelete = button('Delete', () => new Vault(lock, key.vault).delete(key))
    btnDelete.className = 'danger'
    actions.append(btnDelete)
    li.append(meta, actions)
    elKeyList.append(li)
  }
}

async function signAndVerify(key: KeyInfo): Promise<string> {
  const vault = new Vault(lock, key.vault)
  const rawMessage = utf8.encode(elMessage.value)
  if (key.type === 'ed25519') {
    const sig = await vault.sign(key, rawMessage)
    const ok = ed25519.verify(sig.bytes, rawMessage, key.publicKey, { zip215: false })
    return `Signed ed25519 (${hex(sig.bytes)}) -> independent verify=${String(ok)}`
  } else if (key.type === 'secp256k1') {
    if (elSecpPrehashed.checked) {
      const digest = keccak_256(rawMessage)
      const sig = await vault.sign(key, digest, { prehashed: true })
      const ok = secp256k1.verify(sig.bytes, digest, key.publicKey, {
        prehash: false,
        lowS: true,
        format: 'compact',
      })
      const recovered = secp256k1.Signature.fromBytes(sig.bytes, 'compact')
        .addRecoveryBit(sig.recovery)
        .recoverPublicKey(digest)
      const ethAddress = `0x${Array.from(
        keccak_256(recovered.toBytes(false).subarray(1)).subarray(12),
        (b) => b.toString(16).padStart(2, '0'),
      ).join('')}`
      return `Signed secp256k1 prehashed keccak256 (recovery=${sig.recovery}, v=${27 + sig.recovery}, ${hex(sig.bytes)}) -> verify=${String(ok)}, ecrecover=${ethAddress}`
    } else {
      const sig = await vault.sign(key, rawMessage)
      const ok = secp256k1.verify(sig.bytes, rawMessage, key.publicKey, {
        prehash: true,
        lowS: true,
        format: 'compact',
      })
      return `Signed secp256k1 SHA-256 (recovery=${sig.recovery}, ${hex(sig.bytes)}) -> verify=${String(ok)}`
    }
  } else if (key.type === 'ml-dsa-65') {
    const ctxText = elContext.value
    const context = ctxText.length > 0 ? utf8.encode(ctxText) : undefined
    const sig = await vault.sign(key, rawMessage, context ? { context } : undefined)
    const ok = ml_dsa65.verify(
      sig.bytes,
      rawMessage,
      key.publicKey,
      context ? { context } : undefined,
    )
    return `Signed ml-dsa-65 (${hex(sig.bytes)}) -> independent FIPS 204 verify=${String(ok)}`
  } else if (key.type === 'passkey') {
    const sig = await vault.sign(
      key,
      rawMessage,
      elOnePrompt.checked ? { unlock: lock } : undefined,
    )
    const hash = sha256(sig.clientDataJSON)
    const signed = new Uint8Array(sig.authenticatorData.byteLength + hash.byteLength)
    signed.set(sig.authenticatorData)
    signed.set(hash, sig.authenticatorData.byteLength)
    const ok = p256.verify(sig.signature, signed, key.publicKey.subarray(P256_SPKI_PREFIX_BYTES), {
      prehash: true,
      lowS: false,
      format: 'der',
    })
    return `Signed passkey (${hex(sig.signature)}) -> independent ES256 verify=${String(ok)}`
  } else {
    const genericKey = key as KeyInfo
    const sig = await vault.sign(genericKey, rawMessage)
    return `Signed ${sig.type} key ${genericKey.id}`
  }
}

onClick('btn-generate', 'Generate', async () => {
  const type = elKeyType.value as KeyTypeName
  const label = type === 'passkey' ? passkeyLabel() : elKeyLabel.value.trim()
  const key = await currentVault().generate(type, label ? { label } : undefined)
  return `${key.type} key ${key.id}`
})

onClick('btn-add-passkey', 'Add passkey', async () => {
  const label = elKeyLabel.value.trim()
  const key = await currentVault().add('passkey', {
    ...(label && { label }),
    ...(elOnePrompt.checked && { unlock: lock }),
  })
  return `${key.id} (${hex(key.publicKey)})`
})

onClick('btn-protect', 'Protect', () => lock.protect(chosenMethod(newPasskey())))
onClick('btn-unlock', 'Unlock', () => lock.unlock(chosenMethod({ type: 'passkey' })))
onClick('btn-add-method', 'Add passkey to unlock', () =>
  lock.addUnlockMethod(chosenMethod({ type: 'passkey' }), newPasskey()),
)
onClick('btn-set-password', 'Set password', async () => {
  const password = elPassword.value
  if (password === '') return 'fill in the new password first'
  elPassword.value = ''
  return lock.addUnlockMethod({ type: 'passkey' }, { type: 'password', password })
})
onClick('btn-lock', 'Lock', async () => lock.lock())
onClick('btn-wipe', 'Wipe', () => lock.wipe())
onClick('btn-copy', 'Copy log', () => navigator.clipboard.writeText(elOutput.textContent ?? ''))

elVault.addEventListener('change', () => {
  elKeyList.replaceChildren()
  void refresh()
})

lock.onChange(() => {
  void refresh()
})

await refresh()

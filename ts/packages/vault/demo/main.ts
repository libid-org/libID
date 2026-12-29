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
  Vault,
  VaultError,
} from '../src/index.js'

const elState = document.getElementById('lock-state')!
const elSupport = document.getElementById('protection-support')!
const elMethods = document.getElementById('unlock-methods')!
const elPassword = document.getElementById('password') as HTMLInputElement
const elExternal = document.getElementById('external') as HTMLInputElement
const elVault = document.getElementById('vault-input') as HTMLInputElement
const elKeyType = document.getElementById('key-type') as HTMLSelectElement
const elKeyLabel = document.getElementById('key-label') as HTMLInputElement
const elMessage = document.getElementById('sign-message') as HTMLInputElement
const elContext = document.getElementById('sign-context') as HTMLInputElement
const elSecpPrehashed = document.getElementById('secp-prehashed') as HTMLInputElement
const elKeyList = document.getElementById('key-list')!
const elOutput = document.getElementById('output')!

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
  if (error instanceof VaultError) {
    return `VaultError(${error.code}, retryable=${String(error.retryable)}): ${error.message}`
  }
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error)
}

const lock = await Lock.open({ name: 'libid-vault-demo' })
elSupport.textContent = (await Lock.hasDevicePasskey()) ? 'available' : 'unavailable'

function chosenMethod(): UnlockMethod {
  const password = elPassword.value
  if (password === '') return { type: 'passkey', external: elExternal.checked }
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
    elMethods.textContent = methods.map(({ type }) => type).join(', ') || 'nothing yet'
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
    const btnSign = document.createElement('button')
    btnSign.type = 'button'
    btnSign.textContent = 'Sign & Verify'
    btnSign.addEventListener('click', () => {
      // Called directly from click listener so passkey sign preserves user gesture activation.
      void handleSign(key)
    })

    const btnDelete = document.createElement('button')
    btnDelete.type = 'button'
    btnDelete.className = 'danger'
    btnDelete.textContent = 'Delete'
    btnDelete.addEventListener('click', async () => {
      try {
        await new Vault(lock, key.vault).delete(key)
        log(`Deleted ${key.type} key ${key.id}`)
      } catch (error) {
        log(describeError(error))
      }
    })

    actions.append(btnSign, btnDelete)
    li.append(meta, actions)
    elKeyList.append(li)
  }
}

async function handleSign(key: KeyInfo): Promise<void> {
  const vault = new Vault(lock, key.vault)
  const rawMessage = utf8.encode(elMessage.value)
  try {
    switch (key.type) {
      case 'ed25519': {
        const sig = await vault.sign(key, rawMessage)
        const ok = ed25519.verify(sig.bytes, rawMessage, key.publicKey, { zip215: false })
        log(`Signed ed25519 (${hex(sig.bytes)}) -> independent verify=${String(ok)}`)
        break
      }
      case 'secp256k1': {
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
          log(
            `Signed secp256k1 prehashed keccak256 (recovery=${sig.recovery}, v=${27 + sig.recovery}, ${hex(sig.bytes)}) -> verify=${String(ok)}, ecrecover=${ethAddress}`,
          )
        } else {
          const sig = await vault.sign(key, rawMessage)
          const ok = secp256k1.verify(sig.bytes, rawMessage, key.publicKey, {
            prehash: true,
            lowS: true,
            format: 'compact',
          })
          log(
            `Signed secp256k1 SHA-256 (recovery=${sig.recovery}, ${hex(sig.bytes)}) -> verify=${String(ok)}`,
          )
        }
        break
      }
      case 'ml-dsa-65': {
        const ctxText = elContext.value
        const context = ctxText.length > 0 ? utf8.encode(ctxText) : undefined
        const sig = await vault.sign(key, rawMessage, context ? { context } : undefined)
        const ok = ml_dsa65.verify(
          sig.bytes,
          rawMessage,
          key.publicKey,
          context ? { context } : undefined,
        )
        log(`Signed ml-dsa-65 (${hex(sig.bytes)}) -> independent FIPS 204 verify=${String(ok)}`)
        break
      }
      case 'passkey': {
        const sig = await vault.sign(key, rawMessage)
        const hash = sha256(sig.clientDataJSON)
        const signed = new Uint8Array(sig.authenticatorData.byteLength + hash.byteLength)
        signed.set(sig.authenticatorData)
        signed.set(hash, sig.authenticatorData.byteLength)
        const ok = p256.verify(
          sig.signature,
          signed,
          key.publicKey.subarray(P256_SPKI_PREFIX_BYTES),
          {
            prehash: true,
            lowS: false,
            format: 'der',
          },
        )
        log(`Signed passkey (${hex(sig.signature)}) -> independent ES256 verify=${String(ok)}`)
        break
      }
      default: {
        const genericKey = key as KeyInfo
        const sig = await vault.sign(genericKey, rawMessage)
        log(`Signed ${sig.type} key ${genericKey.id}`)
      }
    }
  } catch (error) {
    log(describeError(error))
  }
}

document.getElementById('btn-generate')!.addEventListener('click', () => {
  try {
    const type = elKeyType.value as KeyTypeName
    const label = elKeyLabel.value.trim()
    const pending = currentVault().generate(type, label ? { label } : undefined)
    void pending.then(
      (key) => {
        log(`Generated ${key.type} key ${key.id}`)
        elKeyLabel.value = ''
      },
      (error) => log(describeError(error)),
    )
  } catch (error) {
    log(describeError(error))
  }
})

document.getElementById('btn-add-passkey')!.addEventListener('click', () => {
  try {
    const label = elKeyLabel.value.trim()
    const pending = currentVault().add('passkey', label ? { label } : undefined)
    void pending.then(
      (key) => {
        log(`Adopted passkey ${key.id} (${hex(key.publicKey)})`)
        elKeyLabel.value = ''
      },
      (error) => log(describeError(error)),
    )
  } catch (error) {
    log(describeError(error))
  }
})

document.getElementById('btn-protect')!.addEventListener('click', () => {
  const pending = lock.protect(chosenMethod())
  void pending.then(
    () => log('Lock protected (unlocked in this tab).'),
    (error) => log(describeError(error)),
  )
})

document.getElementById('btn-unlock')!.addEventListener('click', () => {
  const pending = lock.unlock(chosenMethod())
  void pending.then(
    async () => {
      log('Lock unlocked in this tab.')
      await refresh()
    },
    (error) => log(describeError(error)),
  )
})

document.getElementById('btn-lock')!.addEventListener('click', () => {
  try {
    lock.lock()
    void lock.state().then(
      async (state) => {
        log(
          state === 'locked'
            ? 'Lock locked in this tab.'
            : `Lock cleared in-memory unlock state (lock state is ${state}).`,
        )
        await refresh()
      },
      (error) => log(describeError(error)),
    )
  } catch (error) {
    log(describeError(error))
  }
})

document.getElementById('btn-wipe')!.addEventListener('click', () => {
  void lock.wipe().then(
    () => log('Lock wiped.'),
    (error) => log(describeError(error)),
  )
})

elVault.addEventListener('change', () => {
  elKeyList.replaceChildren()
  void refresh()
})

lock.onChange(() => {
  void refresh()
})

await refresh()

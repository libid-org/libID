# Vault API guide

Application integration for [`@libid/vault`](../README.md). Every option and
return value is described in the types.

## Open a lock and its vaults

```ts
import { Lock, Vault } from '@libid/vault'

const lock = await Lock.open()
const vault = new Vault(lock, 'wallet') // more vaults may share the lock
```

A `Lock` is one IndexedDB database with any number of vaults. Code that is
handed only a `Vault` cannot unlock or wipe anything, or reach other vaults.

`lock.state()` is `'empty'`, `'unprotected'`, `'locked'`, or `'unlocked'`.
`lock.onChange()` tells when this or another tab changed something, as far as the
browser delivers it. `lock.close()` ends everything that is still running.

| Option of `Lock.open()` | Meaning |
|---|---|
| `name` | Names the database, `'vault'` by default. Another name is another lock, with vaults and unlock methods of its own |
| `requireProtection` | Store no private key until the lock is protected. Set it if protection is part of what you promise: storage may have been evicted, and what it says about itself is no proof |
| `rpId` | Domain that passkeys belong to, the host name of the page by default. See [names and domains](#names-and-domains) |

## Generate and list keys

```ts
const edKey = await vault.generate('ed25519', { label: 'Primary' })
const secpKey = await vault.generate('secp256k1', { label: 'EVM session' })
const pqKey = await vault.generate('ml-dsa-65')

const { keys, unreadable } = await vault.list()
```

Neither prompts nor unlocks, even while the lock is locked. `unreadable` lists
records that this version cannot read. `vault.delete()` accepts them, but delete
only those whose `error.code` is `corrupted`: an `incompatible` one is a good
key of a newer version.

A key generated before `protect()` was readable to whoever copied the browser
profile until then. Use it for what must not wait for a prompt, and replace it
with one generated afterwards.

## Protect the lock

A stored key signs only once `lock.protect()` has sealed all of them. Start a
passkey prompt from its own click handler, with no `await` before it.

```ts
// On load, so that no await comes between a click and its prompt
const hasDevicePasskey = await Lock.hasDevicePasskey()

onProtectClick(() => lock.protect()) // a new passkey on this device
onProtectExternallyClick(() => lock.protect({ type: 'passkey', external: true }))
onPasswordSubmit((password) => lock.protect({ type: 'password', password }))
```

`hasDevicePasskey()` says whether to offer a passkey first. Offer a password
either way, as the user can decline the passkey.

Vault takes any password that is not empty: how strong it has to be is up to the
app, and matters, as whoever copies the browser profile can try passwords
offline.

## Unlock

```ts
onUnlockClick(() => lock.unlock())
onUnlockSubmit((password) => lock.unlock({ type: 'password', password }))

onAddPasswordSubmit((password) =>
  lock.addUnlockMethod({ type: 'passkey' }, { type: 'password', password }),
)
onRemoveClick((method) => lock.removeUnlockMethod(method.id))
```

`lock.unlockMethods()` lists the ways there are. Adding one takes proving
another, and a new password replaces the old one. The last one cannot be
removed. The lock stays unlocked in this tab until `lock.lock()` or
`lock.close()`.

`unlock()` does nothing while the lock is unlocked, so it does not confirm who
is there.

## Sign

```ts
import { keccak_256 } from '@noble/hashes/sha3.js'

const message = new TextEncoder().encode('hello')
const { bytes } = await vault.sign(edKey, message)
const signature = await vault.sign(secpKey, keccak_256(message), { prehashed: true })
// { type: 'secp256k1', bytes: Uint8Array(64), recovery: 0 | 1 }
```

| Key type | Signs | Options |
|---|---|---|
| `ed25519` | The message (RFC 8032) | |
| `secp256k1` | Its SHA-256; low-S, with `recovery` for `ecrecover` | `prehashed`: `data` is a 32-byte digest already |
| `ml-dsa-65` | The message (FIPS 204) | `context` |
| `passkey` | Its SHA-256, as a WebAuthn assertion | `prehashed`: `data` is the 32-byte challenge, as on-chain verifiers expect; `unlock`: unlock the lock with the same prompt |

Every signature is verified before it is returned.

## Passkeys as keys

A passkey can be a key, unlock the lock, or both. As a key it signs with a
prompt of its own and needs no protection.

```ts
onCreatePasskeyClick(() => vault.generate('passkey', { label: '@alice', appData: address }))
onAddPasskeyClick(() => vault.add('passkey')) // one there is, such as on a new device
```

A new passkey carries up to 40 bytes of yours in `appData`, such as an account
address. `add()` returns them on a device that knows nothing else.

Protecting the lock and adding a key are separate calls, and either can come at
any time. If the same passkey is for both, one prompt can do for two calls:

```ts
// A new user: a protected lock, and its passkey as a key
onNewAccountClick(async () => {
  await lock.protect({ type: 'passkey', label: '@alice', appData: address })
  await vault.add('passkey', { unlock: lock })
})

// Sign and unlock, after which the other keys can sign
onApproveClick((passkey) => vault.sign(passkey, message, { unlock: lock }))

// Protect with a passkey there is: that of a key, or one the user picks
onProtectWithKeyClick((passkey) => lock.protect({ type: 'passkey', use: passkey }))
onNewDeviceClick(() => lock.protect({ type: 'passkey', use: 'existing' }))
```

| What the user does | Prompts |
|---|---|
| New user: `protect()`, then `add('passkey', { unlock: lock })` | 1 |
| Unlock and add that passkey: `add('passkey', { unlock: lock })` | 1, or none if it has unlocked this `Lock` before |
| Sign and unlock: `sign(passkey, data, { unlock: lock })` | 1 |
| New device with a synced passkey: `protect({ type: 'passkey', use: 'existing' })`, then `add('passkey', { unlock: lock })` | 2 |
| Add any other passkey: `add('passkey')` | 2 |

A security key may take one more when a passkey is created on it to unlock.

## Names and domains

Choose the name of a vault for good, the same on every device: keys and passkeys
carry a hash of it, so under another name `add()` finds none of them. A passkey
that a lock created belongs to no vault, and any can add it.

Passkeys belong to the host name of the page. To use them on several subdomains,
open each lock with their common domain, `Lock.open({ rpId: 'wallet.example' })`.
Every origin under it can then ask for them, so host nothing untrusted there.

A passkey keeps the domain it was created with. If you change `rpId`, keys go on
signing as long as the page may use both, but `unlock()` asks for passkeys of
the old domain only if the lock has none of the new one, and `'existing'` and an
`add()` without `unlock` never find them. To use those, open the lock with their
`rpId`, which `unlockMethods()` lists.

## Keys can be lost

Keys exist only in this browser profile, and Vault has no export or backup.

- Losing the last way to unlock loses every key sealed in the lock, so offer a
  second one.
- A user who clears the site's data, or a browser that evicts it, deletes all
  keys at once. Ask for `navigator.storage.persist()`, which not every browser
  grants, and do not take an empty lock as proof of a new user.
- Never let such a key be the only way to something valuable.

A passkey used as a key lives with its provider instead, and `add()` finds it
again.

`lock.wipe()` deletes every key and the lock itself, but no passkey: those stay
with their providers. Calls still in progress on that `Lock` fail, usually with
`cancelled`.

## Errors

Whatever goes wrong in storage, WebCrypto, or a prompt is a `VaultError` with a
`code`. A closed lock throws `InvalidStateError` and a wrong argument
`TypeError`, before storage or a prompt is touched.

| `code` | What to do |
|---|---|
| `unavailable` | Try again. The only one with `retryable: true` |
| `cancelled` | The user declined, or the passkey is not there: offer another way. Or your own `lock()` or `wipe()` ended the call |
| `wrong-password` | Ask again |
| `method-failed` | This passkey or password no longer opens the lock, but others still may. Offer another one, or the device that the passkey was set up on. A password may work again once the browser is restarted. Never `wipe()` for this. `removeUnlockMethod()` says it when only a password that no longer works would be left |
| `not-found` | There is no such key, or the lock has no such passkey or password. Offer another way, or list again |
| `locked`, `unprotected`, `protected`, `last-method` | The call does not fit the state of the lock |
| `unsupported` | Offer a password, or another browser |
| `incompatible` | A newer version of Vault wrote this, for example in a tab opened after an update. Nothing is lost: have the user reload |
| `replaced` | Another tab wiped the lock, or something tampered with it. Close it, tell the user, and call `Lock.open()` again |
| `corrupted` | Stored data is damaged, or the browser cannot read back a key that it holds. Vault does not repair it. Have the user restart the browser before you offer `wipe()` |

In a newly opened protected lock, unlock before generating keys that matter:
only `unlock()` proves that the lock is the user's own.

## Requirements

TypeScript 5.7 or newer, and a browser with IndexedDB and WebCrypto (`ECDH`
P-256, `AES-GCM`, `HKDF`, `Ed25519`) on a secure origin.

| | Chromium | Firefox | Safari |
|---|---|---|---|
| Keys, sealing, password protection | Yes | Yes | Yes |
| Passkeys as keys | Yes | Yes | Yes |
| Protect with a passkey (PRF) | Yes; 2 prompts on security keys that give no PRF output at creation | Yes; the same, and a prompt on a phone may end in `cancelled` | Yes; security keys from Safari 26.4, with 2 prompts, and `unsupported` before |

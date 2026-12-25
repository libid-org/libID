---
title: Link an account from your app
description: A web page that links a user's social account to their wallet, shows the whole cost before they sign, and reads the link back from the chain.
sidebar:
  order: 2
---

In this guide you build a web page where a user connects a wallet, signs in to
GitHub, X, Google or Telegram in a popup, sees what linking costs, signs one
transaction, and then sees the chain name their address by that account.

Once linked, the account works in every app and contract that reads libID on
that chain ([what that gives your users](/docs/#why-it-is-new)).

Your app runs its own OAuth Bridge. For X and GitHub it also relies on a
notary, and each such binding pays the notary's fee
([Fees](/docs/reference/fees/)).

## Before you start

- **Your own OAuth Bridge, listing your page's origin.** The sign-in reads
  its settings from a Bridge, and a Bridge answers only the origins in its
  `allowedAppOrigins`, so an app runs its own. Anyone can run an OAuth
  Bridge or a keeper: their code is open and their images are public
  ([What you rely on](/docs/overview/why-safe/#what-you-rely-on)). Run one from
  [libID-bridge-rs](https://github.com/libid-org/libID-bridge-rs), with an
  OAuth app registered at each platform you enable. For this guide, list
  `http://localhost:5173`.
- **For X and GitHub, a notary.** It watches the sign-in and signs what it
  saw. Its key must be one the network's `NotaryService` accepts. Google and
  Telegram need no notary.
- **A browser wallet on Sepolia** with a little Sepolia ETH from a Sepolia
  faucet.
- [Node.js](https://nodejs.org) 22.12 or later.

## Set up

```sh
npm create vite@latest libid-link -- --template vanilla-ts
cd libid-link
npm install viem @libid/contracts@0.27.0 @libid/ceremony@0.9.1 @libid/popup@0.2.5
```

Create `.env` with your Bridge and the notary:

```sh
VITE_BRIDGE_ORIGIN=https://bridge.example
VITE_NOTARY_ORIGIN=https://notary.example
```

Then add `IdentityRegistry` on Sepolia to it:

<!-- generated: networks exports network=sepolia vars=IDENTITY_REGISTRY -->
```sh
export IDENTITY_REGISTRY=0x58Ac0CD5eC19C850A75D6183b3C3B2DE692FB20D
```
<!-- /generated -->

```sh
echo "VITE_IDENTITY_REGISTRY=$IDENTITY_REGISTRY" >> .env
```

Replace `index.html`:

```html
<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Link an account</title>
  </head>
  <body>
    <button id="connect">Connect wallet</button>
    <p id="platforms"></p>
    <p id="status"></p>
    <script type="module" src="/src/main.ts"></script>
  </body>
</html>
```

The next five blocks, in order, are the whole of `src/main.ts`.

## Connect to the Bridge

```ts
import { CeremonyStage, createCCDPClient, type IdentityResult, type OAuthProof, type PlatformId } from '@libid/ceremony'
import {
  bindOperation,
  encodeOidcProof,
  encodeTlsNotaryProof,
  identityRegistryAbi,
  type Operation,
  oidcProofFields,
  platformId,
  primaryHandleOf,
} from '@libid/contracts'
import { PopupWindow } from '@libid/popup'
import {
  type Address,
  createPublicClient,
  createWalletClient,
  custom,
  type EIP1193Provider,
  formatEther,
  type Hex,
  hexToBytes,
  toHex,
  zeroAddress,
} from 'viem'
import { sepolia } from 'viem/chains'

declare global {
  interface Window {
    ethereum?: EIP1193Provider
  }
}

type Accepted = Extract<IdentityResult, { status: 'accepted' }>

const registry: Address = import.meta.env.VITE_IDENTITY_REGISTRY
const ledger = { notaryAddress: () => import.meta.env.VITE_NOTARY_ORIGIN }
const status = document.querySelector<HTMLParagraphElement>('#status')!
const say = (text: string) => {
  status.textContent = text
}

if (!window.ethereum) throw new Error('This page needs a browser wallet.')
const wallet = createWalletClient({ chain: sepolia, transport: custom(window.ethereum) })
const chain = createPublicClient({ chain: sepolia, transport: custom(window.ethereum) })
const ceremonies = await createCCDPClient({ oauthBridge: import.meta.env.VITE_BRIDGE_ORIGIN })
```

`createCCDPClient` reads the Bridge's settings once. Its `enabledPlatforms`
lists the platforms that Bridge signs in to. The wallet's own connection
serves both reading and sending. Outside Safari and iOS, the client also keeps an
invisible frame of a blank CCDP page in your page for a few minutes, so the
sign-in window opens faster where browser extensions are installed. If your
page sends a Content-Security-Policy that restricts frames, allow the CCDP
origin in `frame-src`; otherwise the browser logs an error for the refused
frame.

## Connect the wallet

```ts
document.querySelector('#connect')!.addEventListener('click', async () => {
  const [account] = await wallet.requestAddresses()
  await wallet.switchChain({ id: sepolia.id })
  for (const platform of ceremonies.enabledPlatforms) {
    const link = document.createElement('a')
    link.href = '#'
    link.textContent = `Link your ${platform} account `
    link.addEventListener('click', (event) => start(event, platform, account))
    document.querySelector('#platforms')!.append(link)
  }
})
```

The page shows one link per platform once it knows the address.

## Sign in

```ts
function start(event: MouseEvent, platform: PlatformId, account: Address) {
  // The popup opens inside the click, or the browser blocks it.
  const operation = bindOperation(account)
  const connection = ceremonies.connect(PopupWindow.fromAnchor(event))
  try {
    const ceremony = ceremonies.new(
      connection,
      platform,
      ledger,
      hexToBytes(operation.domain),
      hexToBytes(operation.data),
    )
    const stop = ceremony.onStage((update) => {
      if (update.status === 'active') say(CeremonyStage.message(update.stage, platform))
    })
    void ceremony
      .proveUserIdentity()
      .then(async (result) => {
        void connection.close()
        if (result.status === 'denied') return say('You declined the sign-in.')
        await bind(platform, operation, result, account)
      })
      .catch((error: unknown) => say(error instanceof Error ? error.message : String(error)))
      .finally(stop)
  } catch (error) {
    event.preventDefault()
    void connection.close()
    say(error instanceof Error ? error.message : String(error))
  }
}
```

`bindOperation(account)` is what the proof will authorize: binding the
signed-in account to this address. A proof made for one address cannot bind
another. The popup must open inside the click, or the browser blocks it.
`CeremonyStage.message` turns each step into a line the user can read.

## Show the cost, then bind

```ts
async function bind(platform: PlatformId, operation: Operation, result: Accepted, account: Address) {
  const payload = payloadOf(platform, operation, result)
  const handle = result.identity.userName
  const id = platformId(platform)
  const fee = await chain.readContract({
    address: registry,
    abi: identityRegistryAbi,
    functionName: 'quoteBindFor',
    args: [id, 1, payload],
  })
  const call = {
    address: registry,
    abi: identityRegistryAbi,
    functionName: 'bind',
    args: [id, 1, payload, handle, true, 0n, zeroAddress],
    value: fee,
    account,
  } as const
  const gas = await chain.estimateContractGas(call)
  const fees = await chain.estimateFeesPerGas()
  const total = fee + gas * fees.maxFeePerGas
  const agreed = confirm(
    `Link ${platform} account ${handle} to ${account}? It shows ${handle} on chain as this ` +
      `address's name. It costs at most ${formatEther(total)} ETH: ${formatEther(fee)} to ` +
      `verify the proof and up to ${formatEther(gas * fees.maxFeePerGas)} for gas.`,
  )
  if (!agreed) return say('You did not link the account.')

  const hash = await wallet.writeContract({ ...call, gas, ...fees })
  say('Waiting for the transaction…')
  await chain.waitForTransactionReceipt({ hash })
  const primary = await primaryHandleOf({ client: chain, address: registry }, account)
  say(`Linked: the chain now names ${account} as ${primary?.handle}.`)
}
```

`quoteBindFor` is what verifying this proof costs. With the gas limit and
the most per gas the transaction may pay, both passed to the wallet, it gives
the most the user can pay, shown before the wallet asks them to sign. For the
gas a bind has used, see
[What it costs](/docs/how-binding-works/#what-it-costs).

The `1` in both calls is the verifier version. `CeremonyProofVerifier` keeps
one verifier per platform and version, and checks the proof with the one the
call names. On 18 December 2026, version 1 was the only one Sepolia and
Ethereum answered `quoteBind` for.

`bind` with a handle and `primary` set shows the handle on chain as the
address's name. That is what lets `primaryHandleOf` read it back. For Google,
the handle is the email address. To link without showing the handle, call
`bindPrivately` instead. A handle shown once stays in the chain's history. See
[IdentityRegistry](/docs/reference/identity-registry/#binding).

## Encode the proof

```ts
// The ceremony's result, as the platform's verifier in IdentityRegistry reads it.
function payloadOf(platform: PlatformId, operation: Operation, { identity, oauthProof }: Accepted): Hex {
  const shared = {
    ceremonyVersion: oauthProof.platformCeremonyVersion,
    operationDomain: operation.domain,
    authorizationNonce: toHex(oauthProof.authorizationNonce),
    transactionData: operation.data,
  }
  if (platform === 'google' || platform === 'telegram') {
    const proof = oauthProof.proof as OAuthProof<'google' | 'telegram'>['proof']
    const clientIdentifier = toHex(identity.oauthClientId)
    const fields = oidcProofFields(proof.publicInputs as readonly Hex[], {
      digest: toHex(oauthProof.authorizationDigest),
      clientIdentifier,
    })
    return encodeOidcProof({ ...shared, clientIdentifier, ...fields, proof: toHex(proof.identityProof) })
  }
  const proof = oauthProof.proof as OAuthProof<'x' | 'github'>['proof']
  const session = (attestation: { attestedData: Uint8Array; signature: Uint8Array }) => ({
    attestedData: toHex(attestation.attestedData),
    proof: toHex(attestation.signature),
  })
  return encodeTlsNotaryProof({
    ...shared,
    tokenSession: session(proof.tokenAttestation),
    identitySession: session(proof.identityAttestation),
    idNode: toHex(identity.idNode),
    handleNode: toHex(identity.handleNode),
    proof: toHex(proof.bearerLinkProof),
  })
}
```

Google and Telegram send a zero-knowledge proof of the token the platform
signed. X and GitHub send what the notary signed. Each platform's verifier
reads its own layout. [How binding works](/docs/how-binding-works/)
lists what each one checks.

## Run it

```sh
npm run dev
```

Open `http://localhost:5173`, connect the wallet, and click a platform. After
you sign, the page reads:

```
Linked: the chain now names 0x… as <your handle>.
```

`npm run build` typechecks `src/main.ts` before it builds the page.

## Read it from anywhere

The link is on chain, so any program can read it. With `RPC_URL` and
`IDENTITY_REGISTRY` set as in the [Quickstart](/docs/get-started/quickstart/),
and `ACCOUNT` set to your address, create `check.mjs`:

```js
import { createPublicClient, formatEther, http } from 'viem';
import { identityRegistryAbi, platformId, primaryHandleOf } from '@libid/contracts';

const registry = {
  client: createPublicClient({ transport: http(process.env.RPC_URL) }),
  address: process.env.IDENTITY_REGISTRY,
};

for (const platform of ['github', 'x', 'google', 'telegram']) {
  const fee = await registry.client.readContract({
    address: registry.address,
    abi: identityRegistryAbi,
    functionName: 'quoteBind',
    args: [platformId(platform), 1],
  });
  console.log(`${platform}: ${formatEther(fee)} ETH`);
}

const primary = await primaryHandleOf(registry, process.env.ACCOUNT);
console.log(primary?.handle);
```

```sh
node check.mjs
```

`quoteBind` is the verification fee before any proof exists, so an app can
show it on the button. For the address that holds `testyakly` on Sepolia
(`0xB2C7C8eA84932a0dADf8F6f0550cFc89A345540c`), you will see:

```
github: 0.00036 ETH
x: 0.00036 ETH
google: 0 ETH
telegram: 0 ETH
testyakly
```

## Next steps

- [What a binding proves](/docs/concepts/trust/), and whom your users trust
  when they link.
- [How binding works](/docs/how-binding-works/) follows one proof
  from the sign-in to the chain.
- [Send funds to a handle](/docs/guides/pay-a-handle/) pays a handle before
  its owner links it.

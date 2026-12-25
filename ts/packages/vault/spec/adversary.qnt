// Formal Quint specification of `@libid/vault` under an adversarial storage writer
// (`src/unlock.ts`, `src/protect.ts`, `src/scope.ts`, `src/storage.ts`, `src/connection.ts`).
//
// Models a local Vault context (including concurrent `protect()`, `unlock()`, and
// split-tx `delete()` flows) facing a storage writer who can mutate IndexedDB records
// at any `await` boundary:
//   - Partial header tampering in every direction (downgrade to `none` keeping `wp`,
//     altering protection fields keeping `wp`, swapping `wp` keeping protection fields)
//   - Malformed headers (`HCorrupt`) AND missing-header-with-keys (`HEmpty` + `dbKey != KeyAbsent`)
//   - Single-key record corruption (`KeyCorrupt`) while `meta/header` stays intact
//   - ABA header swap / downgrade / corruption-then-restore sequences
//   - `Vault.close()` firing mid-transaction on a tampered vault
//   - Legitimate remote `wipe()` and disjoint remote `protect()`
//
// Epoch bisimulation note:
//   Rather than saturating bounded integer epochs, each in-flight `protOp` and `unlockOp`
//   carries exact boolean validity flags (`lockValid`, `headerValid`) cleared by every event
//   that increments `#lockEpoch` or `#headerEpoch` in `src/unlock.ts`. This is an exact,
//   non-saturating bisimulation of unbounded monotonic epochs.

module adversary {
  pure val MAX_ADV_STEPS: int = 3
  pure val WP_ATTACKER: int = 9

  type ProtHdr = {
    wp: int,
    cred: int,
    tag: int,
  }

  pure val H1: ProtHdr = { wp: 1, cred: 1, tag: 1 }

  type OptProt =
    | NoProt
    | SomeProt(ProtHdr)

  type Header =
    | HEmpty
    | HUnprot(int)             // wp
    | HProt(ProtHdr)
    | HCorrupt

  type KeyRec =
    | KeyAbsent
    | KeyValid({ wp: int, ver: int, count: int }) // count in 1..2; `ver` distinguishes replacement keys under same wp
    | KeyCorrupt

  // Concurrent in-flight `protect()` state (split across readonly snapshot and readwrite commit).
  // Captures both `snapHdr` and `snapKey` (matching `sameHeader && sameSnapshot` in `src/protect.ts`).
  type ProtOp =
    | ProtIdle
    | ProtSnap({ snapHdr: Header, snapKey: KeyRec, lockValid: bool })

  // Concurrent in-flight `unlock()` state (split across prompt and post-prompt read/hold).
  // `headerValid` tracks `#headerEpoch == expectedHeaderEpoch` without integer saturation.
  // `sawHeaderFault` and `onlyKeyCorrupted` are pure ghost history bits updated independently
  // of `headerValid` so mutating out protocol invalidation is immediately caught by TLC.
  type UnlockOp =
    | UnlockIdle
    | UnlockPrompting({
        askedCred: int,
        lockValid: bool,
        headerValid: bool,
        sawHeaderFault: bool,
        onlyKeyCorrupted: bool,
      })

  // Concurrent in-flight `delete()` transaction state (splits tx begin from `assertHeaderConsistent`).
  type DelOp =
    | DelIdle
    | DelInTx

  // Ghost history and fault flags used to express non-tautological end-to-end invariants.
  type Ghost = {
    latchedH1: bool,
    tamperBypassed: bool,
    sealedToAttackerWp: bool,
    keyCorruptLockedVault: bool,
    keyCorruptAbortedUnlock: bool,
    corruptHeaderLeftHeld: bool,
    corruptHeaderDroppedLatch: bool,
    tamperedDeleteAfterClose: bool,
    unlockSurvivedHeaderFault: bool,
  }

  // ---- Storage & tab state variables ----
  var dbHeader: Header
  var dbKey: KeyRec
  var closed: bool
  var held: OptProt
  var observed: OptProt
  var protOp: ProtOp
  var unlockOp: UnlockOp
  var delOp: DelOp
  var advSteps: int
  var nextNewWp: int           // fresh wp allocated by local protect() (3..4)
  var nextKeyVer: int          // fresh key version allocated by opGenerate() (2..3)
  var ghost: Ghost

  // ---- Pure helpers (exact mirrors of `src/storage.ts` and `src/unlock.ts`) ----

  // `storage.ts:readHeader(tx)` fails closed with `corrupted` on malformed header OR keys without header.
  pure def isStorageHeaderCorrupt(hdr: Header, key: KeyRec): bool =
    hdr == HCorrupt or (hdr == HEmpty and key != KeyAbsent)

  // `Unlock.#headerTamperFault`
  pure def isHeaderTamper(obs: OptProt, hdr: Header): bool =
    match obs {
      | NoProt => false
      | SomeProt(prev) =>
        match hdr {
          | HEmpty => false
          | HCorrupt => false
          | HUnprot(wp) => wp == prev.wp
          | HProt(cur) =>
            if (cur.wp == prev.wp) {
              cur.cred != prev.cred or cur.tag != prev.tag
            } else {
              cur.cred == prev.cred or cur.tag == prev.tag
            }
        }
    }

  pure def nextObservedOnSee(obs: OptProt, hdr: Header): OptProt =
    match hdr {
      | HProt(p) => SomeProt(p)
      | _ => NoProt
    }

  pure def seeChangesEpoch(obs: OptProt, hdr: Header): bool =
    nextObservedOnSee(obs, hdr) != obs

  pure def nextHeldOnSee(curHeld: OptProt, hdr: Header): OptProt =
    match hdr {
      | HProt(p) => if (curHeld == SomeProt(p)) curHeld else NoProt
      | _ => NoProt
    }

  pure def obsCred(o: OptProt): int =
    match o {
      | NoProt => -1
      | SomeProt(p) => p.cred
    }

  pure def invalidateProtLock(p: ProtOp): ProtOp =
    match p {
      | ProtIdle => ProtIdle
      | ProtSnap(s) => ProtSnap({ ...s, lockValid: false })
    }

  pure def invalidateUnlockLock(u: UnlockOp): UnlockOp =
    match u {
      | UnlockIdle => UnlockIdle
      | UnlockPrompting(x) => UnlockPrompting({ ...x, lockValid: false })
    }

  // Pure ghost instrumentation: records that a header fault occurred mid-unlock,
  // decoupled from protocol `headerValid` invalidation so missing invalidations fail TLC.
  pure def recordUnlockHeaderFault(u: UnlockOp): UnlockOp =
    match u {
      | UnlockIdle => UnlockIdle
      | UnlockPrompting(x) =>
        UnlockPrompting({ ...x, sawHeaderFault: true, onlyKeyCorrupted: false })
    }

  pure def recordUnlockHeaderChanged(u: UnlockOp, changed: bool): UnlockOp =
    if (not(changed)) u
    else match u {
      | UnlockIdle => UnlockIdle
      | UnlockPrompting(x) => UnlockPrompting({ ...x, onlyKeyCorrupted: false })
    }

  // Protocol behavior: models `#headerEpoch++` invalidating any pending unlock.
  pure def invalidateUnlockHeader(u: UnlockOp): UnlockOp =
    match u {
      | UnlockIdle => UnlockIdle
      | UnlockPrompting(x) => UnlockPrompting({ ...x, headerValid: false })
    }

  pure def maybeInvalidateUnlockHeader(u: UnlockOp, changed: bool): UnlockOp =
    if (changed) invalidateUnlockHeader(recordUnlockHeaderChanged(u, true)) else u

  pure def isDisjointFromH1(hdr: Header): bool =
    match hdr {
      | HEmpty => true
      | HUnprot(wp) => wp != H1.wp
      | HProt(p) => p.wp != H1.wp and p.cred != H1.cred and p.tag != H1.tag
      | HCorrupt => false
    }

  pure def nextLatchedH1(cur: bool, hdr: Header): bool =
    if (hdr == HProt(H1)) true
    else if (cur and isDisjointFromH1(hdr)) false
    else cur

  pure def recordHeaderFaultGhost(
    g: Ghost,
    nextHeld: OptProt,
    prevObs: OptProt,
    nextObs: OptProt
  ): Ghost = {
    ...g,
    corruptHeaderLeftHeld: g.corruptHeaderLeftHeld or (nextHeld != NoProt),
    corruptHeaderDroppedLatch: g.corruptHeaderDroppedLatch or (nextObs != prevObs),
  }

  pure def freshGhost(l: bool): Ghost = {
    latchedH1: l,
    tamperBypassed: false,
    sealedToAttackerWp: false,
    keyCorruptLockedVault: false,
    keyCorruptAbortedUnlock: false,
    corruptHeaderLeftHeld: false,
    corruptHeaderDroppedLatch: false,
    tamperedDeleteAfterClose: false,
    unlockSurvivedHeaderFault: false,
  }

  // ---- Initialization ----
  action initUnprotected = all {
    dbHeader' = HUnprot(0),
    dbKey' = KeyValid({ wp: 0, ver: 1, count: 1 }),
    closed' = false,
    held' = NoProt,
    observed' = NoProt,
    protOp' = ProtIdle,
    unlockOp' = UnlockIdle,
    delOp' = DelIdle,
    advSteps' = 0,
    nextNewWp' = 3,
    nextKeyVer' = 2,
    ghost' = freshGhost(false),
  }

  action initProtectedUnlocked = all {
    dbHeader' = HProt(H1),
    dbKey' = KeyValid({ wp: 1, ver: 1, count: 1 }),
    closed' = false,
    held' = SomeProt(H1),
    observed' = SomeProt(H1),
    protOp' = ProtIdle,
    unlockOp' = UnlockIdle,
    delOp' = DelIdle,
    advSteps' = 0,
    nextNewWp' = 3,
    nextKeyVer' = 2,
    ghost' = freshGhost(true),
  }

  action init = any {
    initUnprotected,
    initProtectedUnlocked,
  }

  // =========================================================================
  // Local Vault Operations
  // =========================================================================

  // ---- `Vault.state()` -> `readHeaderInto()` -> `unlock.see(header)` ----
  action opState: bool = all {
    not(closed),
    if (isStorageHeaderCorrupt(dbHeader, dbKey)) {
      val newHeld = NoProt
      val newObs = observed
      all {
        held' = newHeld,
        observed' = newObs,
        unlockOp' = invalidateUnlockHeader(recordUnlockHeaderFault(unlockOp)),
        ghost' = recordHeaderFaultGhost(ghost, newHeld, observed, newObs),
        dbHeader' = dbHeader, dbKey' = dbKey, closed' = closed,
        protOp' = protOp, delOp' = delOp, advSteps' = advSteps, nextNewWp' = nextNewWp, nextKeyVer' = nextKeyVer,
      }
    } else if (isHeaderTamper(observed, dbHeader)) {
      val newHeld = NoProt
      val newObs = observed
      all {
        held' = newHeld,
        observed' = newObs,
        unlockOp' = invalidateUnlockHeader(recordUnlockHeaderFault(unlockOp)),
        ghost' = recordHeaderFaultGhost(ghost, newHeld, observed, newObs),
        dbHeader' = dbHeader, dbKey' = dbKey, closed' = closed,
        protOp' = protOp, delOp' = delOp, advSteps' = advSteps, nextNewWp' = nextNewWp, nextKeyVer' = nextKeyVer,
      }
    } else {
      val nextObs = nextObservedOnSee(observed, dbHeader)
      val nextHeld = nextHeldOnSee(held, dbHeader)
      val changed = seeChangesEpoch(observed, dbHeader)
      all {
        held' = nextHeld,
        observed' = nextObs,
        unlockOp' = maybeInvalidateUnlockHeader(unlockOp, changed),
        ghost' = { ...ghost, latchedH1: nextLatchedH1(ghost.latchedH1, dbHeader) },
        dbHeader' = dbHeader, dbKey' = dbKey, closed' = closed,
        protOp' = protOp, delOp' = delOp, advSteps' = advSteps, nextNewWp' = nextNewWp, nextKeyVer' = nextKeyVer,
      }
    }
  }

  // ---- `Scope.generate('ed25519')` (`assertHeaderConsistent` inside readwrite tx) ----
  action opGenerate: bool = all {
    not(closed),
    if (isStorageHeaderCorrupt(dbHeader, dbKey) or isHeaderTamper(observed, dbHeader)) {
      val newHeld = NoProt
      val newObs = observed
      all {
        held' = newHeld,
        observed' = newObs,
        unlockOp' = invalidateUnlockHeader(recordUnlockHeaderFault(unlockOp)),
        ghost' = recordHeaderFaultGhost(ghost, newHeld, observed, newObs),
        dbHeader' = dbHeader, dbKey' = dbKey, closed' = closed,
        protOp' = protOp, delOp' = delOp, advSteps' = advSteps, nextNewWp' = nextNewWp, nextKeyVer' = nextKeyVer,
      }
    } else {
      val targetHeader = match dbHeader {
        | HEmpty => HUnprot(10 + nextKeyVer)
        | _ => dbHeader
      }
      val wp = match targetHeader {
        | HUnprot(w) => w
        | HProt(p) => p.wp
        | _ => 10 + nextKeyVer
      }
      val canInsert = match dbKey {
        | KeyValid(k) => k.count < 2
        | _ => true
      }
      val nextKey = match dbKey {
        | KeyAbsent => KeyValid({ wp: wp, ver: nextKeyVer, count: 1 })
        | KeyValid(k) => KeyValid({ wp: wp, ver: nextKeyVer, count: k.count + 1 })
        | KeyCorrupt => KeyCorrupt
      }
      val isPartialSwappedWp = match dbHeader {
        | HProt(p) => (p.wp == WP_ATTACKER and (p.cred == H1.cred or p.tag == H1.tag))
        | _ => false
      }
      val fault = isStorageHeaderCorrupt(dbHeader, dbKey) or isHeaderTamper(observed, dbHeader)
      val nextObs = nextObservedOnSee(observed, targetHeader)
      val nextHeld = nextHeldOnSee(held, targetHeader)
      val changed = seeChangesEpoch(observed, targetHeader)
      all {
        nextKeyVer <= 3,
        canInsert,
        dbHeader' = targetHeader,
        dbKey' = nextKey,
        nextKeyVer' = nextKeyVer + 1,
        held' = nextHeld,
        observed' = nextObs,
        unlockOp' = maybeInvalidateUnlockHeader(unlockOp, changed),
        ghost' = {
          ...ghost,
          latchedH1: nextLatchedH1(ghost.latchedH1, targetHeader),
          tamperBypassed: ghost.tamperBypassed or fault,
          sealedToAttackerWp:
            ghost.sealedToAttackerWp
              or (ghost.latchedH1 and isPartialSwappedWp)
              or isHeaderTamper(observed, dbHeader),
        },
        closed' = closed, protOp' = protOp, delOp' = delOp, advSteps' = advSteps, nextNewWp' = nextNewWp,
      }
    }
  }

  // ---- `Scope.delete(k0)` split into tx start & `assertHeaderConsistent` + delete ----
  action opDeleteStart: bool = all {
    not(closed),
    delOp == DelIdle,
    delOp' = DelInTx,
    dbHeader' = dbHeader, dbKey' = dbKey, closed' = closed, held' = held,
    observed' = observed, protOp' = protOp, unlockOp' = unlockOp, advSteps' = advSteps,
    nextNewWp' = nextNewWp, nextKeyVer' = nextKeyVer, ghost' = ghost,
  }

  action opDeleteFinish: bool = all {
    delOp == DelInTx,
    if (closed) {
      // `assertHeaderConsistent()` throws `closedError()` and aborts tx BEFORE deleting `dbKey`.
      all {
        delOp' = DelIdle,
        dbHeader' = dbHeader, dbKey' = dbKey, closed' = closed, held' = held,
        observed' = observed, protOp' = protOp, unlockOp' = unlockOp, advSteps' = advSteps,
        nextNewWp' = nextNewWp, nextKeyVer' = nextKeyVer, ghost' = ghost,
      }
    } else if (isStorageHeaderCorrupt(dbHeader, dbKey) or isHeaderTamper(observed, dbHeader)) {
      val newHeld = NoProt
      val newObs = observed
      all {
        delOp' = DelIdle,
        held' = newHeld,
        observed' = newObs,
        unlockOp' = invalidateUnlockHeader(recordUnlockHeaderFault(unlockOp)),
        ghost' = recordHeaderFaultGhost(ghost, newHeld, observed, newObs),
        dbHeader' = dbHeader, dbKey' = dbKey, closed' = closed,
        protOp' = protOp, advSteps' = advSteps, nextNewWp' = nextNewWp, nextKeyVer' = nextKeyVer,
      }
    } else {
      val fault = isStorageHeaderCorrupt(dbHeader, dbKey) or isHeaderTamper(observed, dbHeader)
      val nextObs = nextObservedOnSee(observed, dbHeader)
      val nextHeld = nextHeldOnSee(held, dbHeader)
      val changed = seeChangesEpoch(observed, dbHeader)
      if (dbKey == KeyCorrupt) {
        // Key record is corrupted while header is intact:
        // Leave `dbKey` untouched and do NOT invoke `onCorruptedHeader()`.
        val lockedSpuriously = (held != NoProt and nextHeld == NoProt and nextObs == observed)
        all {
          delOp' = DelIdle,
          dbKey' = dbKey,
          held' = nextHeld,
          observed' = nextObs,
          unlockOp' = maybeInvalidateUnlockHeader(unlockOp, changed),
          ghost' = {
            ...ghost,
            latchedH1: nextLatchedH1(ghost.latchedH1, dbHeader),
            keyCorruptLockedVault: ghost.keyCorruptLockedVault or lockedSpuriously,
          },
          dbHeader' = dbHeader, closed' = closed, protOp' = protOp, advSteps' = advSteps,
          nextNewWp' = nextNewWp, nextKeyVer' = nextKeyVer,
        }
      } else {
        // Deleting one key removes only that single record (leaves the second key intact when count == 2).
        val nextKeyOnDelete = match dbKey {
          | KeyValid(k) => if (k.count > 1) KeyValid({ ...k, count: k.count - 1 }) else KeyAbsent
          | _ => KeyAbsent
        }
        all {
          delOp' = DelIdle,
          dbKey' = nextKeyOnDelete,
          held' = nextHeld,
          observed' = nextObs,
          unlockOp' = maybeInvalidateUnlockHeader(unlockOp, changed),
          ghost' = {
            ...ghost,
            latchedH1: nextLatchedH1(ghost.latchedH1, dbHeader),
            tamperBypassed: ghost.tamperBypassed or fault,
            tamperedDeleteAfterClose: ghost.tamperedDeleteAfterClose or closed,
          },
          dbHeader' = dbHeader, closed' = closed, protOp' = protOp, advSteps' = advSteps,
          nextNewWp' = nextNewWp, nextKeyVer' = nextKeyVer,
        }
      }
    }
  }

  // ---- `Vault.protect()` Step 1 & Step 2 ----
  action opProtectRead: bool = all {
    not(closed),
    protOp == ProtIdle,
    nextNewWp <= 4,
    if (isStorageHeaderCorrupt(dbHeader, dbKey) or isHeaderTamper(observed, dbHeader)) {
      val newHeld = NoProt
      val newObs = observed
      all {
        held' = newHeld,
        observed' = newObs,
        unlockOp' = invalidateUnlockHeader(recordUnlockHeaderFault(unlockOp)),
        protOp' = ProtIdle,
        ghost' = recordHeaderFaultGhost(ghost, newHeld, observed, newObs),
        dbHeader' = dbHeader, dbKey' = dbKey, closed' = closed,
        delOp' = delOp, advSteps' = advSteps, nextNewWp' = nextNewWp, nextKeyVer' = nextKeyVer,
      }
    } else {
      val nextObs = nextObservedOnSee(observed, dbHeader)
      val nextHeld = nextHeldOnSee(held, dbHeader)
      val changed = seeChangesEpoch(observed, dbHeader)
      val canProceed = match dbHeader {
        | HEmpty => true
        | HUnprot(_) => dbKey != KeyCorrupt
        | _ => false
      }
      all {
        held' = nextHeld,
        observed' = nextObs,
        unlockOp' = maybeInvalidateUnlockHeader(unlockOp, changed),
        protOp' = if (canProceed) ProtSnap({ snapHdr: dbHeader, snapKey: dbKey, lockValid: true }) else ProtIdle,
        ghost' = { ...ghost, latchedH1: nextLatchedH1(ghost.latchedH1, dbHeader) },
        dbHeader' = dbHeader, dbKey' = dbKey, closed' = closed, delOp' = delOp,
        advSteps' = advSteps, nextNewWp' = nextNewWp, nextKeyVer' = nextKeyVer,
      }
    }
  }

  action opProtectCommit: bool =
    match protOp {
      | ProtIdle => all {
        false,
        dbHeader' = dbHeader, dbKey' = dbKey, closed' = closed, held' = held,
        observed' = observed, protOp' = protOp, unlockOp' = unlockOp, delOp' = delOp,
        advSteps' = advSteps, nextNewWp' = nextNewWp, nextKeyVer' = nextKeyVer, ghost' = ghost,
      }
      | ProtSnap(snap) =>
        if (closed) {
          all {
            protOp' = ProtIdle,
            dbHeader' = dbHeader, dbKey' = dbKey, closed' = closed, held' = held,
            observed' = observed, unlockOp' = unlockOp, delOp' = delOp, advSteps' = advSteps,
            nextNewWp' = nextNewWp, nextKeyVer' = nextKeyVer, ghost' = ghost,
          }
        } else if (isStorageHeaderCorrupt(dbHeader, dbKey) or isHeaderTamper(observed, dbHeader)) {
          val newHeld = NoProt
          val newObs = observed
          all {
            protOp' = ProtIdle,
            held' = newHeld,
            observed' = newObs,
            unlockOp' = invalidateUnlockHeader(recordUnlockHeaderFault(unlockOp)),
            ghost' = recordHeaderFaultGhost(ghost, newHeld, observed, newObs),
            dbHeader' = dbHeader, dbKey' = dbKey, closed' = closed,
            delOp' = delOp, advSteps' = advSteps, nextNewWp' = nextNewWp, nextKeyVer' = nextKeyVer,
          }
        } else if (dbHeader == snap.snapHdr and dbKey == snap.snapKey) {
          // Exact match of both header and key snapshot (`sameHeader && sameSnapshot` in `src/protect.ts`).
          val fault = isStorageHeaderCorrupt(dbHeader, dbKey) or isHeaderTamper(observed, dbHeader)
          val newProt = { wp: nextNewWp, cred: nextNewWp, tag: nextNewWp }
          val newKey = match snap.snapKey {
            | KeyValid(k) => KeyValid({ ...k, wp: nextNewWp })
            | _ => snap.snapKey
          }
          val newHeld = if (snap.lockValid) SomeProt(newProt) else NoProt
          all {
            dbHeader' = HProt(newProt),
            dbKey' = newKey,
            held' = newHeld,
            observed' = SomeProt(newProt),
            unlockOp' = invalidateUnlockHeader(recordUnlockHeaderChanged(unlockOp, true)),
            protOp' = ProtIdle,
            nextNewWp' = nextNewWp + 1,
            nextKeyVer' = nextKeyVer,
            ghost' = {
              ...ghost,
              latchedH1: false,
              tamperBypassed: ghost.tamperBypassed or fault,
            },
            closed' = closed, delOp' = delOp, advSteps' = advSteps,
          }
        } else {
          // Storage header or key snapshot changed:
          // `src/protect.ts:127-133` calls `unlock.see(outcome.header)` ONLY for `status === 'protected'`
          // (`HProt(_)`); on ordinary `'changed'` conflicts it leaves `observed`, `held`, and
          // `#headerEpoch` untouched and returns `undefined` for the retry loop.
          match dbHeader {
            | HProt(_) => {
              val nextObs = nextObservedOnSee(observed, dbHeader)
              val nextHeld = nextHeldOnSee(held, dbHeader)
              val changed = seeChangesEpoch(observed, dbHeader)
              all {
                protOp' = ProtIdle,
                held' = nextHeld,
                observed' = nextObs,
                unlockOp' = maybeInvalidateUnlockHeader(unlockOp, changed),
                ghost' = { ...ghost, latchedH1: nextLatchedH1(ghost.latchedH1, dbHeader) },
                dbHeader' = dbHeader, dbKey' = dbKey, closed' = closed, delOp' = delOp,
                advSteps' = advSteps, nextNewWp' = nextNewWp, nextKeyVer' = nextKeyVer,
              }
            }
            | _ => all {
              protOp' = ProtIdle,
              held' = held,
              observed' = observed,
              unlockOp' = unlockOp,
              ghost' = ghost,
              dbHeader' = dbHeader, dbKey' = dbKey, closed' = closed, delOp' = delOp,
              advSteps' = advSteps, nextNewWp' = nextNewWp, nextKeyVer' = nextKeyVer,
            }
          }
        }
    }

  // ---- `Vault.unlock()` Step 1 & Step 2 ----
  action opUnlockStart: bool = all {
    not(closed),
    unlockOp == UnlockIdle,
    observed != NoProt,
    unlockOp' = UnlockPrompting({
      askedCred: obsCred(observed),
      lockValid: true,
      headerValid: true,
      sawHeaderFault: false,
      onlyKeyCorrupted: true,
    }),
    dbHeader' = dbHeader, dbKey' = dbKey, closed' = closed, held' = held,
    observed' = observed, protOp' = protOp, delOp' = delOp, advSteps' = advSteps,
    nextNewWp' = nextNewWp, nextKeyVer' = nextKeyVer, ghost' = ghost,
  }

  action opUnlockFinish: bool =
    match unlockOp {
      | UnlockIdle => all {
        false,
        dbHeader' = dbHeader, dbKey' = dbKey, closed' = closed, held' = held,
        observed' = observed, protOp' = protOp, unlockOp' = unlockOp, delOp' = delOp,
        advSteps' = advSteps, nextNewWp' = nextNewWp, nextKeyVer' = nextKeyVer, ghost' = ghost,
      }
      | UnlockPrompting(u) =>
        if (closed) {
          all {
            unlockOp' = UnlockIdle,
            dbHeader' = dbHeader, dbKey' = dbKey, closed' = closed, held' = held,
            observed' = observed, protOp' = protOp, delOp' = delOp, advSteps' = advSteps,
            nextNewWp' = nextNewWp, nextKeyVer' = nextKeyVer, ghost' = ghost,
          }
        } else if (isStorageHeaderCorrupt(dbHeader, dbKey) or isHeaderTamper(observed, dbHeader)) {
          val newHeld = NoProt
          val newObs = observed
          all {
            unlockOp' = UnlockIdle,
            held' = newHeld,
            observed' = newObs,
            ghost' = recordHeaderFaultGhost(ghost, newHeld, observed, newObs),
            dbHeader' = dbHeader, dbKey' = dbKey, closed' = closed,
            protOp' = protOp, delOp' = delOp, advSteps' = advSteps, nextNewWp' = nextNewWp, nextKeyVer' = nextKeyVer,
          }
        } else {
          val nextObs = nextObservedOnSee(observed, dbHeader)
          val nextHeldBase = nextHeldOnSee(held, dbHeader)
          val changed = seeChangesEpoch(observed, dbHeader)
          val headerStillValid = u.headerValid and not(changed)
          val canHold = match dbHeader {
            | HProt(p) => p.cred == u.askedCred and headerStillValid and u.lockValid
            | _ => false
          }
          val finalHeld = match dbHeader {
            | HProt(p) => if (canHold) SomeProt(p) else nextHeldBase
            | _ => nextHeldBase
          }
          val spuriousAbort = match dbHeader {
            | HProt(p) => (p.cred == u.askedCred and dbKey == KeyCorrupt and u.onlyKeyCorrupted and not(headerStillValid))
            | _ => false
          }
          val survivedFault = canHold and u.sawHeaderFault
          all {
            unlockOp' = UnlockIdle,
            held' = finalHeld,
            observed' = nextObs,
            ghost' = {
              ...ghost,
              latchedH1: nextLatchedH1(ghost.latchedH1, dbHeader),
              keyCorruptAbortedUnlock: ghost.keyCorruptAbortedUnlock or spuriousAbort,
              unlockSurvivedHeaderFault: ghost.unlockSurvivedHeaderFault or survivedFault,
            },
            dbHeader' = dbHeader, dbKey' = dbKey, closed' = closed,
            protOp' = protOp, delOp' = delOp, advSteps' = advSteps, nextNewWp' = nextNewWp, nextKeyVer' = nextKeyVer,
          }
        }
    }

  // ---- `Vault.lock()`, `Vault.wipe()`, `Vault.close()` ----
  action opLock: bool = all {
    not(closed),
    held != NoProt or protOp != ProtIdle or unlockOp != UnlockIdle,
    held' = NoProt,
    protOp' = invalidateProtLock(protOp),
    unlockOp' = invalidateUnlockLock(unlockOp),
    dbHeader' = dbHeader, dbKey' = dbKey, closed' = closed, observed' = observed,
    delOp' = delOp, advSteps' = advSteps, nextNewWp' = nextNewWp, nextKeyVer' = nextKeyVer, ghost' = ghost,
  }

  action opWipe: bool = all {
    not(closed),
    dbHeader' = HEmpty,
    dbKey' = KeyAbsent,
    held' = NoProt,
    observed' = NoProt,
    unlockOp' = maybeInvalidateUnlockHeader(unlockOp, observed != NoProt),
    ghost' = { ...ghost, latchedH1: false },
    closed' = closed, protOp' = protOp, delOp' = delOp, advSteps' = advSteps,
    nextNewWp' = nextNewWp, nextKeyVer' = nextKeyVer,
  }

  action opClose: bool = all {
    not(closed),
    closed' = true,
    held' = NoProt,
    observed' = NoProt,
    protOp' = invalidateProtLock(protOp),
    unlockOp' = invalidateUnlockHeader(invalidateUnlockLock(unlockOp)),
    ghost' = { ...ghost, latchedH1: false },
    dbHeader' = dbHeader, dbKey' = dbKey, delOp' = delOp, advSteps' = advSteps,
    nextNewWp' = nextNewWp, nextKeyVer' = nextKeyVer,
  }

  // =========================================================================
  // Adversarial Storage Writer Actions (bounded by `MAX_ADV_STEPS`)
  // =========================================================================

  action advMutate(nextHdr: Header, nextKey: KeyRec): bool = all {
    advSteps < MAX_ADV_STEPS,
    nextHdr != dbHeader or nextKey != dbKey,
    dbHeader' = nextHdr,
    dbKey' = nextKey,
    advSteps' = advSteps + 1,
    closed' = closed, held' = held, observed' = observed,
    protOp' = protOp, unlockOp' = unlockOp, delOp' = delOp, nextNewWp' = nextNewWp, nextKeyVer' = nextKeyVer, ghost' = ghost,
  }

  action advTamperDowngrade: bool =
    match dbHeader {
      | HProt(p) => advMutate(HUnprot(p.wp), dbKey)
      | _ => all {
        false,
        dbHeader' = dbHeader, dbKey' = dbKey, closed' = closed, held' = held,
        observed' = observed, protOp' = protOp, unlockOp' = unlockOp, delOp' = delOp,
        advSteps' = advSteps, nextNewWp' = nextNewWp, nextKeyVer' = nextKeyVer, ghost' = ghost,
      }
    }

  action advTamperSwapWp: bool =
    match dbHeader {
      | HProt(p) => advMutate(HProt({ ...p, wp: WP_ATTACKER }), dbKey)
      | _ => all {
        false,
        dbHeader' = dbHeader, dbKey' = dbKey, closed' = closed, held' = held,
        observed' = observed, protOp' = protOp, unlockOp' = unlockOp, delOp' = delOp,
        advSteps' = advSteps, nextNewWp' = nextNewWp, nextKeyVer' = nextKeyVer, ghost' = ghost,
      }
    }

  action advTamperEditProt: bool =
    match dbHeader {
      | HProt(p) => advMutate(HProt({ wp: p.wp, cred: WP_ATTACKER, tag: WP_ATTACKER }), dbKey)
      | _ => all {
        false,
        dbHeader' = dbHeader, dbKey' = dbKey, closed' = closed, held' = held,
        observed' = observed, protOp' = protOp, unlockOp' = unlockOp, delOp' = delOp,
        advSteps' = advSteps, nextNewWp' = nextNewWp, nextKeyVer' = nextKeyVer, ghost' = ghost,
      }
    }

  action advInjectProtSameWp0: bool = all {
    dbHeader == HUnprot(0),
    advMutate(HProt({ wp: 0, cred: WP_ATTACKER, tag: WP_ATTACKER }), dbKey),
  }

  action advCorruptHeader: bool = advMutate(HCorrupt, dbKey)

  action advCorruptKeyOnly: bool = all {
    dbKey != KeyCorrupt,
    advMutate(dbHeader, KeyCorrupt),
  }

  action advRemoteReprotect: bool = advMutate(HProt({ wp: 2, cred: 2, tag: 2 }), KeyValid({ wp: 2, ver: 1, count: 1 }))
  action advRemoteWipe: bool = advMutate(HEmpty, KeyAbsent)
  action advRestoreH1: bool = advMutate(HProt(H1), KeyValid({ wp: 1, ver: 1, count: 1 }))

  action stutter: bool = all {
    dbHeader' = dbHeader, dbKey' = dbKey, closed' = closed, held' = held,
    observed' = observed, protOp' = protOp, unlockOp' = unlockOp, delOp' = delOp,
    advSteps' = advSteps, nextNewWp' = nextNewWp, nextKeyVer' = nextKeyVer, ghost' = ghost,
  }

  action step: bool = any {
    opState,
    opGenerate,
    opDeleteStart,
    opDeleteFinish,
    opProtectRead,
    opProtectCommit,
    opUnlockStart,
    opUnlockFinish,
    opLock,
    opWipe,
    opClose,
    advTamperDowngrade,
    advTamperSwapWp,
    advTamperEditProt,
    advInjectProtSameWp0,
    advCorruptHeader,
    advCorruptKeyOnly,
    advRemoteReprotect,
    advRemoteWipe,
    advRestoreH1,
    stutter,
  }

  // =========================================================================
  // Formal Security Invariants
  // =========================================================================

  invariant invTamperLatchNeverBypassed =
    not(ghost.tamperBypassed)

  invariant invNoKeySealedToAttackerWp =
    not(ghost.sealedToAttackerWp)

  invariant invKeyCorruptNeverLocksOrAbortsUnlock =
    not(ghost.keyCorruptLockedVault) and not(ghost.keyCorruptAbortedUnlock)

  invariant invHeaderCorruptWipesHeldAndKeepsLatch =
    not(ghost.corruptHeaderLeftHeld) and not(ghost.corruptHeaderDroppedLatch)

  invariant invNoTamperedDeleteAfterClose =
    not(ghost.tamperedDeleteAfterClose)

  // Any header corruption or tamper during an in-flight unlock() permanently invalidates that
  // unlock even if the original header is restored before prompt completion (ABA defense).
  invariant invCorruptDuringUnlockBlocksHold =
    not(ghost.unlockSurvivedHeaderFault)

  invariant invClosedTabHoldsNoState =
    closed implies (held == NoProt and observed == NoProt)

  invariant invHeldMatchesObserved =
    held != NoProt implies held == observed

  // =========================================================================
  // Reachability Observations & Regression Scenario Tests
  // =========================================================================

  // Witness that an in-flight unlock actually observes a header fault and becomes invalidated.
  observation obsUnlockInvalidatedByHeaderFault =
    match unlockOp {
      | UnlockIdle => false
      | UnlockPrompting(u) => u.sawHeaderFault and not(u.headerValid)
    }

  run singleKeyCorruptionPreservesUnlockTest =
    initProtectedUnlocked
      .then(advCorruptKeyOnly)
      .then(opDeleteStart)
      .then(opDeleteFinish)
      .expect(held == SomeProt(H1) and dbKey == KeyCorrupt)
      .then(opLock)
      .then(opUnlockStart)
      .then(opDeleteStart)
      .then(opDeleteFinish)
      .then(opUnlockFinish)
      .expect(held == SomeProt(H1))

  run protectCommitCatchesAbaDowngradeTest =
    initUnprotected
      .then(opProtectRead)
      .then(advInjectProtSameWp0)
      .then(opState)
      .then(advTamperDowngrade)
      .then(opProtectCommit)
      .expect(
        dbHeader == HUnprot(0)
        and observed == SomeProt({ wp: 0, cred: WP_ATTACKER, tag: WP_ATTACKER })
        and held == NoProt
        and protOp == ProtIdle
      )

  run swappedWpLatchSurvivesMalformedHeaderTest =
    initProtectedUnlocked
      .then(advTamperSwapWp)
      .then(opGenerate)
      .expect(held == NoProt and dbKey == KeyValid({ wp: 1, ver: 1, count: 1 }) and not(ghost.sealedToAttackerWp))
      .then(advCorruptHeader)
      .then(opState)
      .expect(observed == SomeProt(H1))
      .then(advMutate(HProt({ wp: WP_ATTACKER, cred: 1, tag: 1 }), KeyValid({ wp: 1, ver: 1, count: 1 })))
      .then(opGenerate)
      .expect(not(ghost.sealedToAttackerWp) and dbKey == KeyValid({ wp: 1, ver: 1, count: 1 }))

  run closeMidDeleteAbortsOnTamperedVaultTest =
    initProtectedUnlocked
      .then(advTamperEditProt)
      .then(opDeleteStart)
      .then(opClose)
      .then(opDeleteFinish)
      .expect(dbKey == KeyValid({ wp: 1, ver: 1, count: 1 }) and delOp == DelIdle and not(ghost.tamperedDeleteAfterClose))

  // Regression tests for Codex's exact edge cases (non-saturating epochs, snapKey check, keys-without-header):
  run repeatedCorruptReadsStillInvalidateUnlockTest =
    initProtectedUnlocked
      .then(advCorruptHeader)
      .then(opState)
      .then(opState)
      .then(opUnlockStart)
      .then(opState)               // header corruption mid-unlock MUST invalidate without saturating
      .then(advRestoreH1)
      .then(opUnlockFinish)
      .expect(held == NoProt and not(ghost.unlockSurvivedHeaderFault))

  run staleKeySnapshotAbortsProtectCommitTest =
    initUnprotected
      .then(opProtectRead)
      .then(advCorruptKeyOnly)
      .then(opProtectCommit)       // MUST NOT commit over corrupted key snapshot
      .expect(dbHeader == HUnprot(0) and dbKey == KeyCorrupt and held == NoProt and protOp == ProtIdle)

  run concurrentGenerateAbortsProtectCommitTest =
    initUnprotected
      .then(opProtectRead)
      .then(opGenerate)            // inserts a second valid key (`count == 2`, `ver == 2`)
      .then(opProtectCommit)       // MUST abort stale snapshot rather than committing with un-resealed key
      .expect(dbHeader == HUnprot(0) and dbKey == KeyValid({ wp: 0, ver: 2, count: 2 }) and protOp == ProtIdle)

  run deleteThenGenerateReplacementAbortsProtectCommitTest =
    initUnprotected
      .then(opProtectRead)
      .then(opDeleteStart)
      .then(opDeleteFinish)
      .expect(dbKey == KeyAbsent)
      .then(opGenerate)            // replacement key under same wp=0 gets ver=2 != snap ver=1
      .then(opProtectCommit)       // MUST abort rather than overwriting replacement key
      .expect(dbHeader == HUnprot(0) and dbKey == KeyValid({ wp: 0, ver: 2, count: 1 }) and protOp == ProtIdle)
      .then(opGenerate)            // now 2 valid keys (`ver == 3, count == 2`)
      .then(opDeleteStart)
      .then(opDeleteFinish)        // deleting 1 of 2 keys MUST leave 1 surviving key, not KeyAbsent
      .expect(dbKey == KeyValid({ wp: 0, ver: 3, count: 1 }))

  run protectChangedConflictPreservesObservedAndUnlockTest =
    initUnprotected
      .then(opProtectRead)         // snapshot HUnprot(0)
      .then(advRemoteReprotect)    // remote tab protects with HProt({2,2,2})
      .then(opState)               // local tab observes HProt({2,2,2})
      .then(opUnlockStart)         // starts unlock against observed cred=2
      .then(advRemoteWipe)         // remote tab wipes to HEmpty
      .then(opProtectCommit)       // `'changed'` conflict on HEmpty does NOT call unlock.see()
      .expect(
        protOp == ProtIdle
        and observed == SomeProt({ wp: 2, cred: 2, tag: 2 })
        and match unlockOp {
          | UnlockPrompting(u) => u.headerValid
          | _ => false
        }
      )

  run reinitFromEmptyGetsDistinctWpTest =
    initUnprotected
      .then(advRemoteWipe)         // HEmpty
      .then(opGenerate)            // fresh unprotected wrapping key HUnprot(12)
      .then(opDeleteStart)
      .then(opDeleteFinish)        // HUnprot(12), KeyAbsent
      .then(opProtectRead)         // snapshots HUnprot(12), KeyAbsent
      .then(advRemoteWipe)         // HEmpty
      .then(opGenerate)            // fresh unprotected wrapping key HUnprot(13) != HUnprot(12)
      .then(opDeleteStart)
      .then(opDeleteFinish)        // HUnprot(13), KeyAbsent
      .then(opProtectCommit)       // MUST abort stale snapshot rather than committing
      .expect(dbHeader == HUnprot(13) and dbKey == KeyAbsent and protOp == ProtIdle)

  run keysWithoutHeaderTriggersHeaderCorruptionTest =
    initProtectedUnlocked
      .then(advRemoteWipe)
      .then(advCorruptKeyOnly)
      .then(opState)               // HEmpty + KeyCorrupt is header corruption -> wipes held, keeps latch!
      .expect(held == NoProt and observed == SomeProt(H1))
}

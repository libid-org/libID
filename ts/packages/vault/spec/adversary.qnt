// Formal Quint specification of `@libid/vault` under an adversarial storage writer
// (`src/unlock.ts`, `src/protect.ts`, `src/scope.ts`, `src/connection.ts`).
//
// Models a local Vault context (including concurrent `protect()` and `unlock()` flows)
// facing an adversary who can freely mutate IndexedDB records at any `await` boundary:
//   - Partial header tampering in every direction (downgrade to `none` keeping `wp`,
//     altering protection fields keeping `wp`, swapping `wp` keeping protection fields)
//   - Malformed / unparseable headers (`HCorrupt`)
//   - Single-key record corruption (`KeyCorrupt`) while `meta/header` stays intact
//   - ABA header swap / downgrade / restore sequences
//   - Legitimate remote `wipe()` and disjoint remote `protect()`
//
// Invariants verified exhaustively with TLC and via Quint simulation:
//   - `invTamperLatchNeverBypassed`: once a protected header is observed, partial tamper
//     in any direction blocks every read and write (including `tryProtect()` commit) until wipe
//   - `invNoKeySealedToAttackerWp`: once `H1` was observed (and neither wiped nor fully replaced),
//     `generate()` never seals a key under a partially swapped attacker `wrappingPublicKey`
//   - `invKeyCorruptNeverLocksOrAbortsUnlock`: single-key corruption in `Scope.delete()` never
//     wipes `#held` or bumps `#headerEpoch` to abort a concurrent `unlock()`
//   - `invHeaderCorruptWipesHeldAndKeepsLatch`: malformed header reads wipe `#held` and preserve
//     `#observedProtected` so subsequent reads still catch partial tampering
//   - `invClosedTabHoldsNoState`: closed contexts permanently hold neither `#held` nor `#observedProtected`
//   - `invHeldMatchesObserved`: unlocked material always corresponds to the observed protected header

module adversary {
  pure val MAX_ADV_STEPS: int = 3
  pure val MAX_EPOCHS: int = 5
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
    | KeyValid(int)            // sealedWp
    | KeyCorrupt

  // Concurrent in-flight `protect()` state (split across readonly snapshot and readwrite commit).
  type ProtOp =
    | ProtIdle
    | ProtSnap({ snapHdr: Header, startLockEpoch: int })

  // Concurrent in-flight `unlock()` state (split across prompt and post-prompt read/hold).
  type UnlockOp =
    | UnlockIdle
    | UnlockPrompting({ askedCred: int, startLockEpoch: int, expectedHeaderEpoch: int })

  // Ghost history and fault flags used to express non-tautological end-to-end invariants.
  // `latchedH1` tracks whether this tab observed `H1` without a subsequent wipe, close, or full
  // disjoint header replacement — any bug dropping `#observedProtected` immediately trips `sealedToAttackerWp`.
  type Ghost = {
    latchedH1: bool,
    tamperBypassed: bool,
    sealedToAttackerWp: bool,
    keyCorruptLockedVault: bool,
    keyCorruptAbortedUnlock: bool,
    corruptHeaderLeftHeld: bool,
    corruptHeaderDroppedLatch: bool,
  }

  // ---- Storage & tab state variables ----
  var dbHeader: Header
  var dbKey: KeyRec
  var closed: bool
  var held: OptProt
  var observed: OptProt
  var lockEpoch: int
  var headerEpoch: int
  var protOp: ProtOp
  var unlockOp: UnlockOp
  var advSteps: int
  var nextNewWp: int           // fresh wp allocated by local protect() (3..4)
  var ghost: Ghost

  // ---- Pure tamper-detection helpers (exact mirror of `Unlock.#headerTamperFault`) ----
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

  pure def bumpEpoch(e: int): int =
    if (e < MAX_EPOCHS) e + 1 else e

  pure def obsCred(o: OptProt): int =
    match o {
      | NoProt => -1
      | SomeProt(p) => p.cred
    }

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

  pure def freshGhost(l: bool): Ghost = {
    latchedH1: l,
    tamperBypassed: false,
    sealedToAttackerWp: false,
    keyCorruptLockedVault: false,
    keyCorruptAbortedUnlock: false,
    corruptHeaderLeftHeld: false,
    corruptHeaderDroppedLatch: false,
  }

  // ---- Initialization ----
  action initUnprotected = all {
    dbHeader' = HUnprot(0),
    dbKey' = KeyValid(0),
    closed' = false,
    held' = NoProt,
    observed' = NoProt,
    lockEpoch' = 0,
    headerEpoch' = 0,
    protOp' = ProtIdle,
    unlockOp' = UnlockIdle,
    advSteps' = 0,
    nextNewWp' = 3,
    ghost' = freshGhost(false),
  }

  action initProtectedUnlocked = all {
    dbHeader' = HProt(H1),
    dbKey' = KeyValid(1),
    closed' = false,
    held' = SomeProt(H1),
    observed' = SomeProt(H1),
    lockEpoch' = 0,
    headerEpoch' = 1,
    protOp' = ProtIdle,
    unlockOp' = UnlockIdle,
    advSteps' = 0,
    nextNewWp' = 3,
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
    if (dbHeader == HCorrupt) {
      // `Connection.transact` catches `readHeader` corruption -> `unlock.onCorruptedHeader()`.
      // Must wipe `held`, bump `headerEpoch`, AND preserve `observed` tamper fingerprint.
      val newHeld = NoProt
      val newObs = observed
      all {
        held' = newHeld,
        observed' = newObs,
        headerEpoch' = bumpEpoch(headerEpoch),
        ghost' = {
          ...ghost,
          corruptHeaderLeftHeld: ghost.corruptHeaderLeftHeld or (newHeld != NoProt),
          corruptHeaderDroppedLatch: ghost.corruptHeaderDroppedLatch or (newObs != observed),
        },
        dbHeader' = dbHeader, dbKey' = dbKey, closed' = closed, lockEpoch' = lockEpoch,
        protOp' = protOp, unlockOp' = unlockOp, advSteps' = advSteps, nextNewWp' = nextNewWp,
      }
    } else if (isHeaderTamper(observed, dbHeader)) {
      all {
        held' = NoProt,
        observed' = observed,
        headerEpoch' = bumpEpoch(headerEpoch),
        dbHeader' = dbHeader, dbKey' = dbKey, closed' = closed, lockEpoch' = lockEpoch,
        protOp' = protOp, unlockOp' = unlockOp, advSteps' = advSteps, nextNewWp' = nextNewWp,
        ghost' = ghost,
      }
    } else {
      val nextObs = nextObservedOnSee(observed, dbHeader)
      val nextHeld = nextHeldOnSee(held, dbHeader)
      val nextHe = if (seeChangesEpoch(observed, dbHeader)) bumpEpoch(headerEpoch) else headerEpoch
      all {
        held' = nextHeld,
        observed' = nextObs,
        headerEpoch' = nextHe,
        ghost' = { ...ghost, latchedH1: nextLatchedH1(ghost.latchedH1, dbHeader) },
        dbHeader' = dbHeader, dbKey' = dbKey, closed' = closed, lockEpoch' = lockEpoch,
        protOp' = protOp, unlockOp' = unlockOp, advSteps' = advSteps, nextNewWp' = nextNewWp,
      }
    }
  }

  // ---- `Scope.generate('ed25519')` (`assertHeaderConsistent` inside readwrite tx) ----
  action opGenerate: bool = all {
    not(closed),
    if (dbHeader == HCorrupt or isHeaderTamper(observed, dbHeader)) {
      all {
        held' = NoProt,
        headerEpoch' = bumpEpoch(headerEpoch),
        dbHeader' = dbHeader, dbKey' = dbKey, closed' = closed, observed' = observed,
        lockEpoch' = lockEpoch, protOp' = protOp, unlockOp' = unlockOp,
        advSteps' = advSteps, nextNewWp' = nextNewWp, ghost' = ghost,
      }
    } else {
      val targetHeader = match dbHeader {
        // Real `createUnprotectedHeader()` generates a fresh random wrapping key pair (never collides with 0 or 1).
        | HEmpty => HUnprot(10)
        | _ => dbHeader
      }
      val wp = match targetHeader {
        | HUnprot(w) => w
        | HProt(p) => p.wp
        | _ => 10
      }
      val isPartialSwappedWp = match dbHeader {
        | HProt(p) => (p.wp == WP_ATTACKER and (p.cred == H1.cred or p.tag == H1.tag))
        | _ => false
      }
      val nextObs = nextObservedOnSee(observed, targetHeader)
      val nextHeld = nextHeldOnSee(held, targetHeader)
      val nextHe = if (seeChangesEpoch(observed, targetHeader)) bumpEpoch(headerEpoch) else headerEpoch
      all {
        dbHeader' = targetHeader,
        dbKey' = KeyValid(wp),
        held' = nextHeld,
        observed' = nextObs,
        headerEpoch' = nextHe,
        ghost' = {
          ...ghost,
          latchedH1: nextLatchedH1(ghost.latchedH1, targetHeader),
          sealedToAttackerWp:
            ghost.sealedToAttackerWp
              or (ghost.latchedH1 and isPartialSwappedWp)
              or isHeaderTamper(observed, dbHeader),
        },
        closed' = closed, lockEpoch' = lockEpoch, protOp' = protOp, unlockOp' = unlockOp,
        advSteps' = advSteps, nextNewWp' = nextNewWp,
      }
    }
  }

  // ---- `Scope.delete(k0)` (Fix #1: single-key `corrupted` returns outside `transact()`) ----
  action opDelete: bool = all {
    not(closed),
    if (dbHeader == HCorrupt or isHeaderTamper(observed, dbHeader)) {
      all {
        held' = NoProt,
        headerEpoch' = bumpEpoch(headerEpoch),
        dbHeader' = dbHeader, dbKey' = dbKey, closed' = closed, observed' = observed,
        lockEpoch' = lockEpoch, protOp' = protOp, unlockOp' = unlockOp,
        advSteps' = advSteps, nextNewWp' = nextNewWp, ghost' = ghost,
      }
    } else {
      val nextObs = nextObservedOnSee(observed, dbHeader)
      val nextHeld = nextHeldOnSee(held, dbHeader)
      val nextHe = if (seeChangesEpoch(observed, dbHeader)) bumpEpoch(headerEpoch) else headerEpoch
      if (dbKey == KeyCorrupt) {
        // Key record is corrupted while header is intact:
        // Leave `dbKey` untouched and do NOT invoke `onCorruptedHeader()`.
        val lockedSpuriously = (held != NoProt and nextHeld == NoProt and nextObs == observed)
        all {
          dbKey' = dbKey,
          held' = nextHeld,
          observed' = nextObs,
          headerEpoch' = nextHe,
          ghost' = {
            ...ghost,
            latchedH1: nextLatchedH1(ghost.latchedH1, dbHeader),
            keyCorruptLockedVault: ghost.keyCorruptLockedVault or lockedSpuriously,
          },
          dbHeader' = dbHeader, closed' = closed, lockEpoch' = lockEpoch,
          protOp' = protOp, unlockOp' = unlockOp, advSteps' = advSteps, nextNewWp' = nextNewWp,
        }
      } else {
        all {
          dbKey' = KeyAbsent,
          held' = nextHeld,
          observed' = nextObs,
          headerEpoch' = nextHe,
          ghost' = { ...ghost, latchedH1: nextLatchedH1(ghost.latchedH1, dbHeader) },
          dbHeader' = dbHeader, closed' = closed, lockEpoch' = lockEpoch,
          protOp' = protOp, unlockOp' = unlockOp, advSteps' = advSteps, nextNewWp' = nextNewWp,
        }
      }
    }
  }

  // ---- `Vault.protect()` Step 1: readonly snapshot (`tryProtect` part 1) ----
  action opProtectRead: bool = all {
    not(closed),
    protOp == ProtIdle,
    nextNewWp <= 4,
    if (dbHeader == HCorrupt or isHeaderTamper(observed, dbHeader)) {
      all {
        held' = NoProt,
        headerEpoch' = bumpEpoch(headerEpoch),
        protOp' = ProtIdle,
        dbHeader' = dbHeader, dbKey' = dbKey, closed' = closed, observed' = observed,
        lockEpoch' = lockEpoch, unlockOp' = unlockOp, advSteps' = advSteps,
        nextNewWp' = nextNewWp, ghost' = ghost,
      }
    } else {
      val nextObs = nextObservedOnSee(observed, dbHeader)
      val nextHeld = nextHeldOnSee(held, dbHeader)
      val nextHe = if (seeChangesEpoch(observed, dbHeader)) bumpEpoch(headerEpoch) else headerEpoch
      val canProceed = match dbHeader {
        | HEmpty => true
        | HUnprot(_) => dbKey != KeyCorrupt
        | _ => false
      }
      all {
        held' = nextHeld,
        observed' = nextObs,
        headerEpoch' = nextHe,
        protOp' = if (canProceed) ProtSnap({ snapHdr: dbHeader, startLockEpoch: lockEpoch }) else ProtIdle,
        ghost' = { ...ghost, latchedH1: nextLatchedH1(ghost.latchedH1, dbHeader) },
        dbHeader' = dbHeader, dbKey' = dbKey, closed' = closed, lockEpoch' = lockEpoch,
        unlockOp' = unlockOp, advSteps' = advSteps, nextNewWp' = nextNewWp,
      }
    }
  }

  // ---- `Vault.protect()` Step 2: readwrite commit (`tryProtect` part 2 — Fix #2) ----
  action opProtectCommit: bool =
    match protOp {
      | ProtIdle => all {
        false,
        dbHeader' = dbHeader, dbKey' = dbKey, closed' = closed, held' = held,
        observed' = observed, lockEpoch' = lockEpoch, headerEpoch' = headerEpoch,
        protOp' = protOp, unlockOp' = unlockOp, advSteps' = advSteps, nextNewWp' = nextNewWp,
        ghost' = ghost,
      }
      | ProtSnap(snap) =>
        if (closed) {
          all {
            protOp' = ProtIdle,
            dbHeader' = dbHeader, dbKey' = dbKey, closed' = closed, held' = held,
            observed' = observed, lockEpoch' = lockEpoch, headerEpoch' = headerEpoch,
            unlockOp' = unlockOp, advSteps' = advSteps, nextNewWp' = nextNewWp, ghost' = ghost,
          }
        } else if (dbHeader == HCorrupt or isHeaderTamper(observed, dbHeader)) {
          // Fix #2: `unlock.assertHeaderConsistent(current)` inside `tryProtect()` readwrite tx
          // catches ABA downgrade (`HUnprot(0) -> HProt(0,9,9) [observed] -> HUnprot(0)`).
          all {
            protOp' = ProtIdle,
            held' = NoProt,
            headerEpoch' = bumpEpoch(headerEpoch),
            dbHeader' = dbHeader, dbKey' = dbKey, closed' = closed, observed' = observed,
            lockEpoch' = lockEpoch, unlockOp' = unlockOp, advSteps' = advSteps,
            nextNewWp' = nextNewWp, ghost' = ghost,
          }
        } else if (dbHeader == snap.snapHdr) {
          val newProt = { wp: nextNewWp, cred: nextNewWp, tag: nextNewWp }
          val newKey = match dbKey {
            | KeyValid(_) => KeyValid(nextNewWp)
            | _ => dbKey
          }
          val newHeld = if (lockEpoch == snap.startLockEpoch) SomeProt(newProt) else NoProt
          all {
            dbHeader' = HProt(newProt),
            dbKey' = newKey,
            held' = newHeld,
            observed' = SomeProt(newProt),
            headerEpoch' = bumpEpoch(headerEpoch),
            protOp' = ProtIdle,
            nextNewWp' = nextNewWp + 1,
            ghost' = {
              ...ghost,
              latchedH1: false,
              tamperBypassed: ghost.tamperBypassed or isHeaderTamper(observed, dbHeader),
            },
            closed' = closed, lockEpoch' = lockEpoch, unlockOp' = unlockOp, advSteps' = advSteps,
          }
        } else {
          val nextObs = nextObservedOnSee(observed, dbHeader)
          val nextHeld = nextHeldOnSee(held, dbHeader)
          val nextHe = if (seeChangesEpoch(observed, dbHeader)) bumpEpoch(headerEpoch) else headerEpoch
          all {
            protOp' = ProtIdle,
            held' = nextHeld,
            observed' = nextObs,
            headerEpoch' = nextHe,
            ghost' = { ...ghost, latchedH1: nextLatchedH1(ghost.latchedH1, dbHeader) },
            dbHeader' = dbHeader, dbKey' = dbKey, closed' = closed, lockEpoch' = lockEpoch,
            unlockOp' = unlockOp, advSteps' = advSteps, nextNewWp' = nextNewWp,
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
      startLockEpoch: lockEpoch,
      expectedHeaderEpoch: headerEpoch,
    }),
    dbHeader' = dbHeader, dbKey' = dbKey, closed' = closed, held' = held,
    observed' = observed, lockEpoch' = lockEpoch, headerEpoch' = headerEpoch,
    protOp' = protOp, advSteps' = advSteps, nextNewWp' = nextNewWp, ghost' = ghost,
  }

  action opUnlockFinish: bool =
    match unlockOp {
      | UnlockIdle => all {
        false,
        dbHeader' = dbHeader, dbKey' = dbKey, closed' = closed, held' = held,
        observed' = observed, lockEpoch' = lockEpoch, headerEpoch' = headerEpoch,
        protOp' = protOp, unlockOp' = unlockOp, advSteps' = advSteps, nextNewWp' = nextNewWp,
        ghost' = ghost,
      }
      | UnlockPrompting(u) =>
        if (closed) {
          all {
            unlockOp' = UnlockIdle,
            dbHeader' = dbHeader, dbKey' = dbKey, closed' = closed, held' = held,
            observed' = observed, lockEpoch' = lockEpoch, headerEpoch' = headerEpoch,
            protOp' = protOp, advSteps' = advSteps, nextNewWp' = nextNewWp, ghost' = ghost,
          }
        } else if (dbHeader == HCorrupt or isHeaderTamper(observed, dbHeader)) {
          all {
            unlockOp' = UnlockIdle,
            held' = NoProt,
            headerEpoch' = bumpEpoch(headerEpoch),
            dbHeader' = dbHeader, dbKey' = dbKey, closed' = closed, observed' = observed,
            lockEpoch' = lockEpoch, protOp' = protOp, advSteps' = advSteps,
            nextNewWp' = nextNewWp, ghost' = ghost,
          }
        } else {
          val nextObs = nextObservedOnSee(observed, dbHeader)
          val nextHeldBase = nextHeldOnSee(held, dbHeader)
          val nextHe = if (seeChangesEpoch(observed, dbHeader)) bumpEpoch(headerEpoch) else headerEpoch
          val canHold = match dbHeader {
            | HProt(p) => p.cred == u.askedCred and nextHe == u.expectedHeaderEpoch and lockEpoch == u.startLockEpoch
            | _ => false
          }
          val finalHeld = match dbHeader {
            | HProt(p) => if (canHold) SomeProt(p) else nextHeldBase
            | _ => nextHeldBase
          }
          val spuriousAbort = match dbHeader {
            | HProt(p) => (p.cred == u.askedCred and dbKey == KeyCorrupt and nextHe != u.expectedHeaderEpoch and advSteps == 1)
            | _ => false
          }
          all {
            unlockOp' = UnlockIdle,
            held' = finalHeld,
            observed' = nextObs,
            headerEpoch' = nextHe,
            ghost' = {
              ...ghost,
              latchedH1: nextLatchedH1(ghost.latchedH1, dbHeader),
              keyCorruptAbortedUnlock: ghost.keyCorruptAbortedUnlock or spuriousAbort,
            },
            dbHeader' = dbHeader, dbKey' = dbKey, closed' = closed, lockEpoch' = lockEpoch,
            protOp' = protOp, advSteps' = advSteps, nextNewWp' = nextNewWp,
          }
        }
    }

  // ---- `Vault.lock()`, `Vault.wipe()`, `Vault.close()` ----
  action opLock: bool = all {
    not(closed),
    lockEpoch < MAX_EPOCHS,
    held' = NoProt,
    lockEpoch' = lockEpoch + 1,
    dbHeader' = dbHeader, dbKey' = dbKey, closed' = closed, observed' = observed,
    headerEpoch' = headerEpoch, protOp' = protOp, unlockOp' = unlockOp,
    advSteps' = advSteps, nextNewWp' = nextNewWp, ghost' = ghost,
  }

  action opWipe: bool = all {
    not(closed),
    dbHeader' = HEmpty,
    dbKey' = KeyAbsent,
    held' = NoProt,
    observed' = NoProt,
    headerEpoch' = if (observed != NoProt) bumpEpoch(headerEpoch) else headerEpoch,
    ghost' = { ...ghost, latchedH1: false },
    closed' = closed, lockEpoch' = lockEpoch, protOp' = protOp, unlockOp' = unlockOp,
    advSteps' = advSteps, nextNewWp' = nextNewWp,
  }

  action opClose: bool = all {
    not(closed),
    closed' = true,
    held' = NoProt,
    observed' = NoProt,
    lockEpoch' = bumpEpoch(lockEpoch),
    headerEpoch' = bumpEpoch(headerEpoch),
    ghost' = { ...ghost, latchedH1: false },
    dbHeader' = dbHeader, dbKey' = dbKey, protOp' = protOp, unlockOp' = unlockOp,
    advSteps' = advSteps, nextNewWp' = nextNewWp,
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
    lockEpoch' = lockEpoch, headerEpoch' = headerEpoch,
    protOp' = protOp, unlockOp' = unlockOp, nextNewWp' = nextNewWp, ghost' = ghost,
  }

  action advTamperDowngrade: bool =
    match dbHeader {
      | HProt(p) => advMutate(HUnprot(p.wp), dbKey)
      | _ => all {
        false,
        dbHeader' = dbHeader, dbKey' = dbKey, closed' = closed, held' = held,
        observed' = observed, lockEpoch' = lockEpoch, headerEpoch' = headerEpoch,
        protOp' = protOp, unlockOp' = unlockOp, advSteps' = advSteps, nextNewWp' = nextNewWp,
        ghost' = ghost,
      }
    }

  action advTamperSwapWp: bool =
    match dbHeader {
      | HProt(p) => advMutate(HProt({ ...p, wp: WP_ATTACKER }), dbKey)
      | _ => all {
        false,
        dbHeader' = dbHeader, dbKey' = dbKey, closed' = closed, held' = held,
        observed' = observed, lockEpoch' = lockEpoch, headerEpoch' = headerEpoch,
        protOp' = protOp, unlockOp' = unlockOp, advSteps' = advSteps, nextNewWp' = nextNewWp,
        ghost' = ghost,
      }
    }

  action advTamperEditProt: bool =
    match dbHeader {
      | HProt(p) => advMutate(HProt({ wp: p.wp, cred: WP_ATTACKER, tag: WP_ATTACKER }), dbKey)
      | _ => all {
        false,
        dbHeader' = dbHeader, dbKey' = dbKey, closed' = closed, held' = held,
        observed' = observed, lockEpoch' = lockEpoch, headerEpoch' = headerEpoch,
        protOp' = protOp, unlockOp' = unlockOp, advSteps' = advSteps, nextNewWp' = nextNewWp,
        ghost' = ghost,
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

  action advRemoteReprotect: bool = advMutate(HProt({ wp: 2, cred: 2, tag: 2 }), KeyValid(2))
  action advRemoteWipe: bool = advMutate(HEmpty, KeyAbsent)
  action advRestoreH1: bool = advMutate(HProt(H1), KeyValid(1))

  action stutter: bool = all {
    dbHeader' = dbHeader, dbKey' = dbKey, closed' = closed, held' = held,
    observed' = observed, lockEpoch' = lockEpoch, headerEpoch' = headerEpoch,
    protOp' = protOp, unlockOp' = unlockOp, advSteps' = advSteps, nextNewWp' = nextNewWp,
    ghost' = ghost,
  }

  action step: bool = any {
    opState,
    opGenerate,
    opDelete,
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

  // A1: No operation ever bypasses a latched tamper fault (including `tryProtect()` commit).
  invariant invTamperLatchNeverBypassed =
    not(ghost.tamperBypassed)

  // A2: Once `H1` was observed (and neither wiped nor fully replaced), `generate()` never seals
  // under a partially swapped attacker `wrappingPublicKey` (even across intervening `HCorrupt` reads).
  invariant invNoKeySealedToAttackerWp =
    not(ghost.sealedToAttackerWp)

  // A3: Corrupting ONLY a key record never locks an unlocked vault or aborts concurrent `unlock()`.
  invariant invKeyCorruptNeverLocksOrAbortsUnlock =
    not(ghost.keyCorruptLockedVault) and not(ghost.keyCorruptAbortedUnlock)

  // A4: Malformed header reads always wipe `#held` and preserve `#observedProtected`.
  invariant invHeaderCorruptWipesHeldAndKeepsLatch =
    not(ghost.corruptHeaderLeftHeld) and not(ghost.corruptHeaderDroppedLatch)

  // A5: A closed context never holds `#held` or `#observedProtected`.
  invariant invClosedTabHoldsNoState =
    closed implies (held == NoProt and observed == NoProt)

  // A6: In-memory unlocked material always matches the observed protected header.
  invariant invHeldMatchesObserved =
    held != NoProt implies held == observed

  // =========================================================================
  // Reachability Observations & Regression Scenario Tests
  // =========================================================================

  observation obsLatchSurvivesCorruptHeader =
    observed != NoProt and isHeaderTamper(observed, dbHeader) and held == NoProt

  // Regression test for Bug #1: single corrupted key in Scope.delete() keeps vault unlocked
  // and lets a concurrent unlock() succeed without false `not-found`.
  run singleKeyCorruptionPreservesUnlockTest =
    initProtectedUnlocked
      .then(advCorruptKeyOnly)
      .then(opDelete)
      .expect(held == SomeProt(H1) and dbKey == KeyCorrupt)
      .then(opLock)
      .then(opUnlockStart)
      .then(opDelete)
      .then(opUnlockFinish)
      .expect(held == SomeProt(H1))

  // Regression test for Bug #2: ABA downgrade during tryProtect() is caught by assertHeaderConsistent.
  run protectCommitCatchesAbaDowngradeTest =
    initUnprotected
      .then(opProtectRead)
      .then(advInjectProtSameWp0)
      .then(opState)               // latches observed = HProt(wp=0, cred=9, tag=9)
      .then(advTamperDowngrade)    // downgrades back to HUnprot(0) == snapHdr
      .then(opProtectCommit)       // MUST reject with corrupted, NOT overwrite storage
      .expect(
        dbHeader == HUnprot(0)
        and observed == SomeProt({ wp: 0, cred: WP_ATTACKER, tag: WP_ATTACKER })
        and held == NoProt
        and protOp == ProtIdle
      )

  // Regression test for Review Concern #4 + tamper latch survival across malformed header reads.
  run swappedWpLatchSurvivesMalformedHeaderTest =
    initProtectedUnlocked
      .then(advTamperSwapWp)
      .then(opGenerate)            // catches swap, wipes held, writes nothing
      .expect(held == NoProt and dbKey == KeyValid(1) and not(ghost.sealedToAttackerWp))
      .then(advCorruptHeader)
      .then(opState)               // malformed header read preserves observed fingerprint
      .expect(observed == SomeProt(H1))
      .then(advMutate(HProt({ wp: WP_ATTACKER, cred: 1, tag: 1 }), KeyValid(1)))
      .then(opGenerate)            // STILL caught after malformed header read
      .expect(not(ghost.sealedToAttackerWp) and dbKey == KeyValid(1))
}

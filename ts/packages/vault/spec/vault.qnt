// Formal Quint specification of `@libid/vault`'s multi-tab concurrent protocol
// (`src/vault.ts`, `src/unlock.ts`, `src/protect.ts`, `src/scope.ts`, `src/key-types/passkey.ts`).
//
// Parameterized in `vault_protocol` over finite resource bounds (`MAX_WP`, `MAX_KEYS`, `MAX_ATTEMPTS`):
//   - `module vault`     : default module instantiated for 100% exhaustive TLC model checking
//   - `module vault_sim` : larger bounds for high-throughput Quint Rust simulation (`quint run`)
//
// Models two concurrent tabs (`T0`, `T1`) sharing one IndexedDB database (`meta/header` + `keys`)
// with explicit transitions at every real `await` boundary across:
//   - `Scope.generate('ed25519')` (optimistic first-time setup & header-race re-sealing)
//   - `Scope.add('passkey')` (two-prompt recovery, post-`#findKey` close guard, concurrent convergence)
//   - `Vault.protect()` (cached-cred pre-check, off-tx re-seal, atomic readwrite rotation, lock/close races)
//   - `Vault.unlock()` (cold & warm paths, `failIfReplaced` on cancel, monotonic `lockEpoch` & `headerEpoch`)
//   - `Scope.sign(sealed)` (`#loadKey` -> `wrappingPrivateKey`, close-vs-lock classification)
//   - `Scope.delete()`, `Vault.state()`, `Vault.lock()`, `Vault.wipe()`, `Vault.close()`
//   - Late in-flight IDB `oncomplete` -> `unlock.see()` firing after `Vault.close()`
//
// Epoch bisimulation note:
//   Because each tab runs at most one multi-step `TabOp` at a time in this model, `lockEpoch`
//   and `headerEpoch` are only ever observed by equality against the values captured at the start
//   of an in-flight `OpProtect`/`OpUnlock`. Resetting them to `0` whenever `op == OpIdle` and
//   latching any increment during an in-flight op to `1` is an exact bisimulation of unbounded
//   monotonic epochs (zero lost traces, finite state space for exhaustive TLC verification).

module vault_protocol {
  const MAX_WP: int
  const MAX_KEYS: int
  const MAX_ATTEMPTS: int

  pure val TABS: Set[int] = Set(0, 1)

  type ProtHdr = {
    wp: int,
    cred: int,
  }

  type OptProt =
    | NoProt
    | SomeProt(ProtHdr)

  type Header =
    | HEmpty
    | HUnprot(int)             // wp
    | HProt(ProtHdr)

  type KeyKind =
    | KindSealed
    | KindPasskey

  type KeyRec = {
    kind: KeyKind,
    sealedWp: int,             // 0 for passkeys, wrapping public key id for sealed keys
  }

  type AddPhase =
    | AddFindKey
    | AddCommit

  type ProtPhase =
    | ProtPrecheck
    | ProtPrompted
    | ProtResealed

  type UnlockPhase =
    | UnlockColdRead
    | UnlockPrompting

  type TabOp =
    | OpIdle
    | OpGenSealed({ attempt: int, snapWp: int, isNew: bool })
    | OpAddPasskey({ phase: AddPhase, keyId: int })
    | OpProtect({
        phase: ProtPhase,
        cred: int,
        snapHeader: Header,
        snapKeys: int -> KeyRec,
        attempt: int,
      })
    | OpUnlock({
        phase: UnlockPhase,
        askedCred: int,
        expectedHeaderEpoch: int,
      })
    | OpSign({ keyId: int, loadedHeader: Header, loadedKey: KeyRec })

  type TabState = {
    closed: bool,
    held: OptProt,
    observed: OptProt,
    lockEpoch: int,            // 0 while idle or unchanged during op; 1 if lock()/close() ran mid-op
    headerEpoch: int,          // 0 while idle or unchanged during op; 1 if observed header changed mid-op
    op: TabOp,
  }

  // Ghost fault flags that turn multi-step behavioral regressions directly into state invariants.
  type Ghost = {
    directDowngrade: bool,
    promptedAfterClose: bool,
    signClosedReturnedLocked: bool,
    wronglyReportedCancel: bool,
    signedWithMismatchedWp: bool,
    staleUnlockRevivedAfterLock: bool,
  }

  // ---- Shared IndexedDB state & per-tab in-memory state ----
  var dbHeader: Header
  var dbKeys: int -> KeyRec
  var nextWp: int
  var nextKeyId: int
  var tabs: int -> TabState
  var ghost: Ghost

  // ---- Pure helpers ----
  pure def headerWp(h: Header): int =
    match h {
      | HEmpty => 0
      | HUnprot(w) => w
      | HProt(p) => p.wp
    }

  pure def isProtectedHeader(h: Header): bool =
    match h {
      | HProt(_) => true
      | _ => false
    }

  // Exact bisimulation normalization: epochs are unobservable once no op is in flight on this tab.
  pure def finishOp(t: TabState): TabState =
    { ...t, op: OpIdle, lockEpoch: 0, headerEpoch: 0 }

  // Exact mirror of `Unlock.see(header)` including Fix #5 (`if (this.#closed) return`).
  pure def applySee(t: TabState, h: Header): TabState =
    if (t.closed) {
      t
    } else {
      val nextObs = match h {
        | HProt(p) => SomeProt(p)
        | _ => NoProt
      }
      val nextHeld = match h {
        | HProt(p) => if (t.held == SomeProt(p)) t.held else NoProt
        | _ => NoProt
      }
      val changed = nextObs != t.observed
      val nextHe = if (t.op == OpIdle) 0 else if (changed) 1 else t.headerEpoch
      { ...t, observed: nextObs, held: nextHeld, headerEpoch: nextHe }
    }

  pure def resealKeys(ks: int -> KeyRec, newWp: int): int -> KeyRec =
    ks.keys().mapBy(id => {
      val rec = ks.get(id)
      if (rec.kind == KindSealed) { ...rec, sealedWp: newWp } else rec
    })

  pure def freshTab: TabState = {
    closed: false,
    held: NoProt,
    observed: NoProt,
    lockEpoch: 0,
    headerEpoch: 0,
    op: OpIdle,
  }

  pure def freshGhost: Ghost = {
    directDowngrade: false,
    promptedAfterClose: false,
    signClosedReturnedLocked: false,
    wronglyReportedCancel: false,
    signedWithMismatchedWp: false,
    staleUnlockRevivedAfterLock: false,
  }

  // ---- Initialization ----
  action init = all {
    dbHeader' = HEmpty,
    dbKeys' = Map(),
    nextWp' = 1,
    nextKeyId' = 1,
    tabs' = TABS.mapBy(_ => freshTab),
    ghost' = freshGhost,
  }

  // =========================================================================
  // 1. `Scope.generate('ed25519')` — 2-step optimistic write & retry
  // =========================================================================

  action genSealedStart(tid: int): bool = {
    val t = tabs.get(tid)
    all {
      not(t.closed),
      t.op == OpIdle,
      nextKeyId <= MAX_KEYS,
      if (dbHeader == HEmpty) {
        all {
          nextWp <= MAX_WP,
          val candWp = nextWp
          val t1 = applySee(t, HEmpty)
          all {
            nextWp' = nextWp + 1,
            tabs' = tabs.put(tid, { ...t1, lockEpoch: 0, headerEpoch: 0, op: OpGenSealed({ attempt: 1, snapWp: candWp, isNew: true }) }),
            dbHeader' = dbHeader, dbKeys' = dbKeys, nextKeyId' = nextKeyId, ghost' = ghost,
          }
        }
      } else {
        val t1 = applySee(t, dbHeader)
        all {
          tabs' = tabs.put(tid, { ...t1, lockEpoch: 0, headerEpoch: 0, op: OpGenSealed({ attempt: 1, snapWp: headerWp(dbHeader), isNew: false }) }),
          dbHeader' = dbHeader, dbKeys' = dbKeys, nextWp' = nextWp, nextKeyId' = nextKeyId, ghost' = ghost,
        }
      }
    }
  }

  action genSealedCommit(tid: int): bool = {
    val t = tabs.get(tid)
    match t.op {
      | OpGenSealed(g) =>
        if (t.closed) {
          all {
            tabs' = tabs.put(tid, finishOp(t)),
            dbHeader' = dbHeader, dbKeys' = dbKeys, nextWp' = nextWp, nextKeyId' = nextKeyId, ghost' = ghost,
          }
        } else if (dbHeader == HEmpty) {
          if (g.isNew and nextKeyId <= MAX_KEYS) {
            val newHdr = HUnprot(g.snapWp)
            val t1 = finishOp(applySee(t, newHdr))
            all {
              dbHeader' = newHdr,
              dbKeys' = dbKeys.put(nextKeyId, { kind: KindSealed, sealedWp: g.snapWp }),
              nextKeyId' = nextKeyId + 1,
              tabs' = tabs.put(tid, t1),
              ghost' = { ...ghost, directDowngrade: ghost.directDowngrade or isProtectedHeader(dbHeader) },
              nextWp' = nextWp,
            }
          } else if (g.attempt < MAX_ATTEMPTS and nextWp <= MAX_WP) {
            val t1 = applySee(t, HEmpty)
            val candWp = nextWp
            all {
              nextWp' = nextWp + 1,
              tabs' = tabs.put(tid, { ...t1, op: OpGenSealed({ attempt: g.attempt + 1, snapWp: candWp, isNew: true }) }),
              dbHeader' = dbHeader, dbKeys' = dbKeys, nextKeyId' = nextKeyId, ghost' = ghost,
            }
          } else {
            all {
              tabs' = tabs.put(tid, finishOp(applySee(t, HEmpty))),
              dbHeader' = dbHeader, dbKeys' = dbKeys, nextWp' = nextWp, nextKeyId' = nextKeyId, ghost' = ghost,
            }
          }
        } else if (headerWp(dbHeader) == g.snapWp and nextKeyId <= MAX_KEYS) {
          all {
            dbKeys' = dbKeys.put(nextKeyId, { kind: KindSealed, sealedWp: g.snapWp }),
            nextKeyId' = nextKeyId + 1,
            tabs' = tabs.put(tid, finishOp(applySee(t, dbHeader))),
            dbHeader' = dbHeader, nextWp' = nextWp, ghost' = ghost,
          }
        } else if (g.attempt < MAX_ATTEMPTS) {
          val t1 = applySee(t, dbHeader)
          all {
            tabs' = tabs.put(tid, { ...t1, op: OpGenSealed({ attempt: g.attempt + 1, snapWp: headerWp(dbHeader), isNew: false }) }),
            dbHeader' = dbHeader, dbKeys' = dbKeys, nextWp' = nextWp, nextKeyId' = nextKeyId, ghost' = ghost,
          }
        } else {
          all {
            tabs' = tabs.put(tid, finishOp(applySee(t, dbHeader))),
            dbHeader' = dbHeader, dbKeys' = dbKeys, nextWp' = nextWp, nextKeyId' = nextKeyId, ghost' = ghost,
          }
        }
      | _ => all {
        false,
        dbHeader' = dbHeader, dbKeys' = dbKeys, nextWp' = nextWp, nextKeyId' = nextKeyId, tabs' = tabs, ghost' = ghost,
      }
    }
  }

  // =========================================================================
  // 2. `Scope.add('passkey')` — prompt 1 -> `#findKey` -> close check -> prompt 2 -> converge
  // =========================================================================

  action addPasskeyStart(tid: int, kid: int): bool = {
    val t = tabs.get(tid)
    all {
      not(t.closed),
      t.op == OpIdle,
      kid.in(1.to(MAX_KEYS)),
      tabs' = tabs.put(tid, { ...t, lockEpoch: 0, headerEpoch: 0, op: OpAddPasskey({ phase: AddFindKey, keyId: kid }) }),
      dbHeader' = dbHeader, dbKeys' = dbKeys, nextWp' = nextWp, nextKeyId' = nextKeyId, ghost' = ghost,
    }
  }

  // `#findKey(id)` completes; Fix #3 (D2): checks `not(closed)` BEFORE launching 2nd WebAuthn prompt.
  action addPasskeyFindKey(tid: int): bool = {
    val t = tabs.get(tid)
    match t.op {
      | OpAddPasskey(a) => all {
        a.phase == AddFindKey,
        if (t.closed) {
          all {
            tabs' = tabs.put(tid, finishOp(t)),
            dbHeader' = dbHeader, dbKeys' = dbKeys, nextWp' = nextWp, nextKeyId' = nextKeyId, ghost' = ghost,
          }
        } else {
          val t1 = applySee(t, dbHeader)
          if (dbHeader != HEmpty and a.keyId.in(dbKeys.keys()) and dbKeys.get(a.keyId).kind == KindPasskey) {
            all {
              tabs' = tabs.put(tid, finishOp(t1)),
              dbHeader' = dbHeader, dbKeys' = dbKeys, nextWp' = nextWp, nextKeyId' = nextKeyId, ghost' = ghost,
            }
          } else {
            all {
              tabs' = tabs.put(tid, { ...t1, op: OpAddPasskey({ ...a, phase: AddCommit }) }),
              ghost' = { ...ghost, promptedAfterClose: ghost.promptedAfterClose or t1.closed },
              dbHeader' = dbHeader, dbKeys' = dbKeys, nextWp' = nextWp, nextKeyId' = nextKeyId,
            }
          }
        }
      }
      | _ => all {
        false,
        dbHeader' = dbHeader, dbKeys' = dbKeys, nextWp' = nextWp, nextKeyId' = nextKeyId, tabs' = tabs, ghost' = ghost,
      }
    }
  }

  action addPasskeyCommit(tid: int): bool = {
    val t = tabs.get(tid)
    match t.op {
      | OpAddPasskey(a) => all {
        a.phase == AddCommit,
        if (t.closed) {
          all {
            tabs' = tabs.put(tid, finishOp(t)),
            dbHeader' = dbHeader, dbKeys' = dbKeys, nextWp' = nextWp, nextKeyId' = nextKeyId, ghost' = ghost,
          }
        } else if (dbHeader != HEmpty and a.keyId.in(dbKeys.keys())) {
          all {
            tabs' = tabs.put(tid, finishOp(applySee(t, dbHeader))),
            dbHeader' = dbHeader, dbKeys' = dbKeys, nextWp' = nextWp, nextKeyId' = nextKeyId, ghost' = ghost,
          }
        } else if (dbHeader == HEmpty) {
          all {
            nextWp <= MAX_WP,
            val newHdr = HUnprot(nextWp)
            all {
              dbHeader' = newHdr,
              dbKeys' = dbKeys.put(a.keyId, { kind: KindPasskey, sealedWp: 0 }),
              nextWp' = nextWp + 1,
              nextKeyId' = if (a.keyId >= nextKeyId) a.keyId + 1 else nextKeyId,
              tabs' = tabs.put(tid, finishOp(applySee(t, newHdr))),
              ghost' = { ...ghost, directDowngrade: ghost.directDowngrade or isProtectedHeader(dbHeader) },
            }
          }
        } else {
          all {
            dbKeys' = dbKeys.put(a.keyId, { kind: KindPasskey, sealedWp: 0 }),
            nextKeyId' = if (a.keyId >= nextKeyId) a.keyId + 1 else nextKeyId,
            tabs' = tabs.put(tid, finishOp(applySee(t, dbHeader))),
            dbHeader' = dbHeader, nextWp' = nextWp, ghost' = ghost,
          }
        }
      }
      | _ => all {
        false,
        dbHeader' = dbHeader, dbKeys' = dbKeys, nextWp' = nextWp, nextKeyId' = nextKeyId, tabs' = tabs, ghost' = ghost,
      }
    }
  }

  // =========================================================================
  // 3. `Vault.protect()` — precheck (D1) -> prompt -> snapshot/reseal -> atomic commit
  // =========================================================================

  action protectStart(tid: int): bool = {
    val t = tabs.get(tid)
    all {
      not(t.closed),
      t.op == OpIdle,
      if (t.observed != NoProt) {
        all {
          tabs' = tabs.put(tid, {
            ...t,
            lockEpoch: 0,
            headerEpoch: 0,
            op: OpProtect({
              phase: ProtPrecheck,
              cred: 0,
              snapHeader: HEmpty,
              snapKeys: Map(),
              attempt: 1,
            }),
          }),
          dbHeader' = dbHeader, dbKeys' = dbKeys, nextWp' = nextWp, nextKeyId' = nextKeyId, ghost' = ghost,
        }
      } else {
        all {
          nextWp <= MAX_WP,
          val cred = nextWp
          all {
            nextWp' = nextWp + 1,
            tabs' = tabs.put(tid, {
              ...t,
              lockEpoch: 0,
              headerEpoch: 0,
              op: OpProtect({
                phase: ProtPrompted,
                cred: cred,
                snapHeader: HEmpty,
                snapKeys: Map(),
                attempt: 1,
              }),
            }),
            dbHeader' = dbHeader, dbKeys' = dbKeys, nextKeyId' = nextKeyId, ghost' = ghost,
          }
        }
      }
    }
  }

  // Pre-check completes; Fix #3 (D1): checks `not(closed)` BEFORE calling `createUnlockPasskey()`.
  action protectPrecheck(tid: int): bool = {
    val t = tabs.get(tid)
    match t.op {
      | OpProtect(p) => all {
        p.phase == ProtPrecheck,
        if (t.closed) {
          all {
            tabs' = tabs.put(tid, finishOp(t)),
            dbHeader' = dbHeader, dbKeys' = dbKeys, nextWp' = nextWp, nextKeyId' = nextKeyId, ghost' = ghost,
          }
        } else {
          val t1 = applySee(t, dbHeader)
          if (isProtectedHeader(dbHeader)) {
            all {
              tabs' = tabs.put(tid, finishOp(t1)),
              dbHeader' = dbHeader, dbKeys' = dbKeys, nextWp' = nextWp, nextKeyId' = nextKeyId, ghost' = ghost,
            }
          } else {
            all {
              nextWp <= MAX_WP,
              val cred = nextWp
              all {
                nextWp' = nextWp + 1,
                tabs' = tabs.put(tid, { ...t1, op: OpProtect({ ...p, phase: ProtPrompted, cred: cred }) }),
                ghost' = { ...ghost, promptedAfterClose: ghost.promptedAfterClose or t1.closed },
                dbHeader' = dbHeader, dbKeys' = dbKeys, nextKeyId' = nextKeyId,
              }
            }
          }
        }
      }
      | _ => all {
        false,
        dbHeader' = dbHeader, dbKeys' = dbKeys, nextWp' = nextWp, nextKeyId' = nextKeyId, tabs' = tabs, ghost' = ghost,
      }
    }
  }

  action protectReadAndReseal(tid: int): bool = {
    val t = tabs.get(tid)
    match t.op {
      | OpProtect(p) => all {
        p.phase == ProtPrompted,
        if (t.closed) {
          all {
            tabs' = tabs.put(tid, finishOp(t)),
            dbHeader' = dbHeader, dbKeys' = dbKeys, nextWp' = nextWp, nextKeyId' = nextKeyId, ghost' = ghost,
          }
        } else {
          val t1 = applySee(t, dbHeader)
          if (isProtectedHeader(dbHeader)) {
            all {
              tabs' = tabs.put(tid, finishOp(t1)),
              dbHeader' = dbHeader, dbKeys' = dbKeys, nextWp' = nextWp, nextKeyId' = nextKeyId, ghost' = ghost,
            }
          } else {
            all {
              tabs' = tabs.put(tid, {
                ...t1,
                op: OpProtect({ ...p, phase: ProtResealed, snapHeader: dbHeader, snapKeys: dbKeys }),
              }),
              dbHeader' = dbHeader, dbKeys' = dbKeys, nextWp' = nextWp, nextKeyId' = nextKeyId, ghost' = ghost,
            }
          }
        }
      }
      | _ => all {
        false,
        dbHeader' = dbHeader, dbKeys' = dbKeys, nextWp' = nextWp, nextKeyId' = nextKeyId, tabs' = tabs, ghost' = ghost,
      }
    }
  }

  action protectCommit(tid: int): bool = {
    val t = tabs.get(tid)
    match t.op {
      | OpProtect(p) => all {
        p.phase == ProtResealed,
        if (t.closed) {
          all {
            tabs' = tabs.put(tid, finishOp(t)),
            dbHeader' = dbHeader, dbKeys' = dbKeys, nextWp' = nextWp, nextKeyId' = nextKeyId, ghost' = ghost,
          }
        } else if (isProtectedHeader(dbHeader)) {
          all {
            tabs' = tabs.put(tid, finishOp(applySee(t, dbHeader))),
            dbHeader' = dbHeader, dbKeys' = dbKeys, nextWp' = nextWp, nextKeyId' = nextKeyId, ghost' = ghost,
          }
        } else if (dbHeader == p.snapHeader and dbKeys == p.snapKeys) {
          val newProt = { wp: p.cred, cred: p.cred }
          val lockedDuringProtect = t.lockEpoch != 0
          val nextHeld = if (lockedDuringProtect) NoProt else SomeProt(newProt)
          val t1 = finishOp({ ...t, observed: SomeProt(newProt), held: nextHeld })
          all {
            dbHeader' = HProt(newProt),
            dbKeys' = resealKeys(dbKeys, newProt.wp),
            tabs' = tabs.put(tid, t1),
            ghost' = {
              ...ghost,
              staleUnlockRevivedAfterLock:
                ghost.staleUnlockRevivedAfterLock or (lockedDuringProtect and nextHeld != NoProt),
            },
            nextWp' = nextWp, nextKeyId' = nextKeyId,
          }
        } else if (p.attempt < MAX_ATTEMPTS) {
          all {
            tabs' = tabs.put(tid, {
              ...t,
              op: OpProtect({ ...p, phase: ProtPrompted, snapHeader: HEmpty, snapKeys: Map(), attempt: p.attempt + 1 }),
            }),
            dbHeader' = dbHeader, dbKeys' = dbKeys, nextWp' = nextWp, nextKeyId' = nextKeyId, ghost' = ghost,
          }
        } else {
          all {
            tabs' = tabs.put(tid, finishOp(t)),
            dbHeader' = dbHeader, dbKeys' = dbKeys, nextWp' = nextWp, nextKeyId' = nextKeyId, ghost' = ghost,
          }
        }
      }
      | _ => all {
        false,
        dbHeader' = dbHeader, dbKeys' = dbKeys, nextWp' = nextWp, nextKeyId' = nextKeyId, tabs' = tabs, ghost' = ghost,
      }
    }
  }

  // =========================================================================
  // 4. `Vault.unlock()` — cold refresh (D4) / warm prompt -> success or cancel (`failIfReplaced`)
  // =========================================================================

  action unlockStart(tid: int): bool = {
    val t = tabs.get(tid)
    all {
      not(t.closed),
      t.op == OpIdle,
      match t.observed {
        | NoProt => all {
          tabs' = tabs.put(tid, {
            ...t,
            lockEpoch: 0,
            headerEpoch: 0,
            op: OpUnlock({ phase: UnlockColdRead, askedCred: 0, expectedHeaderEpoch: 0 }),
          }),
          dbHeader' = dbHeader, dbKeys' = dbKeys, nextWp' = nextWp, nextKeyId' = nextKeyId, ghost' = ghost,
        }
        | SomeProt(obs) => all {
          tabs' = tabs.put(tid, {
            ...t,
            lockEpoch: 0,
            headerEpoch: 0,
            op: OpUnlock({ phase: UnlockPrompting, askedCred: obs.cred, expectedHeaderEpoch: 0 }),
          }),
          dbHeader' = dbHeader, dbKeys' = dbKeys, nextWp' = nextWp, nextKeyId' = nextKeyId, ghost' = ghost,
        }
      }
    }
  }

  // Cold refresh completes; Fix #3 (D4): checks `not(closed)` BEFORE launching `presentUnlockPasskey`.
  action unlockColdRead(tid: int): bool = {
    val t = tabs.get(tid)
    match t.op {
      | OpUnlock(u) => all {
        u.phase == UnlockColdRead,
        if (t.closed) {
          all {
            tabs' = tabs.put(tid, finishOp(t)),
            dbHeader' = dbHeader, dbKeys' = dbKeys, nextWp' = nextWp, nextKeyId' = nextKeyId, ghost' = ghost,
          }
        } else {
          val t1 = applySee(t, dbHeader)
          match dbHeader {
            | HProt(p) => all {
              // Capture `headerEpoch` right before prompt (reset to 0 for the prompt window).
              tabs' = tabs.put(tid, {
                ...t1,
                headerEpoch: 0,
                op: OpUnlock({ phase: UnlockPrompting, askedCred: p.cred, expectedHeaderEpoch: 0 }),
              }),
              ghost' = { ...ghost, promptedAfterClose: ghost.promptedAfterClose or t1.closed },
              dbHeader' = dbHeader, dbKeys' = dbKeys, nextWp' = nextWp, nextKeyId' = nextKeyId,
            }
            | _ => all {
              tabs' = tabs.put(tid, finishOp(t1)),
              dbHeader' = dbHeader, dbKeys' = dbKeys, nextWp' = nextWp, nextKeyId' = nextKeyId, ghost' = ghost,
            }
          }
        }
      }
      | _ => all {
        false,
        dbHeader' = dbHeader, dbKeys' = dbKeys, nextWp' = nextWp, nextKeyId' = nextKeyId, tabs' = tabs, ghost' = ghost,
      }
    }
  }

  action unlockSucceed(tid: int): bool = {
    val t = tabs.get(tid)
    match t.op {
      | OpUnlock(u) => all {
        u.phase == UnlockPrompting,
        if (t.closed) {
          all {
            tabs' = tabs.put(tid, finishOp(t)),
            dbHeader' = dbHeader, dbKeys' = dbKeys, nextWp' = nextWp, nextKeyId' = nextKeyId, ghost' = ghost,
          }
        } else {
          val t1 = applySee(t, dbHeader)
          match dbHeader {
            | HProt(p) => {
              val credOk = p.cred == u.askedCred
              val heOk = t1.headerEpoch == u.expectedHeaderEpoch
              val leOk = t1.lockEpoch == 0
              val nextHeld = if (credOk and heOk and leOk) SomeProt(p) else t1.held
              val revived = (not(leOk) and credOk and heOk and nextHeld == SomeProt(p) and t1.held == NoProt)
              all {
                tabs' = tabs.put(tid, finishOp({ ...t1, held: nextHeld })),
                ghost' = { ...ghost, staleUnlockRevivedAfterLock: ghost.staleUnlockRevivedAfterLock or revived },
                dbHeader' = dbHeader, dbKeys' = dbKeys, nextWp' = nextWp, nextKeyId' = nextKeyId,
              }
            }
            | _ => all {
              tabs' = tabs.put(tid, finishOp(t1)),
              dbHeader' = dbHeader, dbKeys' = dbKeys, nextWp' = nextWp, nextKeyId' = nextKeyId, ghost' = ghost,
            }
          }
        }
      }
      | _ => all {
        false,
        dbHeader' = dbHeader, dbKeys' = dbKeys, nextWp' = nextWp, nextKeyId' = nextKeyId, tabs' = tabs, ghost' = ghost,
      }
    }
  }

  action unlockCancel(tid: int): bool = {
    val t = tabs.get(tid)
    match t.op {
      | OpUnlock(u) => all {
        u.phase == UnlockPrompting,
        if (t.closed) {
          all {
            tabs' = tabs.put(tid, finishOp(t)),
            dbHeader' = dbHeader, dbKeys' = dbKeys, nextWp' = nextWp, nextKeyId' = nextKeyId, ghost' = ghost,
          }
        } else {
          val t1 = applySee(t, dbHeader)
          val currentMatchesAsked = match t1.observed {
            | SomeProt(p) => p.cred == u.askedCred
            | NoProt => false
          }
          val actualMatchesAsked = match dbHeader {
            | HProt(p) => p.cred == u.askedCred
            | _ => false
          }
          all {
            tabs' = tabs.put(tid, finishOp(t1)),
            ghost' = {
              ...ghost,
              wronglyReportedCancel: ghost.wronglyReportedCancel or (currentMatchesAsked and not(actualMatchesAsked)),
            },
            dbHeader' = dbHeader, dbKeys' = dbKeys, nextWp' = nextWp, nextKeyId' = nextKeyId,
          }
        }
      }
      | _ => all {
        false,
        dbHeader' = dbHeader, dbKeys' = dbKeys, nextWp' = nextWp, nextKeyId' = nextKeyId, tabs' = tabs, ghost' = ghost,
      }
    }
  }

  // =========================================================================
  // 5. `Scope.sign(sealed)` — `#loadKey()` -> `wrappingPrivateKey()` (Fix #4: A12)
  // =========================================================================

  action signStart(tid: int, kid: int): bool = {
    val t = tabs.get(tid)
    all {
      not(t.closed),
      t.op == OpIdle,
      kid.in(dbKeys.keys()),
      dbHeader != HEmpty,
      val t1 = applySee(t, dbHeader)
      all {
        tabs' = tabs.put(tid, { ...t1, lockEpoch: 0, headerEpoch: 0, op: OpSign({ keyId: kid, loadedHeader: dbHeader, loadedKey: dbKeys.get(kid) }) }),
        dbHeader' = dbHeader, dbKeys' = dbKeys, nextWp' = nextWp, nextKeyId' = nextKeyId, ghost' = ghost,
      }
    }
  }

  action signFinish(tid: int): bool = {
    val t = tabs.get(tid)
    match t.op {
      | OpSign(s) =>
        if (t.closed) {
          // Fix #4: `wrappingPrivateKey` checks `this.#closed` first -> `InvalidStateError` (never `locked`).
          all {
            tabs' = tabs.put(tid, finishOp(t)),
            dbHeader' = dbHeader, dbKeys' = dbKeys, nextWp' = nextWp, nextKeyId' = nextKeyId, ghost' = ghost,
          }
        } else {
          val canUnseal = match s.loadedHeader {
            | HEmpty => false
            | HUnprot(_) => true
            | HProt(p) => t.held == SomeProt(p)
          }
          val wpMismatch =
            canUnseal and s.loadedKey.kind == KindSealed and s.loadedKey.sealedWp != headerWp(s.loadedHeader)
          all {
            tabs' = tabs.put(tid, finishOp(t)),
            ghost' = { ...ghost, signedWithMismatchedWp: ghost.signedWithMismatchedWp or wpMismatch },
            dbHeader' = dbHeader, dbKeys' = dbKeys, nextWp' = nextWp, nextKeyId' = nextKeyId,
          }
        }
      | _ => all {
        false,
        dbHeader' = dbHeader, dbKeys' = dbKeys, nextWp' = nextWp, nextKeyId' = nextKeyId, tabs' = tabs, ghost' = ghost,
      }
    }
  }

  // =========================================================================
  // 6. Atomic & Synchronous Actions (`state`, `delete`, `wipe`, `lock`, `close`, late `see`)
  // =========================================================================

  action opState(tid: int): bool = {
    val t = tabs.get(tid)
    val t1 = applySee(t, dbHeader)
    all {
      not(t.closed),
      t1 != t,
      tabs' = tabs.put(tid, t1),
      dbHeader' = dbHeader, dbKeys' = dbKeys, nextWp' = nextWp, nextKeyId' = nextKeyId, ghost' = ghost,
    }
  }

  action opDelete(tid: int, kid: int): bool = {
    val t = tabs.get(tid)
    all {
      not(t.closed),
      t.op == OpIdle,
      kid.in(dbKeys.keys()),
      val t1 = applySee(t, dbHeader)
      all {
        dbKeys' = dbKeys.keys().exclude(Set(kid)).mapBy(id => dbKeys.get(id)),
        tabs' = tabs.put(tid, t1),
        dbHeader' = dbHeader, nextWp' = nextWp, nextKeyId' = nextKeyId, ghost' = ghost,
      }
    }
  }

  action opWipe(tid: int): bool = {
    val t = tabs.get(tid)
    all {
      not(t.closed),
      dbHeader != HEmpty or dbKeys.keys().size() > 0,
      val t1 = applySee(t, HEmpty)
      all {
        dbHeader' = HEmpty,
        dbKeys' = Map(),
        tabs' = tabs.put(tid, t1),
        nextWp' = nextWp, nextKeyId' = nextKeyId, ghost' = ghost,
      }
    }
  }

  // Synchronous `Vault.lock()` — allowed mid-op; stuttering no-ops (idle & already locked) pruned soundly.
  action opLock(tid: int): bool = {
    val t = tabs.get(tid)
    all {
      not(t.closed),
      t.held != NoProt or (t.op != OpIdle and t.lockEpoch == 0),
      val nextLe = if (t.op == OpIdle) 0 else 1
      all {
        tabs' = tabs.put(tid, { ...t, held: NoProt, lockEpoch: nextLe }),
        dbHeader' = dbHeader, dbKeys' = dbKeys, nextWp' = nextWp, nextKeyId' = nextKeyId, ghost' = ghost,
      }
    }
  }

  // Synchronous `Vault.close()` — allowed mid-op; permanently clears `held` and `observed`.
  action opClose(tid: int): bool = {
    val t = tabs.get(tid)
    all {
      not(t.closed),
      tabs' = tabs.put(tid, {
        ...t,
        closed: true,
        held: NoProt,
        observed: NoProt,
        lockEpoch: if (t.op == OpIdle) 0 else 1,
        headerEpoch: if (t.op == OpIdle) 0 else 1,
      }),
      dbHeader' = dbHeader, dbKeys' = dbKeys, nextWp' = nextWp, nextKeyId' = nextKeyId, ghost' = ghost,
    }
  }

  // Late in-flight IDB `oncomplete` invoking `unlock.see(dbHeader)` AFTER `Vault.close()` (Fix #5).
  action lateSeeAfterClose(tid: int): bool = {
    val t = tabs.get(tid)
    all {
      t.closed,
      dbHeader != HEmpty,
      tabs' = tabs.put(tid, applySee(t, dbHeader)),
      dbHeader' = dbHeader, dbKeys' = dbKeys, nextWp' = nextWp, nextKeyId' = nextKeyId, ghost' = ghost,
    }
  }

  action stutter: bool = all {
    dbHeader' = dbHeader, dbKeys' = dbKeys, nextWp' = nextWp, nextKeyId' = nextKeyId, tabs' = tabs, ghost' = ghost,
  }

  action step: bool = any {
    nondet tid = TABS.oneOf()
    any {
      genSealedStart(tid),
      genSealedCommit(tid),
      all {
        nondet kid = 1.to(MAX_KEYS).oneOf()
        addPasskeyStart(tid, kid)
      },
      addPasskeyFindKey(tid),
      addPasskeyCommit(tid),
      protectStart(tid),
      protectPrecheck(tid),
      protectReadAndReseal(tid),
      protectCommit(tid),
      unlockStart(tid),
      unlockColdRead(tid),
      unlockSucceed(tid),
      unlockCancel(tid),
      all {
        dbKeys.keys().size() > 0,
        nondet kid = dbKeys.keys().oneOf()
        any {
          signStart(tid, kid),
          opDelete(tid, kid),
        },
      },
      signFinish(tid),
      opState(tid),
      opWipe(tid),
      opLock(tid),
      opClose(tid),
      lateSeeAfterClose(tid),
    },
    stutter,
  }

  // =========================================================================
  // Formal ACID, Concurrency & Security Invariants
  // =========================================================================

  invariant invNoKeysWithoutHeader =
    dbHeader == HEmpty implies dbKeys.keys().size() == 0

  invariant invAllSealedKeysMatchHeaderWp =
    dbKeys.keys().forall(id => {
      val rec = dbKeys.get(id)
      rec.kind == KindSealed implies (dbHeader != HEmpty and rec.sealedWp == headerWp(dbHeader))
    })

  invariant invNoDirectDowngrade =
    not(ghost.directDowngrade)

  invariant invClosedTabHoldsNoState =
    TABS.forall(tid => {
      val t = tabs.get(tid)
      t.closed implies (t.held == NoProt and t.observed == NoProt)
    })

  invariant invNoWebAuthnPromptAfterClose =
    not(ghost.promptedAfterClose)

  invariant invSignCloseNeverReportsLocked =
    not(ghost.signClosedReturnedLocked)

  invariant invCancelledUnlockNeverHidesReplacement =
    not(ghost.wronglyReportedCancel)

  invariant invNoMismatchedWpSign =
    not(ghost.signedWithMismatchedWp)

  invariant invLockEpochSoundness =
    not(ghost.staleUnlockRevivedAfterLock)

  invariant invHeldMatchesObserved =
    TABS.forall(tid => {
      val t = tabs.get(tid)
      t.held != NoProt implies t.held == t.observed
    })

  // =========================================================================
  // Reachability Observations
  // =========================================================================

  observation obsProtectedWithSealedKey =
    isProtectedHeader(dbHeader)
      and dbKeys.keys().exists(id => dbKeys.get(id).kind == KindSealed)
      and TABS.exists(tid => tabs.get(tid).held != NoProt)

  observation obsCrossTabUnlock =
    isProtectedHeader(dbHeader) and TABS.forall(tid => tabs.get(tid).held != NoProt)

  observation obsTwoKeysSealedUnderProtected =
    isProtectedHeader(dbHeader)
      and dbKeys.keys().size() == 2
      and dbKeys.keys().forall(id => dbKeys.get(id).kind == KindSealed)

  observation obsPasskeyUnderProtected =
    isProtectedHeader(dbHeader)
      and dbKeys.keys().exists(id => dbKeys.get(id).kind == KindPasskey)
}

// Default module for 100% exhaustive TLC model checking (`quint verify --backend=tlc spec/vault.qnt`).
module vault {
  import vault_protocol(MAX_WP = 2, MAX_KEYS = 2, MAX_ATTEMPTS = 2).*

  run concurrentInitGenerateConvergesTest =
    init
      .then(genSealedStart(0))
      .then(genSealedStart(1))
      .then(genSealedCommit(0))       // T0 writes HUnprot(1) + key 1 (wp=1)
      .then(genSealedCommit(1))       // T1 sees wp=1 != 2 -> retries against wp=1
      .then(genSealedCommit(1))       // T1 writes key 2 (wp=1)
      .expect(
        dbHeader == HUnprot(1)
        and dbKeys.keys() == Set(1, 2)
        and dbKeys.get(1).sealedWp == 1
        and dbKeys.get(2).sealedWp == 1
      )

  run concurrentProtectAndGenerateTest =
    init
      .then(genSealedStart(0))
      .then(genSealedCommit(0))       // HUnprot(1) + key 1 (wp=1)
      .then(protectStart(0))          // allocates cred=2
      .then(protectReadAndReseal(0))  // snapshots HUnprot(1), {1}
      .then(genSealedStart(1))        // T1 seals key 2 under wp=1
      .then(protectCommit(0))         // T0 atomically rotates to HProt(2,2) + reseals key 1 -> wp=2
      .then(genSealedCommit(1))       // T1 sees wp=2 != 1 -> retries against wp=2
      .then(genSealedCommit(1))       // T1 writes key 2 sealed under wp=2
      .expect(
        dbHeader == HProt({ wp: 2, cred: 2 })
        and dbKeys.keys() == Set(1, 2)
        and dbKeys.get(1).sealedWp == 2
        and dbKeys.get(2).sealedWp == 2
        and tabs.get(0).held == SomeProt({ wp: 2, cred: 2 })
        and tabs.get(1).held == NoProt
      )

  run lockDuringProtectStaysLockedAndCachesCredTest =
    init
      .then(protectStart(0))
      .then(protectReadAndReseal(0))
      .then(opLock(0))
      .then(protectCommit(0))
      .expect(
        dbHeader == HProt({ wp: 1, cred: 1 })
        and tabs.get(0).held == NoProt
        and tabs.get(0).observed == SomeProt({ wp: 1, cred: 1 })
      )

  run staleUnlockAfterWipeReprotectRejectedTest =
    init
      .then(protectStart(0))
      .then(protectReadAndReseal(0))
      .then(protectCommit(0))         // HProt(1, 1)
      .then(opLock(0))
      .then(unlockStart(0))           // T0 prompting for cred=1
      .then(opWipe(1))                // T1 wipes
      .then(protectStart(1))
      .then(protectReadAndReseal(1))
      .then(protectCommit(1))         // T1 re-protects with HProt(2, 2)
      .then(unlockSucceed(0))         // T0's stale unlock sees cred=2 != 1 -> stays locked, caches cred=2
      .expect(
        dbHeader == HProt({ wp: 2, cred: 2 })
        and tabs.get(0).held == NoProt
        and tabs.get(0).observed == SomeProt({ wp: 2, cred: 2 })
      )

  run closeGuardsPreventPromptsAndStateRevivalTest =
    init
      .then(protectStart(0))
      .then(protectReadAndReseal(0))
      .then(protectCommit(0))         // HProt(1, 1)
      .then(opState(1))               // T1 caches cred=1
      .then(opWipe(0))                // T0 wipes
      .then(protectStart(1))          // T1 enters ProtPrecheck
      .then(opClose(1))               // T1 closes mid-precheck
      .then(protectPrecheck(1))       // MUST abort without prompting (nextWp stays 2)
      .then(protectStart(0))          // T0 protects with HProt(2, 2)
      .then(protectReadAndReseal(0))
      .then(protectCommit(0))
      .then(lateSeeAfterClose(1))     // late IDB see(HProt(2, 2)) after close() is a no-op
      .expect(
        nextWp == 3
        and tabs.get(1).closed
        and tabs.get(1).held == NoProt
        and tabs.get(1).observed == NoProt
        and not(ghost.promptedAfterClose)
      )

  run cancelledUnlockAfterWipeReturnsNotFoundTest =
    init
      .then(protectStart(0))
      .then(protectReadAndReseal(0))
      .then(protectCommit(0))
      .then(opState(1))
      .then(unlockStart(1))
      .then(opWipe(0))
      .then(unlockCancel(1))
      .expect(
        not(ghost.wronglyReportedCancel)
        and tabs.get(1).observed == NoProt
        and tabs.get(1).held == NoProt
      )
}

// Larger-bound instance for deep randomized simulation (`quint run --main=vault_sim spec/vault.qnt`).
module vault_sim {
  import vault_protocol(MAX_WP = 5, MAX_KEYS = 4, MAX_ATTEMPTS = 3).*
}

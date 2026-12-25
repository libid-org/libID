// `@libid/vault` against a storage writer with no limits: before every step of the protocol
// (`protocol.qnt`), IndexedDB may hold any header and any key records at all. That covers swaps,
// partial edits, downgrades, eviction, malformed records, replays of older genuine vaults, and
// every order of putting things back, without listing them.
//
// The writer can copy what is public and make up the rest, but cannot make a header the user's
// passkey opens: `header_aad_authenticity`, proved in `crypto.spthy`.
module storage_writer {
  /** Header ids honest code draws from; reused once nothing refers to them. */
  const HEADER_IDS: Set[int]
  const KEY_IDS: Set[int]

  import protocol.* from "./protocol"

  pure val ATTACKER: int = 9

  pure def genuine(p: Prot): bool = p.wp == p.rest and p.wp != ATTACKER

  // Vault 1 with each half swapped or both, whole vaults, unprotected headers, nothing, garbage.
  pure val HEADERS: Set[Header] =
    HEADER_IDS.union(Set(ATTACKER)).map(id => HProt({ wp: id, rest: id }))
      .union(Set(
        HProt({ wp: ATTACKER, rest: 1 }),
        HProt({ wp: 1, rest: ATTACKER }),
        HUnprot(1),
        HUnprot(ATTACKER),
        HEmpty,
        HMalformed,
        HUnopenable
      ))

  var db: Db
  var tab: Tab
  var ghost: Ghost
  /** This object was unlocked since it last opened or wiped the vault. */
  var proven: bool

  action init: bool = all {
    db' = emptyDb,
    nondet requireProtection = Set(true, false).oneOf()
    tab' = open(requireProtection, emptyDb),
    ghost' = freshGhost(emptyDb),
    proven' = false,
  }

  action take(ev: Event, after: Step): bool = all {
    db' = after.db,
    tab' = after.tab,
    val g = audit(ghost, ev, only(tab, db), after)
    val stored = after.db.keys.keys().exclude(db.keys.keys()) != Set()
    val mine = match after.db.header { | HProt(p) => genuine(p) | _ => false }
    ghost' = {
      ...g,
      faults: if (proven and stored and not(mine)) g.faults.union(Set("stored a key for the writer")) else g.faults,
    },
    proven' = (after.tab.held != NoProt or (proven and after.tab.pinned != NoProt)),
  }

  action transaction(after: Step): bool = all { mayTransact(tab), take(EvTransaction, after) }
  action local(after: Tab): bool = take(EvLocal, only(after, db))

  def freshHeader(id: int): bool = not(id.in(tabHeaderIds(tab).union(dbHeaderIds(db))))

  /** Only an empty vault needs a new header to seal under. */
  def sealHeaderIds: Set[int] = if (db.header == HEmpty) HEADER_IDS else Set(0)

  // `close()` aborts a commit it overtakes; what it still did is for the audit to judge.
  action commit(after: Step): bool = if (tab.closed) take(EvLocal, after) else transaction(after)

  // ---- The tab ----
  action doState: bool = transaction(only(read(tab, db), db))
  action doSeal(id: int, header: int): bool = all {
    tab.write == WIdle,
    db.header == HEmpty implies freshHeader(header),
    transaction(only(seal(tab, db, id, Sealed, header), db)),
  }
  action doCommitKey: bool = all {
    match tab.write { | WStore(_) => true | _ => false },
    commit(commitKey(tab, db)),
  }
  action doProtectRead(live: bool): bool = all {
    mayProtect(tab),
    transaction(only(protectRead(tab, db, live), db)),
  }
  action doProtectCommit(header: int): bool = all {
    match tab.write { | WProtect(_) => true | _ => false },
    freshHeader(header),
    commit(protectCommit(tab, db, header)),
  }
  action doAdopt: bool = all {
    match tab.write { | WProtected(_) => true | _ => false },
    local(adopt(tab)),
  }
  action doUnlockStart: bool = all { mayUnlock(tab), local(unlockStart(tab)) }
  action doUnlockRead: bool = all {
    match tab.unlock { | URead(_) => true | UPrompt(_) => true | _ => false },
    transaction(unlockRead(tab, db)),
  }
  action doUnlockHold: bool = all {
    match tab.unlock { | UUnwrap(_) => true | _ => false },
    take(EvLocal, unlockHold(tab, db, match tab.unlock { | UUnwrap(u) => genuine(u.asked) | _ => false })),
  }
  action doDelete(id: int): bool = transaction(delete(tab, db, id))
  action doWipe: bool = all { mayTransact(tab), take(EvWipe, wipe(tab, db)) }
  action doLock: bool = all { not(tab.closed), take(EvLock, only(lock(tab), db)) }
  action doClose: bool = all { not(tab.closed), take(EvClose, only(close(tab), db)) }
  // The app opens a new `Vault`, which trusts whatever storage holds by then.
  action doReopen: bool = all {
    tab.closed,
    db.header != HUnopenable,
    db' = db,
    tab' = open(tab.requireProtection, db),
    ghost' = { ...freshGhost(db), faults: ghost.faults },
    proven' = false,
  }

  // ---- The storage writer ----
  // Sealed to the header in storage, whose public key it can read, or to another one.
  def keyRecords: Set[KeyRec] = Set(
    { kind: Sealed, to: headerId(db.header) },
    { kind: Sealed, to: ATTACKER },
    { kind: Passkey, to: 0 },
    { kind: Unreadable, to: 0 }
  )
  action writeHeader(header: Header): bool = all {
    db' = { ...db, header: header },
    tab' = tab,
    ghost' = ghost,
    proven' = proven,
  }
  action writeKey(id: int, key: KeyRec): bool = all {
    db' = { ...db, keys: db.keys.put(id, key) },
    tab' = tab,
    ghost' = ghost,
    proven' = proven,
  }
  action removeKey(id: int): bool = all {
    db' = { ...db, keys: db.keys.keys().exclude(Set(id)).mapBy(k => db.keys.get(k)) },
    tab' = tab,
    ghost' = ghost,
    proven' = proven,
  }

  // Each choice sits next to the action that uses it, to keep them from multiplying.
  action step: bool = any {
    doState,
    { nondet id = KEY_IDS.oneOf() nondet header = sealHeaderIds.oneOf() doSeal(id, header) },
    doCommitKey,
    { nondet live = Set(true, false).oneOf() doProtectRead(live) },
    { nondet header = HEADER_IDS.oneOf() doProtectCommit(header) },
    doAdopt,
    doUnlockStart,
    doUnlockRead,
    doUnlockHold,
    { nondet id = KEY_IDS.oneOf() doDelete(id) },
    doWipe,
    doLock,
    doClose,
    doReopen,
    { nondet header = HEADERS.oneOf() writeHeader(header) },
    { nondet id = KEY_IDS.oneOf() nondet key = keyRecords.oneOf() writeKey(id, key) },
    { nondet id = KEY_IDS.oneOf() removeKey(id) },
  }

  // =========================================================================
  // Security invariants
  // =========================================================================

  // Nothing is sealed to, written next to, or deleted beside any header but the pinned one, the pin
  // never moves, `lock()` always sticks, and `requireProtection` never stores a key unprotected.
  // Once unlocked, and also after `lock()`, keys go only to a vault the user's own passkey made.
  invariant invTabIsSound = tabIsSound(tab, ghost)

  // Even if the header pinned by `open()` was planted.
  invariant invUnlockedVaultIsGenuine = match tab.held {
    | NoProt => true
    | SomeProt(p) => genuine(p)
  }

  // =========================================================================
  // Reachability
  // =========================================================================

  observation obsUnlockedWithSealedKey =
    match tab.held {
      | SomeProt(p) => db.header == HProt(p) and db.keys.keys().exists(id => db.keys.get(id).to == p.wp)
      | NoProt => false
    }

  observation obsUnlockAskingForReplacedHeader =
    match tab.unlock {
      | UPrompt(p) => genuine(p) and isProt(db.header) and db.header != HProt(p)
      | _ => false
    }

  observation obsRequireProtectionSeals =
    tab.requireProtection and match tab.write { | WStore(w) => w.hdr == db.header | _ => false }

  // The documented limit: a fresh object pins whatever it finds, and only `unlock()` tells.
  observation obsPlantedHeaderPinned = match tab.pinned {
    | SomeProt(p) => not(genuine(p))
    | NoProt => false
  }
}

// Exhaustively checked: `quint verify --backend=tlc spec/adversary.qnt`.
module adversary {
  import protocol.* from "./protocol"
  import storage_writer(HEADER_IDS = Set(1, 2), KEY_IDS = Set(1)).*

  action start(requireProtection: bool): bool = all {
    db' = emptyDb,
    tab' = open(requireProtection, emptyDb),
    ghost' = freshGhost(emptyDb),
    proven' = false,
  }

  // Protects an empty vault with header 1 and stores key 1 in it.
  run protectedWithKey =
    start(false)
      .then(doProtectRead(true)).then(doProtectCommit(1)).then(doAdopt)
      .then(doSeal(1, 2)).then(doCommitKey)
      .expect(tab.held == SomeProt({ wp: 1, rest: 1 }) and db.keys.get(1) == { kind: Sealed, to: 1 })

  run swappedHeaderIsNeverWrittenToTest =
    protectedWithKey
      .then(writeHeader(HProt({ wp: ATTACKER, rest: ATTACKER })))
      .then(doSeal(2, 2))
      .expect(tab.write == WIdle and tab.held == NoProt and tab.pinned == SomeProt({ wp: 1, rest: 1 }))
      .then(doDelete(1)).expect(db.keys.keys() == Set(1))
      .then(doWipe).expect(db.header == HProt({ wp: ATTACKER, rest: ATTACKER }))

  run swapBetweenSealAndCommitTest =
    protectedWithKey
      .then(doSeal(2, 2))
      .then(writeHeader(HProt({ wp: ATTACKER, rest: 1 })))
      .then(doCommitKey)
      .expect(db.keys.keys() == Set(1) and tab.write == WIdle)

  run evictedVaultIsNotStartedOverTest =
    protectedWithKey
      .then(removeKey(1)).then(writeHeader(HEmpty))
      .then(doSeal(2, 2)).expect(tab.write == WIdle and db == emptyDb)
      .then(doClose).then(doReopen).then(doSeal(2, 2)).then(doCommitKey)
      .expect(db.header == HUnprot(2)) // without `requireProtection` a new object does start over

  run requireProtectionRefusesAfterEvictionTest =
    start(true)
      .then(doProtectRead(true)).then(doProtectCommit(1)).then(doAdopt)
      .then(writeHeader(HEmpty)).then(doClose).then(doReopen).then(doSeal(1, 2))
      .expect(tab.write == WIdle and db == emptyDb)

  run restoredHeaderStaysLockedTest =
    protectedWithKey
      .then(doLock).then(doUnlockStart).then(doUnlockRead)
      .then(writeHeader(HMalformed)).then(doState)
      .then(writeHeader(HProt({ wp: 1, rest: 1 })))
      .then(doUnlockHold).then(doState)
      .expect(tab.held == NoProt and tab.pinned == SomeProt({ wp: 1, rest: 1 }))

  run swapEndsUnlockInFlightTest =
    protectedWithKey
      .then(doLock).then(doUnlockStart)
      .then(writeHeader(HProt({ wp: ATTACKER, rest: ATTACKER })))
      .then(doUnlockRead).expect(tab.unlock == UIdle)
      .then(writeHeader(HProt({ wp: 1, rest: 1 }))).expect(tab.held == NoProt)

  run lockEndsUnlockOfUnlockedVaultTest =
    protectedWithKey
      .then(doUnlockStart).then(doLock).then(doUnlockRead)
      .expect(tab.unlock == UIdle and tab.held == NoProt)

  run keyOfAnotherVaultStopsProtectTest =
    start(false)
      .then(doSeal(1, 1)).then(doCommitKey)
      .then(writeHeader(HUnprot(ATTACKER)))
      .then(doProtectRead(true)).expect(tab.write == WIdle)

  run plantedHeaderNeverUnlocksTest =
    protectedWithKey
      .then(writeHeader(HProt({ wp: ATTACKER, rest: 1 })))
      .then(doClose).then(doReopen)
      .then(doUnlockStart).then(doUnlockRead).then(doUnlockHold)
      .expect(tab.held == NoProt)

  // `unlock()` still unwrapping when the same object wipes and protects again must not bring the
  // old header back as the pinned one.
  run staleUnlockAfterOwnWipeAndProtectTest =
    protectedWithKey
      .then(doLock).then(doUnlockStart).then(doUnlockRead)
      .then(doWipe)
      .then(doProtectRead(true)).then(doProtectCommit(2)).then(doAdopt)
      .then(doUnlockHold)
      .expect(tab.pinned == SomeProt({ wp: 2, rest: 2 }) and tab.held == tab.pinned)

  run unreadableKeyBlocksOnlyProtectTest =
    start(false)
      .then(doSeal(1, 1)).then(doCommitKey)
      .then(writeKey(2, { kind: Unreadable, to: 0 }))
      .then(doProtectRead(true)).expect(tab.write == WIdle)
      .then(doDelete(2))
      .then(doProtectRead(true)).then(doProtectCommit(2)).then(doAdopt)
      .expect(db.header == HProt({ wp: 2, rest: 2 }) and db.keys.keys() == Set(1))
}

// Larger bounds for random simulation: `quint run --main=adversary_sim spec/adversary.qnt`.
module adversary_sim {
  import storage_writer(HEADER_IDS = Set(1, 2, 3), KEY_IDS = Set(1, 2, 3)).*
}

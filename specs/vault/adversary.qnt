// `@libid/vault` against a storage writer with no limits: before every step of the protocol
// (`protocol.qnt`), IndexedDB may hold any header and any key records at all. That covers swaps,
// partial edits, downgrades, eviction, malformed records, replays of older genuine locks, and
// every order of putting things back, without listing them.
//
// The writer can copy what is public and make up the rest, but cannot set up a method that the
// user's passkey, or a password it does not know, opens: `header_aad_authenticity`, proved in
// `crypto.spthy`.
module storage_writer {
  /** Header ids honest code draws from; reused once nothing refers to them. */
  const HEADER_IDS: Set[int]
  const KEY_IDS: Set[int]
  /** Unlock methods a lock can have at once. */
  const SLOTS: Set[int]

  import protocol.* from "./protocol"

  pure val ATTACKER: int = 9

  /** Methods the user set up at some time, which the writer can store again, and one of its own. */
  pure val METHODS: Set[Method] =
    tuples(HEADER_IDS, SLOTS).map(((id, slot)) => { opens: id, slot: slot }).union(Set({ opens: 0, slot: 1 }))

  // Any lock with any unlock method, unprotected headers, nothing, garbage. One method at a time
  // is as good as any set of them: no step looks at more than one, and before the next step the
  // writer can store another.
  pure val HEADERS: Set[Header] =
    tuples(HEADER_IDS.union(Set(ATTACKER)), METHODS)
      .map(((id, method)) => HProt({ wp: id, methods: Set(method) }))
      .union(Set(
        HUnprot(1),
        HUnprot(ATTACKER),
        HEmpty,
        HMalformed,
        HUnopenable
      ))

  var db: Db
  var tab: Tab
  var ghost: Ghost
  /** This object was unlocked since it last opened or wiped the lock. */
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
    val mine = match after.db.header { | HProt(p) => p.wp != ATTACKER | _ => false }
    ghost' = {
      ...g,
      faults: if (proven and stored and not(mine)) g.faults.union(Set("stored a key for the writer")) else g.faults,
    },
    proven' = (after.tab.held != 0 or (proven and after.tab.pinned != 0)),
  }

  action transaction(after: Step): bool = all { mayTransact(tab), take(EvTransaction, after) }
  action local(after: Tab): bool = take(EvLocal, only(after, db))

  def freshHeader(id: int): bool = not(id.in(tabHeaderIds(tab).union(dbHeaderIds(db))))

  /** Only an empty lock needs a new header to seal under. */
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
  action doProtectCommit(header: int): bool = doProtectCommitWith(header, 0)
  // `passkey` is the key that the unlock method is too, or 0.
  action doProtectCommitWith(header: int, passkey: int): bool = all {
    match tab.write { | WProtect(_) => true | _ => false },
    freshHeader(header),
    commit(protectCommit(tab, db, header, passkey)),
  }
  action doAdopt: bool = all {
    match tab.write { | WProtected(_) => true | _ => false },
    local(adopt(tab)),
  }
  action doUnlockStart: bool = all { mayUnlock(tab), local(unlockStart(tab)) }
  action doUnlockRead(method: Method): bool = all {
    match tab.unlock { | URead(_) => true | UPrompt => true | _ => false },
    transaction(unlockRead(tab, db, method)),
  }
  action doUnlockHold: bool = all {
    match tab.unlock { | UUnwrap(_) => true | _ => false },
    take(EvLocal, unlockHold(tab, db)),
  }
  action doAddRead(method: Method): bool = all {
    mayAdd(tab),
    transaction(only(addRead(tab, db, method), db)),
  }
  action doAddCommit(slot: int, replaced: Method): bool = doAddCommitWith(slot, replaced, 0)
  action doAddCommitWith(slot: int, replaced: Method, passkey: int): bool = all {
    tab.adding != 0,
    not({ opens: tab.adding, slot: slot }.in(methodsOf(db.header))),
    commit(addCommit(tab, db, slot, replaced, passkey)),
  }
  action doRemoveMethod(method: Method): bool = transaction(removeMethod(tab, db, method))
  action doDelete(id: int): bool = transaction(delete(tab, db, id))
  action doWipe: bool = all { mayTransact(tab), take(EvWipe, wipe(tab, db)) }
  action doLock: bool = all { not(tab.closed), take(EvLock, only(lock(tab), db)) }
  action doClose: bool = all { not(tab.closed), take(EvClose, only(close(tab), db)) }
  // The app opens a new `Lock`, which trusts whatever storage holds by then.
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
    {
      nondet header = HEADER_IDS.oneOf()
      nondet passkey = KEY_IDS.union(Set(0)).oneOf()
      doProtectCommitWith(header, passkey)
    },
    doAdopt,
    doUnlockStart,
    { nondet method = METHODS.oneOf() doUnlockRead(method) },
    doUnlockHold,
    // Without room for another method, adding one would only leave the tab waiting.
    { nondet method = METHODS.oneOf() all { SLOTS.size() > 1, doAddRead(method) } },
    {
      nondet slot = SLOTS.oneOf()
      nondet replaced = METHODS.oneOf()
      nondet passkey = KEY_IDS.union(Set(0)).oneOf()
      doAddCommitWith(slot, replaced, passkey)
    },
    { nondet method = METHODS.oneOf() doRemoveMethod(method) },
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

  // Nothing is sealed to, written next to, or deleted beside any lock but the pinned one, the pin
  // never moves, `lock()` always sticks, and `requireProtection` never stores a key unprotected.
  // Once unlocked, and also after `lock()`, keys go only to a lock the user's own passkey made.
  invariant invTabIsSound = tabIsSound(tab, ghost)

  // Even if the header pinned by `open()` was planted.
  invariant invUnlockedLockIsGenuine = tab.held != ATTACKER and tab.adding != ATTACKER

  // =========================================================================
  // Reachability
  // =========================================================================

  observation obsUnlockedWithSealedKey =
    holds(db, tab.held) and db.keys.keys().exists(id => db.keys.get(id).to == tab.held)

  observation obsUnlockAskingForReplacedHeader =
    tab.unlock == UPrompt and tab.pinned != ATTACKER and isProt(db.header) and not(holds(db, tab.pinned))

  observation obsRequireProtectionSeals =
    tab.requireProtection and match tab.write { | WStore(w) => w.hdr == bare(db.header) | _ => false }

  // The documented limit: a fresh object pins whatever it finds, and only `unlock()` tells.
  observation obsPlantedHeaderPinned = tab.pinned == ATTACKER

  observation obsAddingUnlockMethodToReplacedHeader =
    tab.adding != 0 and isProt(db.header) and not(holds(db, tab.adding))

  // Another documented limit: the writer can take the unlock methods away.
  observation obsUnlockMethodsLost =
    holds(db, tab.held) and methodsOf(db.header).forall(m => m.opens != tab.held)
}

// Exhaustively checked: `quint verify --backend=tlc adversary.qnt`.
module adversary {
  import protocol.* from "./protocol"
  import storage_writer(HEADER_IDS = Set(1, 2), KEY_IDS = Set(1), SLOTS = Set(1)).*

  action start(requireProtection: bool): bool = all {
    db' = emptyDb,
    tab' = open(requireProtection, emptyDb),
    ghost' = freshGhost(emptyDb),
    proven' = false,
  }

  /** What `protect()` writes as lock `wp`, and what the writer makes of it. */
  pure def protectedBy(wp: int): Header = HProt({ wp: wp, methods: Set(first(wp)) })
  pure def first(wp: int): Method = { opens: wp, slot: 1 }
  pure val JUNK: Method = { opens: 0, slot: 1 }
  pure val PLANTED: Header = HProt({ wp: ATTACKER, methods: Set(JUNK) })

  // Protects an empty lock with header 1 and stores key 1 in it.
  run protectedWithKey =
    start(false)
      .then(doProtectRead(true)).then(doProtectCommit(1)).then(doAdopt)
      .then(doSeal(1, 2)).then(doCommitKey)
      .expect(tab.held == 1 and db.keys.get(1) == { kind: Sealed, to: 1 })

  run swappedHeaderIsNeverWrittenToTest =
    protectedWithKey
      .then(writeHeader(PLANTED))
      .then(doSeal(2, 2))
      .expect(tab.write == WIdle and tab.held == 0 and tab.pinned == 1)
      .then(doDelete(1)).expect(db.keys.keys() == Set(1))
      .then(doWipe).expect(db.header == PLANTED)

  run swapBetweenSealAndCommitTest =
    protectedWithKey
      .then(doSeal(2, 2))
      .then(writeHeader(HProt({ wp: ATTACKER, methods: Set(first(1)) })))
      .then(doCommitKey)
      .expect(db.keys.keys() == Set(1) and tab.write == WIdle)

  run evictedLockIsNotStartedOverTest =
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
      .then(doLock).then(doUnlockStart).then(doUnlockRead(first(1)))
      .then(writeHeader(HMalformed)).then(doState)
      .then(writeHeader(protectedBy(1)))
      .then(doUnlockHold).then(doState)
      .expect(tab.held == 0 and tab.pinned == 1)

  run swapEndsUnlockInFlightTest =
    protectedWithKey
      .then(doLock).then(doUnlockStart)
      .then(writeHeader(PLANTED))
      .then(doUnlockRead(first(1))).expect(tab.unlock == UIdle)
      .then(writeHeader(protectedBy(1))).expect(tab.held == 0)

  run lockEndsUnlockOfUnlockedLockTest =
    protectedWithKey
      .then(doUnlockStart).then(doLock).then(doUnlockRead(first(1)))
      .expect(tab.unlock == UIdle and tab.held == 0)

  run keyOfAnotherLockStopsProtectTest =
    start(false)
      .then(doSeal(1, 1)).then(doCommitKey)
      .then(writeHeader(HUnprot(ATTACKER)))
      .then(doProtectRead(true)).expect(tab.write == WIdle)

  run plantedHeaderNeverUnlocksTest =
    protectedWithKey
      .then(writeHeader(HProt({ wp: ATTACKER, methods: Set(first(1)) })))
      .then(doClose).then(doReopen)
      .then(doUnlockStart).then(doUnlockRead(first(1))).then(doUnlockHold)
      .expect(tab.held == 0)

  // Without the user's own methods there is nothing to unlock with, but keys stay safe.
  run editedMethodsNeverUnlockTest =
    protectedWithKey
      .then(doLock)
      .then(writeHeader(HProt({ wp: 1, methods: Set(JUNK, first(2)) })))
      .then(doUnlockStart).then(doUnlockRead(first(1))).expect(tab.unlock == UIdle)
      .then(doUnlockStart).then(doUnlockRead(JUNK)).then(doUnlockHold).expect(tab.held == 0)
      .then(doUnlockStart).then(doUnlockRead(first(2))).then(doUnlockHold).expect(tab.held == 0)
      .then(doSeal(2, 2)).then(doCommitKey)
      .expect(db.keys.get(2).to == 1)

  run swapDuringAddUnlockMethodTest =
    protectedWithKey
      .then(doAddRead(first(1))).expect(tab.adding == 1)
      .then(writeHeader(PLANTED))
      .then(doAddCommit(2, JUNK))
      .expect(db.header == PLANTED and tab.adding == 0 and tab.held == 0)

  // A passkey that is a key too is not stored next to a planted lock, nor over another record.
  run passkeyIsStoredOnlyWithItsUnlockMethodTest =
    protectedWithKey
      .then(doAddRead(first(1))).then(writeHeader(PLANTED))
      .then(doAddCommitWith(2, JUNK, 2)).expect(db.keys.keys() == Set(1))
      .then(writeHeader(protectedBy(1))).then(doAddRead(first(1)))
      .then(doAddCommitWith(2, JUNK, 1)).expect(db.header == protectedBy(1))
      .then(doAddRead(first(1))).then(doAddCommitWith(2, JUNK, 2))
      .expect(methodsOf(db.header).size() == 2 and db.keys.get(2) == { kind: Passkey, to: 0 })

  // Being unlocked is no proof of knowing an unlock method.
  run addUnlockMethodNeedsOneOfTheLockTest =
    protectedWithKey
      .then(doAddRead(JUNK)).expect(tab.adding == 0)
      .then(doAddRead(first(2))).expect(tab.adding == 0 and tab.held == 1)

  // `unlock()` still unwrapping when the same object wipes and protects again must not bring the
  // old header back as the pinned one.
  run staleUnlockAfterOwnWipeAndProtectTest =
    protectedWithKey
      .then(doLock).then(doUnlockStart).then(doUnlockRead(first(1)))
      .then(doWipe)
      .then(doProtectRead(true)).then(doProtectCommit(2)).then(doAdopt)
      .then(doUnlockHold)
      .expect(tab.pinned == 2 and tab.held == tab.pinned)

  run unreadableKeyBlocksOnlyProtectTest =
    start(false)
      .then(doSeal(1, 1)).then(doCommitKey)
      .then(writeKey(2, { kind: Unreadable, to: 0 }))
      .then(doProtectRead(true)).expect(tab.write == WIdle)
      .then(doDelete(2))
      .then(doProtectRead(true)).then(doProtectCommit(2)).then(doAdopt)
      .expect(db.header == protectedBy(2) and db.keys.keys() == Set(1))
}

// Adding and removing unlock methods touches no key, so this checks it without.
// Exhaustively checked: `quint verify --backend=tlc --main=adversary_methods adversary.qnt`.
module adversary_methods {
  import storage_writer(HEADER_IDS = Set(1, 2), KEY_IDS = Set(), SLOTS = Set(1, 2)).*
}

// A passkey added as a key and an unlock method at once, whatever the writer does meanwhile. One
// header id keeps this small.
// Exhaustively checked: `quint verify --backend=tlc --main=adversary_passkey_method adversary.qnt`.
module adversary_passkey_method {
  import storage_writer(HEADER_IDS = Set(1), KEY_IDS = Set(1), SLOTS = Set(1, 2)).*
}

// Larger bounds for random simulation: `quint run --main=adversary_sim adversary.qnt`.
module adversary_sim {
  import storage_writer(HEADER_IDS = Set(1, 2, 3), KEY_IDS = Set(1, 2, 3), SLOTS = Set(1, 2)).*
}

// `@libid/vault` in two honest tabs sharing one database: every interleaving of generating and
// adding keys, protecting, unlocking, adding and removing unlock methods, locking, deleting, wiping, closing, and reopening, each
// split at the `await`s where the other tab can run (`protocol.qnt`).
//
// Header and key ids are reused once nothing refers to them, so the number of wipes, re-protects,
// and keys over time is unbounded; only what exists at one moment is.
module two_tabs {
  /** Header ids to draw from; reused once nothing refers to them. */
  const HEADER_IDS: Set[int]
  /** Ids of generated keys. */
  const KEY_IDS: Set[int]
  /** The one external passkey, which has the same id whichever tab adds it, or none. */
  const PASSKEYS: Set[int]
  /** Unlock methods a vault can have at once. */
  const SLOTS: Set[int]

  import protocol.* from "./protocol"

  pure val TABS: Set[int] = Set(0, 1)
  var db: Db
  var tabs: int -> Tab
  var ghosts: int -> Ghost
  /** Keys whose `generate()` or `add()` resolved, less those whose `delete()` or `wipe()` did. */
  var expected: Set[int]
  /** Unlock methods whose setup resolved, less those removed, replaced, or wiped since. */
  var expectedMethods: Set[Method]

  action start(requireProtection: Set[int]): bool = all {
    db' = emptyDb,
    tabs' = TABS.mapBy(t => open(t.in(requireProtection), emptyDb)),
    ghosts' = TABS.mapBy(_ => freshGhost(emptyDb)),
    expected' = Set(),
    expectedMethods' = Set(),
  }

  // The tabs are interchangeable, and requiring protection only takes steps away from a tab. One
  // tab requiring it therefore covers the other one, and both.
  action init: bool = {
    nondet requireProtection = Set(Set(), Set(0)).oneOf()
    start(requireProtection)
  }

  action takeWith(t: int, ev: Event, after: Step, stored: Set[int], ways: Set[Method]): bool = all {
    db' = after.db,
    tabs' = tabs.set(t, after.tab),
    ghosts' = ghosts.set(t, audit(ghosts.get(t), ev, only(tabs.get(t), db), after)),
    expected' = stored,
    expectedMethods' = ways,
  }
  action take(t: int, ev: Event, after: Step, stored: Set[int]): bool = takeWith(t, ev, after, stored, expectedMethods)

  action transaction(t: int, after: Step, stored: Set[int]): bool = all {
    mayTransact(tabs.get(t)),
    take(t, EvTransaction, after, stored),
  }
  action local(t: int, after: Tab): bool = take(t, EvLocal, only(after, db), expected)

  /** Only an empty vault needs a new header to seal under. */
  def sealHeaderIds: Set[int] = if (db.header == HEmpty) HEADER_IDS else Set(0)

  // `close()` aborts a commit it overtakes; what it still did is for the audit to judge.
  action commit(t: int, after: Step, stored: Set[int]): bool =
    if (tabs.get(t).closed) take(t, EvLocal, after, stored) else transaction(t, after, stored)

  /** A step that changes the unlock methods to `ways`, and stores `added`, if it succeeds. */
  action commitMethods(t: int, after: Step, ways: Set[Method], added: Set[int]): bool = all {
    tabs.get(t).closed or mayTransact(tabs.get(t)),
    takeWith(
      t,
      if (tabs.get(t).closed) EvLocal else EvTransaction,
      after,
      if (after.ok) expected.union(added) else expected,
      if (after.ok) ways else expectedMethods
    ),
  }

  /** Every unlock method the vaults that a tab or storage knows have, had, or might have. */
  def anyMethod: Set[Method] =
    tuples(Set(headerId(db.header)).union(TABS.map(t => tabs.get(t).pinned)), SLOTS)
      .map(((wp, slot)) => { opens: wp, slot: slot })

  def freshHeader(id: int): bool =
    not(id.in(dbHeaderIds(db).union(TABS.map(t => tabHeaderIds(tabs.get(t))).flatten())))
  def freshKey(id: int): bool =
    not(id.in(db.keys.keys().union(TABS.map(t => tabKeyIds(tabs.get(t))).flatten())))

  action doState(t: int): bool = transaction(t, only(read(tabs.get(t), db), db), expected)
  action doSeal(t: int, id: int, kind: Kind, header: int): bool = all {
    tabs.get(t).write == WIdle,
    db.header == HEmpty implies freshHeader(header),
    transaction(t, only(seal(tabs.get(t), db, id, kind, header), db), expected),
  }
  action doGenerate(t: int, id: int, header: int): bool = all { freshKey(id), doSeal(t, id, Sealed, header) }
  action doAddPasskey(t: int, id: int, header: int): bool = doSeal(t, id, Passkey, header)
  action doCommitKey(t: int): bool = {
    val after = commitKey(tabs.get(t), db)
    match tabs.get(t).write {
      | WStore(w) =>
        commit(t, after, if (after.ok) expected.union(Set(w.id)) else expected)
      | _ => all { false, local(t, tabs.get(t)) }
    }
  }
  action doProtectRead(t: int, live: bool): bool = all {
    mayProtect(tabs.get(t)),
    transaction(t, only(protectRead(tabs.get(t), db, live), db), expected),
  }
  action doProtectCommit(t: int, header: int): bool = doProtectCommitWith(t, header, 0)
  // `passkey` is the external passkey if it is the unlock method too, or 0.
  action doProtectCommitWith(t: int, header: int, passkey: int): bool = all {
    match tabs.get(t).write { | WProtect(_) => true | _ => false },
    freshHeader(header),
    commitMethods(
      t,
      protectCommit(tabs.get(t), db, header, passkey),
      Set({ opens: header, slot: 1 }),
      Set(passkey).exclude(Set(0))
    ),
  }
  action doAdopt(t: int): bool = all {
    match tabs.get(t).write { | WProtected(_) => true | _ => false },
    local(t, adopt(tabs.get(t))),
  }
  action doUnlockStart(t: int): bool = all { mayUnlock(tabs.get(t)), local(t, unlockStart(tabs.get(t))) }
  action doUnlockRead(t: int, method: Method): bool = all {
    match tabs.get(t).unlock { | URead(_) => true | UPrompt => true | _ => false },
    transaction(t, unlockRead(tabs.get(t), db, method), expected),
  }
  action doUnlockHold(t: int): bool = all {
    match tabs.get(t).unlock { | UUnwrap(_) => true | _ => false },
    take(t, EvLocal, unlockHold(tabs.get(t), db), expected),
  }
  action doAddRead(t: int, method: Method): bool = all {
    mayAdd(tabs.get(t)),
    transaction(t, only(addRead(tabs.get(t), db, method), db), expected),
  }
  action doAddCommit(t: int, slot: int, replaced: Method): bool = doAddCommitWith(t, slot, replaced, 0)
  action doAddCommitWith(t: int, slot: int, replaced: Method, passkey: int): bool = {
    val added = { opens: tabs.get(t).adding, slot: slot }
    all {
      tabs.get(t).adding != 0,
      not(added.in(methodsOf(db.header))),
      commitMethods(
        t,
        addCommit(tabs.get(t), db, slot, replaced, passkey),
        expectedMethods.exclude(Set(replaced)).union(Set(added)),
        Set(passkey).exclude(Set(0))
      ),
    }
  }
  action doRemoveMethod(t: int, method: Method): bool =
    commitMethods(t, removeMethod(tabs.get(t), db, method), expectedMethods.exclude(Set(method)), Set())
  action doDelete(t: int, id: int): bool = {
    val after = delete(tabs.get(t), db, id)
    transaction(t, after, if (after.ok) expected.exclude(Set(id)) else expected)
  }
  action doWipe(t: int): bool = {
    val after = wipe(tabs.get(t), db)
    all {
      mayTransact(tabs.get(t)),
      takeWith(t, EvWipe, after, if (after.ok) Set() else expected, if (after.ok) Set() else expectedMethods),
    }
  }
  action doLock(t: int): bool = all {
    not(tabs.get(t).closed),
    take(t, EvLock, only(lock(tabs.get(t)), db), expected),
  }
  action doClose(t: int): bool = all {
    not(tabs.get(t).closed),
    take(t, EvClose, only(close(tabs.get(t)), db), expected),
  }
  action doReopen(t: int): bool = all {
    tabs.get(t).closed,
    db' = db,
    tabs' = tabs.set(t, open(tabs.get(t).requireProtection, db)),
    ghosts' = ghosts.set(t, { ...freshGhost(db), faults: ghosts.get(t).faults }),
    expected' = expected,
    expectedMethods' = expectedMethods,
  }

  // Each choice sits next to the action that uses it, to keep them from multiplying.
  action step: bool = {
    nondet t = TABS.oneOf()
    any {
      doState(t),
      { nondet id = KEY_IDS.oneOf() nondet header = sealHeaderIds.oneOf() doGenerate(t, id, header) },
      { nondet id = PASSKEYS.oneOf() nondet header = sealHeaderIds.oneOf() doAddPasskey(t, id, header) },
      doCommitKey(t),
      { nondet live = Set(true, false).oneOf() doProtectRead(t, live) },
      {
        nondet header = HEADER_IDS.oneOf()
        nondet passkey = PASSKEYS.union(Set(0)).oneOf()
        doProtectCommitWith(t, header, passkey)
      },
      doAdopt(t),
      doUnlockStart(t),
      { nondet method = anyMethod.oneOf() doUnlockRead(t, method) },
      doUnlockHold(t),
      // Without room for another method, adding one would only leave the tab waiting.
      { nondet method = anyMethod.oneOf() all { SLOTS.size() > 1, doAddRead(t, method) } },
      {
        nondet slot = SLOTS.oneOf()
        nondet replaced = anyMethod.oneOf()
        nondet passkey = PASSKEYS.union(Set(0)).oneOf()
        doAddCommitWith(t, slot, replaced, passkey)
      },
      { nondet method = anyMethod.oneOf() doRemoveMethod(t, method) },
      { nondet id = KEY_IDS.union(PASSKEYS).oneOf() doDelete(t, id) },
      doWipe(t),
      doLock(t),
      doClose(t),
      doReopen(t),
    }
  }

  // =========================================================================
  // ACID and concurrency invariants
  // =========================================================================

  // No stored key is ever lost, resurrected, or left behind by a race.
  invariant invNoLostOrRevivedKeys = db.keys.keys() == expected

  // The same for unlock methods: a stale tab brings none back, and two tabs lose none.
  invariant invNoLostOrRevivedMethods = methodsOf(db.header) == expectedMethods

  // Whatever races, the user can still unlock, with every method there is.
  invariant invMethodsOpenVault =
    match db.header {
      | HProt(p) => p.methods != Set() and p.methods.forall(m => m.opens == p.wp)
      | _ => true
    }

  // Every sealed key is sealed to the header next to it, and no key exists without one.
  invariant invKeysMatchHeader = and {
    not(malformed(db)),
    db.keys.keys().forall(id => {
      val key = db.keys.get(id)
      key.to == if (key.kind == Sealed) headerId(db.header) else 0
    }),
  }

  invariant invTabsAreSound = TABS.forall(t => tabIsSound(tabs.get(t), ghosts.get(t)))

  // =========================================================================
  // Reachability
  // =========================================================================

  observation obsBothTabsUnlocked =
    isProt(db.header) and TABS.forall(t => holds(db, tabs.get(t).held))

  observation obsBothKindsUnderProtection =
    isProt(db.header) and PASSKEYS.exists(id => id.in(db.keys.keys())) and KEY_IDS.exists(id => id.in(db.keys.keys()))

  observation obsSeveralUnlockMethods = methodsOf(db.header).size() > 1

  // One tab wiped and protected again; the other still holds on to the vault that is gone.
  observation obsTabLeftOnReplacedVault =
    isProt(db.header) and TABS.exists(t => tabs.get(t).pinned != 0 and not(holds(db, tabs.get(t).pinned)))
}

// Exhaustively checked: `quint verify --backend=tlc spec/vault.qnt`.
module vault {
  import protocol.* from "./protocol"
  // The external passkey is a second key, so two different keys do race each other.
  import two_tabs(HEADER_IDS = Set(1, 2), KEY_IDS = Set(1), PASSKEYS = Set(100), SLOTS = Set(1)).*

  run concurrentFirstGenerateConvergesTest =
    start(Set())
      .then(doGenerate(0, 1, 1)).then(doGenerate(1, 2, 2))
      .then(doCommitKey(0))
      .then(doCommitKey(1)).expect(expected == Set(1))  // tab 1 must not add under its own header
      .then(doGenerate(1, 2, 2)).then(doCommitKey(1))   // the retry
      .expect(db.header == HUnprot(1) and db.keys.keys() == Set(1, 2) and db.keys.get(2).to == 1)

  run generateRacingProtectIsResealedTest =
    start(Set())
      .then(doGenerate(0, 1, 1)).then(doCommitKey(0))
      .then(doProtectRead(0, true))
      .then(doGenerate(1, 2, 2))
      .then(doProtectCommit(0, 3)).then(doAdopt(0))
      .then(doCommitKey(1)).expect(expected == Set(1))
      .then(doGenerate(1, 2, 2)).then(doCommitKey(1))
      .expect(
        holds(db, 3)
        and db.keys.keys() == Set(1, 2) and db.keys.keys().forall(id => db.keys.get(id).to == 3)
        and tabs.get(0).held == 3 and tabs.get(1).held == 0
      )

  run keyAddedDuringProtectAbortsItTest =
    start(Set())
      .then(doProtectRead(0, true))
      .then(doGenerate(1, 1, 1)).then(doCommitKey(1))
      .then(doProtectCommit(0, 2))
      .expect(db.header == HUnprot(1) and tabs.get(0).write == WRetry({ live: true }))
      .then(doProtectRead(0, true)).then(doProtectCommit(0, 2)).then(doAdopt(0))
      .expect(db.keys.get(1).to == 2 and tabs.get(0).held == 2)

  run lockBeforeRetryStaysLockedTest =
    start(Set())
      .then(doProtectRead(0, true)).then(doLock(0))
      .then(doGenerate(1, 1, 1)).then(doCommitKey(1))
      .then(doProtectCommit(0, 2)).then(doProtectRead(0, true)).then(doProtectCommit(0, 2)).then(doAdopt(0))
      .expect(isProt(db.header) and tabs.get(0).held == 0)

  // `lock()` while the passkey is being created, so before the snapshot.
  run lockBeforeProtectReadStaysLockedTest =
    start(Set())
      .then(doProtectRead(0, false)).then(doProtectCommit(0, 1)).then(doAdopt(0))
      .expect(isProt(db.header) and tabs.get(0).held == 0)

  run lockDuringProtectStaysLockedTest =
    start(Set())
      .then(doProtectRead(0, true)).then(doProtectCommit(0, 1)).then(doLock(0)).then(doAdopt(0))
      .expect(isProt(db.header) and tabs.get(0).pinned == 1 and tabs.get(0).held == 0)

  // The other tab cannot tell a legitimate wipe and re-protect from an attack: it asks to be reopened.
  run reprotectedElsewhereNeedsReopenTest =
    start(Set())
      .then(doProtectRead(0, true)).then(doProtectCommit(0, 1)).then(doAdopt(0))
      .then(doState(1))
      .then(doWipe(0))
      .then(doProtectRead(0, true)).then(doProtectCommit(0, 2)).then(doAdopt(0))
      .then(doGenerate(1, 1, 1)).expect(tabs.get(1).write == WIdle)
      .then(doWipe(1)).expect(isProt(db.header))
      .then(doClose(1)).then(doReopen(1))
      .then(doUnlockStart(1)).then(doUnlockRead(1, { opens: 2, slot: 1 })).then(doUnlockHold(1))
      .expect(tabs.get(1).held == 2)

  // `protect()` with a passkey that is a key too, which the other tab adds and deletes meanwhile.
  run passkeyIsStoredWithTheHeaderOrNotAtAllTest =
    start(Set())
      .then(doProtectRead(0, true))
      .then(doAddPasskey(1, 100, 1)).then(doCommitKey(1))
      .then(doProtectCommitWith(0, 2, 100)).expect(db.header == HUnprot(1))
      .then(doProtectRead(0, true))
      .then(doDelete(1, 100))
      .then(doProtectCommitWith(0, 2, 100)).expect(db.header == HUnprot(1) and expected == Set())
      .then(doProtectRead(0, true)).then(doProtectCommitWith(0, 2, 100)).then(doAdopt(0))
      .expect(holds(db, 2) and tabs.get(0).held == 2 and expected == Set(100))

  run closeAfterCommitKeepsItTest =
    start(Set())
      .then(doProtectRead(0, true)).then(doProtectCommit(0, 1)).then(doClose(0)).then(doAdopt(0))
      .expect(isProt(db.header) and tabs.get(0).held == 0)
}

// A passkey added as a key and an unlock method at once, next to other methods. One header id keeps
// this small, at the price of never leaving a tab on a vault that was replaced, as the other two do.
// Exhaustively checked: `quint verify --backend=tlc --main=vault_passkey_method spec/vault.qnt`.
module vault_passkey_method {
  import two_tabs(HEADER_IDS = Set(1), KEY_IDS = Set(), PASSKEYS = Set(100), SLOTS = Set(1, 2)).*
}

// Unlock methods race each other, and wipes, whatever keys there are, so this checks them without.
// Exhaustively checked: `quint verify --backend=tlc --main=vault_methods spec/vault.qnt`.
module vault_methods {
  import protocol.* from "./protocol"
  import two_tabs(HEADER_IDS = Set(1, 2), KEY_IDS = Set(), PASSKEYS = Set(), SLOTS = Set(1, 2)).*

  pure def method(wp: int, slot: int): Method = { opens: wp, slot: slot }

  // Protects with method 1 in tab 0, adds method 2, and unlocks tab 1 with it.
  run bothUnlocked =
    start(Set())
      .then(doProtectRead(0, true)).then(doProtectCommit(0, 1)).then(doAdopt(0))
      .then(doState(1))
      .then(doAddRead(0, method(1, 1))).then(doAddCommit(0, 2, method(1, 3)))
      .then(doUnlockStart(1)).then(doUnlockRead(1, method(1, 2))).then(doUnlockHold(1))
      .expect(expectedMethods == Set(method(1, 1), method(1, 2)) and obsBothTabsUnlocked)

  run twoTabsNeverRemoveTheLastTest =
    bothUnlocked
      .then(doRemoveMethod(0, method(1, 1))).then(doRemoveMethod(1, method(1, 2)))
      .expect(expectedMethods == Set(method(1, 2)))

  run removedMethodUnlocksNoStaleTabTest =
    bothUnlocked
      .then(doLock(1)).then(doUnlockStart(1))
      .then(doRemoveMethod(0, method(1, 1)))
      .then(doUnlockRead(1, method(1, 1)))
      .expect(tabs.get(1).unlock == UIdle and tabs.get(1).held == 0 and tabs.get(1).pinned == 1)

  run methodsAddedAtOnceBothStayTest =
    bothUnlocked
      .then(doAddRead(0, method(1, 1))).then(doAddRead(1, method(1, 1)))
      .then(doAddCommit(0, 3, method(2, 1))).then(doAddCommit(1, 4, method(2, 1)))
      .expect(expectedMethods == Set(1, 2, 3, 4).map(slot => method(1, slot)))

  // The same object wipes and protects again while it sets up a method for the vault before.
  run methodOfWipedVaultIsNotAddedTest =
    bothUnlocked
      .then(doAddRead(0, method(1, 1))).then(doWipe(0))
      .then(doProtectRead(0, true)).then(doProtectCommit(0, 2)).then(doAdopt(0))
      .then(doAddCommit(0, 2, method(1, 1)))
      .expect(expectedMethods == Set(method(2, 1)) and tabs.get(0).adding == 0)
}

// Larger bounds for random simulation: `quint run --main=vault_sim spec/vault.qnt`.
module vault_sim {
  import two_tabs(HEADER_IDS = Set(1, 2, 3, 4, 5, 6), KEY_IDS = Set(1, 2, 3), PASSKEYS = Set(100), SLOTS = Set(1, 2, 3)).*
}

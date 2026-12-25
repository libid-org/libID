// `@libid/vault` in two honest tabs sharing one database: every interleaving of generating and
// adding keys, protecting, unlocking, locking, deleting, wiping, closing, and reopening, each
// split at the `await`s where the other tab can run (`protocol.qnt`).
//
// Header and key ids are reused once nothing refers to them, so the number of wipes, re-protects,
// and keys over time is unbounded; only what exists at one moment is.
module two_tabs {
  /** Header ids to draw from; reused once nothing refers to them. */
  const HEADER_IDS: Set[int]
  /** Ids of generated keys. */
  const KEY_IDS: Set[int]

  import protocol.* from "./protocol"

  pure val TABS: Set[int] = Set(0, 1)
  /** The one external passkey, which has the same id whichever tab adds it. */
  pure val PASSKEY: int = 100

  var db: Db
  var tabs: int -> Tab
  var ghosts: int -> Ghost
  /** Keys whose `generate()` or `add()` resolved, less those whose `delete()` or `wipe()` did. */
  var expected: Set[int]

  action start(requireProtection: Set[int]): bool = all {
    db' = emptyDb,
    tabs' = TABS.mapBy(t => open(t.in(requireProtection), emptyDb)),
    ghosts' = TABS.mapBy(_ => freshGhost(emptyDb)),
    expected' = Set(),
  }

  // The tabs are interchangeable, and requiring protection only takes steps away from a tab. One
  // tab requiring it therefore covers the other one, and both.
  action init: bool = {
    nondet requireProtection = Set(Set(), Set(0)).oneOf()
    start(requireProtection)
  }

  action take(t: int, ev: Event, after: Step, stored: Set[int]): bool = all {
    db' = after.db,
    tabs' = tabs.set(t, after.tab),
    ghosts' = ghosts.set(t, audit(ghosts.get(t), ev, only(tabs.get(t), db), after)),
    expected' = stored,
  }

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
  action doAddPasskey(t: int, header: int): bool = doSeal(t, PASSKEY, Passkey, header)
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
  action doProtectCommit(t: int, header: int): bool = all {
    match tabs.get(t).write { | WProtect(_) => true | _ => false },
    freshHeader(header),
    commit(t, protectCommit(tabs.get(t), db, header), expected),
  }
  action doAdopt(t: int): bool = all {
    match tabs.get(t).write { | WProtected(_) => true | _ => false },
    local(t, adopt(tabs.get(t))),
  }
  action doUnlockStart(t: int): bool = all { mayUnlock(tabs.get(t)), local(t, unlockStart(tabs.get(t))) }
  action doUnlockRead(t: int): bool = all {
    match tabs.get(t).unlock { | URead(_) => true | UPrompt(_) => true | _ => false },
    transaction(t, unlockRead(tabs.get(t), db), expected),
  }
  action doUnlockHold(t: int): bool = all {
    match tabs.get(t).unlock { | UUnwrap(_) => true | _ => false },
    take(t, EvLocal, unlockHold(tabs.get(t), db, true), expected),
  }
  action doDelete(t: int, id: int): bool = {
    val after = delete(tabs.get(t), db, id)
    transaction(t, after, if (after.ok) expected.exclude(Set(id)) else expected)
  }
  action doWipe(t: int): bool = {
    val after = wipe(tabs.get(t), db)
    all {
      mayTransact(tabs.get(t)),
      take(t, EvWipe, after, if (after.ok) Set() else expected),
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
  }

  // Each choice sits next to the action that uses it, to keep them from multiplying.
  action step: bool = {
    nondet t = TABS.oneOf()
    any {
      doState(t),
      { nondet id = KEY_IDS.oneOf() nondet header = sealHeaderIds.oneOf() doGenerate(t, id, header) },
      { nondet header = sealHeaderIds.oneOf() doAddPasskey(t, header) },
      doCommitKey(t),
      { nondet live = Set(true, false).oneOf() doProtectRead(t, live) },
      { nondet header = HEADER_IDS.oneOf() doProtectCommit(t, header) },
      doAdopt(t),
      doUnlockStart(t),
      doUnlockRead(t),
      doUnlockHold(t),
      { nondet id = KEY_IDS.union(Set(PASSKEY)).oneOf() doDelete(t, id) },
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
    isProt(db.header) and TABS.forall(t => match tabs.get(t).held {
      | SomeProt(p) => db.header == HProt(p)
      | NoProt => false
    })

  observation obsBothKindsUnderProtection =
    isProt(db.header) and PASSKEY.in(db.keys.keys()) and KEY_IDS.exists(id => id.in(db.keys.keys()))

  // One tab wiped and protected again; the other still holds on to the vault that is gone.
  observation obsTabLeftOnReplacedVault =
    isProt(db.header) and TABS.exists(t => match tabs.get(t).pinned {
      | SomeProt(p) => db.header != HProt(p)
      | NoProt => false
    })
}

// Exhaustively checked: `quint verify --backend=tlc spec/vault.qnt`.
module vault {
  import protocol.* from "./protocol"
  // The external passkey is a second key, so two different keys do race each other.
  import two_tabs(HEADER_IDS = Set(1, 2), KEY_IDS = Set(1)).*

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
        db.header == HProt({ wp: 3, rest: 3 })
        and db.keys.keys() == Set(1, 2) and db.keys.keys().forall(id => db.keys.get(id).to == 3)
        and tabs.get(0).held != NoProt and tabs.get(1).held == NoProt
      )

  run keyAddedDuringProtectAbortsItTest =
    start(Set())
      .then(doProtectRead(0, true))
      .then(doGenerate(1, 1, 1)).then(doCommitKey(1))
      .then(doProtectCommit(0, 2))
      .expect(db.header == HUnprot(1) and tabs.get(0).write == WRetry({ live: true }))
      .then(doProtectRead(0, true)).then(doProtectCommit(0, 2)).then(doAdopt(0))
      .expect(db.keys.get(1).to == 2 and tabs.get(0).held != NoProt)

  run lockBeforeRetryStaysLockedTest =
    start(Set())
      .then(doProtectRead(0, true)).then(doLock(0))
      .then(doGenerate(1, 1, 1)).then(doCommitKey(1))
      .then(doProtectCommit(0, 2)).then(doProtectRead(0, true)).then(doProtectCommit(0, 2)).then(doAdopt(0))
      .expect(isProt(db.header) and tabs.get(0).held == NoProt)

  // `lock()` while the passkey is being created, so before the snapshot.
  run lockBeforeProtectReadStaysLockedTest =
    start(Set())
      .then(doProtectRead(0, false)).then(doProtectCommit(0, 1)).then(doAdopt(0))
      .expect(isProt(db.header) and tabs.get(0).held == NoProt)

  run lockDuringProtectStaysLockedTest =
    start(Set())
      .then(doProtectRead(0, true)).then(doProtectCommit(0, 1)).then(doLock(0)).then(doAdopt(0))
      .expect(isProt(db.header) and tabs.get(0).pinned != NoProt and tabs.get(0).held == NoProt)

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
      .then(doUnlockStart(1)).then(doUnlockRead(1)).then(doUnlockHold(1))
      .expect(tabs.get(1).held == SomeProt({ wp: 2, rest: 2 }))

  run closeAfterCommitKeepsItTest =
    start(Set())
      .then(doProtectRead(0, true)).then(doProtectCommit(0, 1)).then(doClose(0)).then(doAdopt(0))
      .expect(isProt(db.header) and tabs.get(0).held == NoProt)
}

// Larger bounds for random simulation: `quint run --main=vault_sim spec/vault.qnt`.
module vault_sim {
  import two_tabs(HEADER_IDS = Set(1, 2, 3, 4, 5, 6), KEY_IDS = Set(1, 2, 3)).*
}

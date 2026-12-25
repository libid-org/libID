// The tab protocol of `@libid/vault`, as pure functions over one tab and one database
// (`src/unlock.ts`, `src/scope.ts`, `src/protect.ts`, `src/vault.ts`).
//
// Checked in two environments that import this file, so both check the same protocol:
//   - `vault.qnt`     : two honest tabs racing each other
//   - `adversary.qnt` : one tab against a writer who can store anything at any `await`
//
// Every function below is one atomic step: a whole IndexedDB transaction together with the
// microtasks its completion runs, or a synchronous call. Everything between steps may interleave.
//
// Ids of headers and keys are random or derived from fresh keys in the real code, and are only
// ever compared for equality. The environments therefore reuse ids nothing refers to any more,
// which covers any number of wipes and re-protects with finitely many states.
module protocol {
  /** A protected header: its wrapping public key, and all its other bytes. */
  type Prot = { wp: int, rest: int }

  type OptProt =
    | NoProt
    | SomeProt(Prot)

  type Header =
    | HEmpty
    | HMalformed
    /** The database itself does not open, so not even `wipe()` can write to it. */
    | HUnopenable
    | HUnprot(int)
    | HProt(Prot)

  type Kind =
    | Sealed
    | Passkey
    | Unreadable

  /** A key record; `to` is the header id it is sealed to, 0 when nothing in it is sealed. */
  type KeyRec = { kind: Kind, to: int }

  type Db = { header: Header, keys: int -> KeyRec }

  /** `live` is the captured `session` signal: false once `lock()` aborted it. */
  type WriteOp =
    | WIdle
    | WStore({ id: int, kind: Kind, hdr: Header, isNew: bool })
    | WProtect({ hdr: Header, keys: int -> KeyRec, live: bool })
    /** `protect()` found other keys than it re-sealed, and starts over in the same session. */
    | WRetry({ live: bool })
    | WProtected({ prot: Prot, live: bool })

  /** `URead` checks the header first, when unlocked already or with nothing pinned to ask for.
    * `UPrompt` names the header it asks for. */
  type UnlockOp =
    | UIdle
    | URead({ live: bool })
    | UPrompt(Prot)
    | UUnwrap({ asked: Prot, live: bool })

  /** One `Vault` object. `held` names the header whose private key is in memory. */
  type Tab = {
    closed: bool,
    requireProtection: bool,
    pinned: OptProt,
    held: OptProt,
    write: WriteOp,
    unlock: UnlockOp,
  }

  /** `ok`: the call this step ends resolved, so its caller relies on what it promised. */
  type Step = { tab: Tab, db: Db, ok: bool }

  /** A step that writes nothing. */
  pure def only(t: Tab, db: Db): Step = { tab: t, db: db, ok: false }

  pure def isProt(h: Header): bool = match h { | HProt(_) => true | _ => false }

  pure def headerId(h: Header): int = match h {
    | HUnprot(id) => id
    | HProt(p) => p.wp
    | _ => 0
  }

  pure def emptyDb: Db = { header: HEmpty, keys: Map() }

  // ---- `storage.ts:readHeader()` ----
  pure def malformed(db: Db): bool =
    db.header == HMalformed or db.header == HUnopenable or (db.header == HEmpty and db.keys.keys() != Set())

  // ---- `Unlock.transact()`, which every transaction but `wipe()` goes through ----
  pure def accepts(t: Tab, db: Db): bool =
    not(malformed(db)) and match t.pinned {
      | NoProt => true
      | SomeProt(p) => db.header == HProt(p)
    }

  // `Unlock.lock()`: also ends the session of everything in flight.
  pure def lock(t: Tab): Tab = {
    ...t,
    held: NoProt,
    write: match t.write {
      | WProtect(w) => WProtect({ ...w, live: false })
      | WRetry(_) => WRetry({ live: false })
      | WProtected(w) => WProtected({ ...w, live: false })
      | _ => t.write
    },
    unlock: match t.unlock {
      | URead(_) => URead({ live: false })
      | UPrompt(_) => UIdle // closed; if already answered, its next read pins nothing
      | UUnwrap(u) => UUnwrap({ ...u, live: false })
      | _ => t.unlock
    },
  }

  pure def read(t: Tab, db: Db): Tab =
    if (not(accepts(t, db))) lock(t)
    else match db.header {
      | HProt(p) => { ...t, pinned: SomeProt(p) }
      | _ => t
    }

  // The microtasks between a `protect()` commit and `adopt()` leave room for synchronous
  // `lock()` and `close()` calls only, never for another transaction of the same tab.
  pure def mayTransact(t: Tab): bool =
    not(t.closed) and match t.write { | WProtected(_) => false | _ => true }

  // ---- `Vault.open()` ----
  pure def open(requireProtection: bool, db: Db): Tab =
    read({
      closed: false,
      requireProtection: requireProtection,
      pinned: NoProt,
      held: NoProt,
      write: WIdle,
      unlock: UIdle,
    }, db)

  // ---- `Scope.#store()`: read the header and seal, then commit if it is still the header ----
  // `freshHeader` is only used in an empty vault.
  pure def seal(t: Tab, db: Db, id: int, kind: Kind, freshHeader: int): Tab = {
    val t1 = read(t, db)
    if (not(accepts(t, db)) or (t.requireProtection and not(isProt(db.header)))) t1
    else {
      ...t1,
      write: WStore({
        id: id,
        kind: kind,
        hdr: if (db.header == HEmpty) HUnprot(freshHeader) else db.header,
        isNew: db.header == HEmpty,
      }),
    }
  }

  pure def commitKey(t: Tab, db: Db): Step = {
    val t1 = { ...read(t, db), write: WIdle }
    val unchanged = only(t1, db)
    match t.write {
      | WStore(w) =>
        if (t.closed) only({ ...t, write: WIdle }, db)
        else if (not(accepts(t, db))) unchanged
        else if (w.kind == Passkey and w.id.in(db.keys.keys())) { ...unchanged, ok: true } // `reuseExisting`
        else if (db.header != (if (w.isNew) HEmpty else w.hdr)) unchanged // retried from `seal()`
        else if (w.id.in(db.keys.keys())) unchanged // `IDBObjectStore.add()` fails
        else {
          tab: t1,
          db: {
            header: w.hdr,
            keys: db.keys.put(w.id, { kind: w.kind, to: if (w.kind == Sealed) headerId(w.hdr) else 0 }),
          },
          ok: true,
        }
      | _ => unchanged
    }
  }

  // ---- `Vault.protect()`: snapshot and re-seal, commit, `Unlock.adopt()` ----
  pure def mayProtect(t: Tab): bool = match t.write { | WIdle => true | WRetry(_) => true | _ => false }

  // `live` is false if `lock()` ran while the passkey was being created; a retry keeps its own.
  pure def protectRead(t: Tab, db: Db, live: bool): Tab = {
    val t1 = { ...read(t, db), write: WIdle }
    val session = match t.write { | WRetry(w) => w.live | _ => live }
    val opens = db.keys.keys().forall(id => match db.keys.get(id).kind {
      | Sealed => db.keys.get(id).to == headerId(db.header)
      | Passkey => true
      | Unreadable => false
    })
    if (not(accepts(t, db)) or isProt(db.header) or not(opens)) t1
    else { ...t1, write: WProtect({ hdr: db.header, keys: db.keys, live: session }) }
  }

  pure def protectCommit(t: Tab, db: Db, fresh: int): Step = {
    val unchanged = only({ ...read(t, db), write: WIdle }, db)
    match t.write {
      | WProtect(w) =>
        if (t.closed) only({ ...t, write: WIdle }, db)
        else if (not(accepts(t, db)) or isProt(db.header)) unchanged
        else if (db.header != w.hdr or db.keys.keys() != w.keys.keys())
          only({ ...read(t, db), write: WRetry({ live: w.live }) }, db)
        else {
          tab: { ...t, write: WProtected({ prot: { wp: fresh, rest: fresh }, live: w.live }) },
          db: {
            header: HProt({ wp: fresh, rest: fresh }),
            // `put()` of every key it re-sealed
            keys: w.keys.keys().filter(id => w.keys.get(id).kind == Sealed)
              .fold(db.keys, (stored, id) => stored.put(id, { kind: Sealed, to: fresh })),
          },
          ok: true,
        }
      | _ => unchanged
    }
  }

  pure def adopt(t: Tab): Tab = match t.write {
    | WProtected(w) => {
      ...t,
      write: WIdle,
      pinned: if (t.pinned == NoProt) SomeProt(w.prot) else t.pinned,
      held: if (w.live) SomeProt(w.prot) else t.held,
    }
    | _ => t
  }

  // ---- `Vault.unlock()`: read unless there is a header to ask for, prompt, read, unwrap ----
  pure def mayUnlock(t: Tab): bool =
    not(t.closed) and match t.unlock {
      | URead(u) => not(u.live) // an unlock that `lock()` ended does not hold up the next one
      | UPrompt(_) => false
      | UUnwrap(u) => not(u.live)
      | UIdle => true
    }

  pure def unlockStart(t: Tab): Tab = {
    ...t,
    unlock: match t.pinned {
      | SomeProt(p) => if (t.held == NoProt) UPrompt(p) else URead({ live: true })
      | NoProt => URead({ live: true })
    },
  }

  /** The transaction that follows `URead` or an answered `UPrompt`. */
  pure def unlockRead(t: Tab, db: Db): Step = {
    val t1 = read(t, db)
    match t1.unlock {
      | URead(u) =>
        if (not(u.live) or not(accepts(t, db))) only({ ...t1, unlock: UIdle }, db)
        else if (t1.held != NoProt) { tab: { ...t1, unlock: UIdle }, db: db, ok: true }
        else match t1.pinned {
          | SomeProt(p) => only({ ...t1, unlock: UPrompt(p) }, db)
          | NoProt => only({ ...t1, unlock: UIdle }, db) // `not-found`
        }
      | UPrompt(p) => only({ ...t1, unlock: UUnwrap({ asked: p, live: true }) }, db)
      | _ => only(t1, db)
    }
  }

  // `unwrapWrappingKey()` succeeds only for a header made with the user's own passkey: this is
  // `header_aad_authenticity`, proved in `crypto.spthy`.
  pure def unlockHold(t: Tab, db: Db, genuine: bool): Step = match t.unlock {
    | UUnwrap(u) => {
      tab: { ...t, unlock: UIdle, held: if (u.live and genuine) SomeProt(u.asked) else t.held },
      db: db,
      ok: u.live and genuine,
    }
    | _ => only(t, db)
  }

  // ---- `Scope.delete()`, `Vault.wipe()`, `Vault.close()` ----
  pure def delete(t: Tab, db: Db, id: int): Step = {
    tab: read(t, db),
    db: if (accepts(t, db)) { ...db, keys: db.keys.keys().exclude(Set(id)).mapBy(k => db.keys.get(k)) } else db,
    ok: accepts(t, db),
  }

  pure def wipe(t: Tab, db: Db): Step =
    if (db.header == HUnopenable or (not(malformed(db)) and db.header != HEmpty and not(accepts(t, db))))
      only(lock(t), db)
    else { tab: { ...lock(t), pinned: NoProt }, db: emptyDb, ok: true }

  pure def close(t: Tab): Tab = { ...lock(t), closed: true, pinned: NoProt }

  // ---- References, for picking ids nothing refers to ----
  pure def optId(o: OptProt): Set[int] = match o { | NoProt => Set() | SomeProt(p) => Set(p.wp, p.rest) }

  pure def tabHeaderIds(t: Tab): Set[int] =
    optId(t.pinned).union(optId(t.held))
      .union(match t.write {
        | WIdle => Set()
        | WRetry(_) => Set()
        | WStore(w) => Set(headerId(w.hdr))
        | WProtect(w) => Set(headerId(w.hdr)).union(w.keys.keys().map(id => w.keys.get(id).to))
        | WProtected(w) => Set(w.prot.wp)
      })
      .union(match t.unlock {
        | UPrompt(p) => Set(p.wp, p.rest)
        | UUnwrap(u) => Set(u.asked.wp, u.asked.rest)
        | _ => Set()
      })

  pure def dbHeaderIds(db: Db): Set[int] =
    Set(headerId(db.header)).union(db.keys.keys().map(id => db.keys.get(id).to))

  pure def tabKeyIds(t: Tab): Set[int] = match t.write {
    | WStore(w) => Set(w.id)
    | WProtect(w) => w.keys.keys()
    | _ => Set()
  }

  // =========================================================================
  // Audit: judges every step from history kept apart from the protocol's own variables, so
  // breaking a check above shows up as a fault here
  // =========================================================================

  type Event =
    | EvTransaction
    | EvWipe
    | EvLock
    | EvClose
    | EvLocal

  type Ghost = {
    /** First protected header this object read or created; `wipe()` and `close()` forget it. */
    seen: OptProt,
    /** `lock()`, or anything that must have the same effect, ran since the operation began. */
    unlockEnded: bool,
    writeEnded: bool,
    faults: Set[str],
  }

  pure def freshGhost(db: Db): Ghost = {
    seen: if (malformed(db)) NoProt else match db.header { | HProt(p) => SomeProt(p) | _ => NoProt },
    unlockEnded: false,
    writeEnded: false,
    faults: Set(),
  }

  pure def audit(g: Ghost, ev: Event, before: Step, after: Step): Ghost = {
    val t0 = before.tab
    val t1 = after.tab
    val h0 = before.db.header
    val h1 = after.db.header
    val wrote = before.db != after.db
    // Storage holds something else than the protected header seen first.
    val foreign = match g.seen { | NoProt => false | SomeProt(p) => h0 != HProt(p) }
    val ended =
      ev == EvLock or ev == EvClose or ev == EvWipe
        or (ev == EvTransaction and (foreign or malformed(before.db)))
    val newKeys = after.db.keys.keys().exclude(before.db.keys.keys())
    val revived = t0.held == NoProt and t1.held != NoProt and
      (if (t0.write != t1.write) g.writeEnded else g.unlockEnded)
    pure def fault(broken: bool, name: str): Set[str] = if (broken) Set(name) else Set()
    {
      seen:
        if (ev == EvClose or (ev == EvWipe and after.db == emptyDb)) NoProt
        else if (wrote and isProt(h1)) match h1 { | HProt(p) => SomeProt(p) | _ => g.seen }
        else if (ev == EvTransaction and g.seen == NoProt and not(malformed(before.db)))
          match h0 { | HProt(p) => SomeProt(p) | _ => NoProt }
        else g.seen,
      unlockEnded: match t1.unlock {
        | UIdle => false
        | _ => if (t0.unlock != t1.unlock and ev == EvLocal) false else g.unlockEnded or ended
      },
      writeEnded: match t1.write {
        | WProtect(w) => if (t0.write == WIdle) not(w.live) else g.writeEnded or ended
        | WProtected(_) => g.writeEnded or ended
        | WRetry(_) => g.writeEnded or ended
        | _ => false
      },
      faults: g.faults
        .union(fault(match t1.write {
          | WStore(w) => t0.write != t1.write and foreign or
              (match g.seen { | NoProt => false | SomeProt(p) => w.hdr != HProt(p) and t0.write != t1.write })
          | _ => false
        }, "sealed a key outside the pinned header"))
        .union(fault(foreign and wrote and not(ev == EvWipe and malformed(before.db)),
          "wrote to a vault other than the pinned one"))
        .union(fault(t0.requireProtection and newKeys != Set() and not(isProt(h1)),
          "stored a key unprotected despite requireProtection"))
        .union(fault(isProt(h0) and h0 != h1 and ev != EvWipe, "replaced a protected header"))
        .union(fault(t0.closed and wrote, "wrote after close()"))
        .union(fault(revived, "unlocked after lock()"))
        .union(fault(ended and (t1.held != NoProt or match t1.unlock {
          | URead(u) => u.live
          | UPrompt(_) => true
          | UUnwrap(u) => u.live
          | _ => false
        }), "stayed unlocked, or able to unlock"))
        // `wipe()` ends an unlock too, but it is the wipe that resolved then.
        .union(fault(after.ok and ev != EvWipe and t0.unlock != UIdle and t1.unlock == UIdle
            and (t1.held == NoProt or g.unlockEnded),
          "unlock() resolved after lock()"))
        .union(fault(t0.held != NoProt and match t1.unlock {
          | UPrompt(_) => t0.unlock != t1.unlock
          | _ => false
        }, "prompted although unlocked"))
        .union(fault(ev == EvTransaction and t0.held != NoProt and t1.held == NoProt and not(ended),
          "locked although the header was intact")),
    }
  }

  // Invariants over one tab, shared by both environments.
  pure def tabIsSound(t: Tab, g: Ghost): bool = and {
    g.faults == Set(),
    // `protect()` pins what it committed in `adopt()`, before the tab can transact again.
    mayTransact(t) implies t.pinned == g.seen,
    t.held != NoProt implies t.held == t.pinned,
    t.closed implies t.held == NoProt,
  }
}

// The tab protocol of `@libid/vault`, as pure functions over one tab and one database
// (`unlock.ts`, `scope.ts`, `protect.ts`, `vault.ts` in `ts/packages/vault/src`).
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
  /** An unlock method: `opens` is the wrapping public key whose private key it was set up to open,
    * 0 if none of the user's. It opens no header with another one: `header_aad_authenticity`,
    * proved in `crypto.spthy`. */
  type Method = { opens: int, slot: int }

  /** A protected header: its id and wrapping public key as one, and its unlock methods. */
  type Prot = { wp: int, methods: Set[Method] }

  type Header =
    | HEmpty
    | HMalformed
    /** What a newer build wrote, or a database that does not open: not even `wipe()` writes to it. */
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
    | WProtected({ wp: int, live: bool })

  /** `URead` checks the header first, when unlocked already or with nothing pinned to ask for.
    * `UPrompt` waits for the user to answer with any unlock method, even one added after the
    * prompt began. `UUnwrap` has found it in storage.
    * Several passwords can be tried at once. Each is an unlock of its own, and one finishing
    * looks to the others like `adopt()`, so one at a time covers them. */
  type UnlockOp =
    | UIdle
    | URead({ live: bool })
    | UPrompt
    | UUnwrap({ wp: int, method: Method, live: bool })

  /** One `Vault` object. Vaults are named by their wrapping public key, 0 for none: `pinned` is the
    * one the object is bound to, `held` the one whose private key is in memory, and `adding` the one
    * `addUnlockMethod()` has opened to set up another method for. */
  type Tab = {
    closed: bool,
    requireProtection: bool,
    pinned: int,
    held: int,
    adding: int,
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

  // `records.ts:sameVault()`: leaves out the unlock methods, which may change.
  pure def bare(h: Header): Header = match h { | HProt(p) => HProt({ ...p, methods: Set() }) | _ => h }
  pure def sameVault(a: Header, b: Header): bool = bare(a) == bare(b)

  pure def methodsOf(h: Header): Set[Method] = match h { | HProt(p) => p.methods | _ => Set() }

  pure def holds(db: Db, wp: int): bool = match db.header { | HProt(p) => p.wp == wp | _ => false }

  pure def emptyDb: Db = { header: HEmpty, keys: Map() }

  // ---- `storage.ts:readHeader()` ----
  pure def malformed(db: Db): bool =
    db.header == HMalformed or db.header == HUnopenable or (db.header == HEmpty and db.keys.keys() != Set())

  // ---- `Unlock.transact()`, which every transaction but `wipe()` goes through ----
  pure def accepts(t: Tab, db: Db): bool =
    not(malformed(db)) and (t.pinned == 0 or holds(db, t.pinned))

  // `Unlock.lock()`: also ends the session of everything in flight, but for `addUnlockMethod()`,
  // which leaves nothing unlocked.
  pure def lock(t: Tab): Tab = {
    ...t,
    held: 0,
    write: match t.write {
      | WProtect(w) => WProtect({ ...w, live: false })
      | WRetry(_) => WRetry({ live: false })
      | WProtected(w) => WProtected({ ...w, live: false })
      | _ => t.write
    },
    unlock: match t.unlock {
      | URead(_) => URead({ live: false })
      | UPrompt => UIdle // closed; if already answered, its next read pins nothing
      | UUnwrap(u) => UUnwrap({ ...u, live: false })
      | _ => t.unlock
    },
  }

  pure def read(t: Tab, db: Db): Tab =
    if (not(accepts(t, db))) lock(t)
    else match db.header {
      | HProt(p) => { ...t, pinned: p.wp }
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
      pinned: 0,
      held: 0,
      adding: 0,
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
        hdr: if (db.header == HEmpty) HUnprot(freshHeader) else bare(db.header),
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
        else if (bare(db.header) != (if (w.isNew) HEmpty else w.hdr)) unchanged // retried from `seal()`
        else if (w.id.in(db.keys.keys())) unchanged // `IDBObjectStore.add()` fails
        else {
          tab: t1,
          db: {
            header: if (w.isNew) w.hdr else db.header,
            keys: db.keys.put(w.id, { kind: w.kind, to: if (w.kind == Sealed) headerId(w.hdr) else 0 }),
          },
          ok: true,
        }
      | _ => unchanged
    }
  }

  /** Whether `keepOrAddKeyRecord` refuses to store passkey `id`, which 0 stands for none of. */
  pure def conflicts(db: Db, id: int): bool = id.in(db.keys.keys()) and db.keys.get(id).kind != Passkey
  /** `stored` with passkey `id`, if there is one, which unlocks the vault that is committed with it. */
  pure def withPasskey(stored: int -> KeyRec, id: int): int -> KeyRec =
    if (id == 0) stored else stored.put(id, { kind: Passkey, to: 0 })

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

  // `passkey` is the key that the unlock method is too, or 0.
  pure def protectCommit(t: Tab, db: Db, fresh: int, passkey: int): Step = {
    val unchanged = only({ ...read(t, db), write: WIdle }, db)
    match t.write {
      | WProtect(w) =>
        if (t.closed) only({ ...t, write: WIdle }, db)
        else if (not(accepts(t, db)) or isProt(db.header)) unchanged
        else if (db.header != w.hdr or db.keys.keys() != w.keys.keys())
          only({ ...read(t, db), write: WRetry({ live: w.live }) }, db)
        else if (conflicts(db, passkey)) unchanged
        else {
          tab: { ...t, write: WProtected({ wp: fresh, live: w.live }) },
          db: {
            header: HProt({ wp: fresh, methods: Set({ opens: fresh, slot: 1 }) }),
            // `put()` of every key it re-sealed
            keys: w.keys.keys().filter(id => w.keys.get(id).kind == Sealed)
              .fold(db.keys, (stored, id) => stored.put(id, { kind: Sealed, to: fresh }))
              .withPasskey(passkey),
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
      pinned: if (t.pinned == 0) w.wp else t.pinned,
      held: if (w.live) w.wp else t.held,
    }
    | _ => t
  }

  // ---- `Vault.unlock()`: read unless there is a vault to ask for, ask, read, unwrap ----
  pure def mayUnlock(t: Tab): bool =
    not(t.closed) and match t.unlock {
      | URead(u) => not(u.live) // an unlock that `lock()` ended does not hold up the next one
      | UPrompt => false
      | UUnwrap(u) => not(u.live)
      | UIdle => true
    }

  pure def unlockStart(t: Tab): Tab = {
    ...t,
    unlock: if (t.pinned != 0 and t.held == 0) UPrompt else URead({ live: true }),
  }

  /** The transaction that follows `URead`, or a `UPrompt` answered with `method`. */
  pure def unlockRead(t: Tab, db: Db, method: Method): Step = {
    val t1 = read(t, db)
    match t1.unlock {
      | URead(u) =>
        if (not(u.live) or not(accepts(t, db))) only({ ...t1, unlock: UIdle }, db)
        else if (t1.held != 0) { tab: { ...t1, unlock: UIdle }, db: db, ok: true }
        else only({ ...t1, unlock: if (t1.pinned != 0) UPrompt else UIdle }, db) // `unprotected`
      | UPrompt =>
        if (not(method.in(methodsOf(db.header)))) only({ ...t1, unlock: UIdle }, db) // `not-found`
        else only({ ...t1, unlock: UUnwrap({ wp: t1.pinned, method: method, live: true }) }, db)
      | _ => only(t1, db)
    }
  }

  pure def unlockHold(t: Tab, db: Db): Step = match t.unlock {
    | UUnwrap(u) => {
      val ok = u.live and u.method.opens == u.wp
      { tab: { ...t, unlock: UIdle, held: if (ok) u.wp else t.held }, db: db, ok: ok }
    }
    | _ => only(t, db)
  }

  // ---- `Vault.addUnlockMethod()`: ask for a method, read, open the vault, set up the other one,
  // commit it to the same vault ----
  pure def mayAdd(t: Tab): bool = not(t.closed) and t.adding == 0

  pure def addRead(t: Tab, db: Db, method: Method): Tab = {
    val t1 = read(t, db)
    val opens = accepts(t, db) and method.in(methodsOf(db.header)) and method.opens == t1.pinned
    { ...t1, adding: if (opens) t1.pinned else 0 }
  }

  // `replaced` is the password there was if the new method is one, the same passkey if it unlocked
  // already, or a method that is not there. `passkey` is the key that the new one is too, or 0.
  pure def addCommit(t: Tab, db: Db, slot: int, replaced: Method, passkey: int): Step =
    if (t.closed) only({ ...t, adding: 0 }, db)
    else {
      val t1 = { ...read(t, db), adding: 0 }
      if (not(accepts(t, db)) or not(holds(db, t.adding)) or conflicts(db, passkey)) only(t1, db)
      else {
        val methods = methodsOf(db.header).exclude(Set(replaced)).union(Set({ opens: t.adding, slot: slot }))
        val header = HProt({ wp: t.adding, methods: methods })
        { tab: t1, db: { header: header, keys: db.keys.withPasskey(passkey) }, ok: true }
      }
    }

  // ---- `Vault.removeUnlockMethod()`: one transaction ----
  pure def removeMethod(t: Tab, db: Db, method: Method): Step = {
    val t1 = read(t, db)
    val left = methodsOf(db.header).exclude(Set(method))
    if (not(accepts(t, db)) or t1.held == 0 or left.in(Set(Set(), methodsOf(db.header)))) only(t1, db)
    else { tab: t1, db: { ...db, header: HProt({ wp: t1.pinned, methods: left }) }, ok: true }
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
    else { tab: { ...lock(t), pinned: 0 }, db: emptyDb, ok: true }

  pure def close(t: Tab): Tab = { ...lock(t), closed: true, pinned: 0 }

  // ---- References, for picking ids nothing refers to ----
  pure def tabHeaderIds(t: Tab): Set[int] =
    Set(t.pinned, t.held, t.adding)
      .union(match t.write {
        | WIdle => Set()
        | WRetry(_) => Set()
        | WStore(w) => Set(headerId(w.hdr))
        | WProtect(w) => Set(headerId(w.hdr)).union(w.keys.keys().map(id => w.keys.get(id).to))
        | WProtected(w) => Set(w.wp)
      })
      .union(match t.unlock {
        | UUnwrap(u) => Set(u.wp, u.method.opens)
        | _ => Set()
      })

  pure def dbHeaderIds(db: Db): Set[int] =
    Set(headerId(db.header)).union(db.keys.keys().map(id => db.keys.get(id).to))
      .union(methodsOf(db.header).map(m => m.opens))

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
    /** First protected vault this object read or created; `wipe()` and `close()` forget it. */
    seen: int,
    /** `lock()`, or anything that must have the same effect, ran since the operation began. */
    unlockEnded: bool,
    writeEnded: bool,
    faults: Set[str],
  }

  pure def vaultIn(h: Header): int = match h { | HProt(p) => p.wp | _ => 0 }

  pure def freshGhost(db: Db): Ghost = {
    seen: if (malformed(db)) 0 else vaultIn(db.header),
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
    // Storage holds something else than the protected vault seen first.
    val foreign = g.seen != 0 and vaultIn(h0) != g.seen
    val ended =
      ev == EvLock or ev == EvClose or ev == EvWipe
        or (ev == EvTransaction and (foreign or malformed(before.db)))
    val newKeys = after.db.keys.keys().exclude(before.db.keys.keys())
    val revived = t0.held == 0 and t1.held != 0 and
      (if (t0.write != t1.write) g.writeEnded else g.unlockEnded)
    pure def fault(broken: bool, name: str): Set[str] = if (broken) Set(name) else Set()
    {
      seen:
        if (ev == EvClose or (ev == EvWipe and after.db == emptyDb)) 0
        else if (wrote and isProt(h1)) vaultIn(h1)
        else if (ev == EvTransaction and g.seen == 0 and not(malformed(before.db))) vaultIn(h0)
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
          | WStore(w) => t0.write != t1.write and (foreign or g.seen != 0 and vaultIn(w.hdr) != g.seen)
          | _ => false
        }, "sealed a key outside the pinned header"))
        .union(fault(foreign and wrote and not(ev == EvWipe and malformed(before.db)),
          "wrote to a vault other than the pinned one"))
        .union(fault(t0.requireProtection and newKeys != Set() and not(isProt(h1)),
          "stored a key unprotected despite requireProtection"))
        .union(fault(isProt(h0) and vaultIn(h0) != vaultIn(h1) and ev != EvWipe, "replaced a protected vault"))
        .union(fault(h0 != h1 and isProt(h1) and methodsOf(h1) == Set(), "left no way to unlock"))
        .union(fault(methodsOf(h1).exclude(methodsOf(h0)).exists(m => m.opens != vaultIn(h1)),
          "stored an unlock method of another vault"))
        .union(fault(ev == EvTransaction and t0.held == 0 and isProt(h0)
            and methodsOf(h1).subseteq(methodsOf(h0)) and methodsOf(h1) != methodsOf(h0),
          "removed an unlock method while locked"))
        .union(fault(t0.closed and wrote, "wrote after close()"))
        .union(fault(revived, "unlocked after lock()"))
        .union(fault(ended and (t1.held != 0 or match t1.unlock {
          | URead(u) => u.live
          | UPrompt => true
          | UUnwrap(u) => u.live
          | _ => false
        }), "stayed unlocked, or able to unlock"))
        // `wipe()` ends an unlock too, but it is the wipe that resolved then.
        .union(fault(after.ok and ev != EvWipe and t0.unlock != UIdle and t1.unlock == UIdle
            and (t1.held == 0 or g.unlockEnded),
          "unlock() resolved after lock()"))
        .union(fault(t0.held != 0 and match t1.unlock {
          | UPrompt => t0.unlock != t1.unlock
          | _ => false
        }, "prompted although unlocked"))
        .union(fault(match t1.unlock {
          | UUnwrap(u) => t0.unlock == UPrompt and not(u.method.in(methodsOf(h0)))
          | _ => false
        }, "unlocked with a method storage does not hold"))
        .union(fault(ev == EvTransaction and t0.held != 0 and t1.held == 0 and not(ended),
          "locked although the vault was intact")),
    }
  }

  // Invariants over one tab, shared by both environments.
  pure def tabIsSound(t: Tab, g: Ghost): bool = and {
    g.faults == Set(),
    // `protect()` pins what it committed in `adopt()`, before the tab can transact again.
    mayTransact(t) implies t.pinned == g.seen,
    t.held != 0 implies t.held == t.pinned,
    t.closed implies t.held == 0,
  }
}

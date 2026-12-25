// Formal Quint specification of `@libid/vault`'s IndexedDB `Connection` + `openDatabase`
// lifecycle (`src/connection.ts` and `src/db.ts`).
//
// Models:
//   - Concurrent `transact()` callers sharing a single `Connection`
//   - `indexedDB.open()` async events: `onupgradeneeded`, `onblocked`, `onsuccess` (valid & bad schema), `onerror`
//   - Live `IDBDatabase` events: `onversionchange`, `onclose`, browser-forced close (`InvalidStateError`)
//   - Single-retry coalesced reconnect on closing-connection errors (`Connection.transact`)
//   - `Connection.close()` racing open requests, blocked requests, upgrades, and in-flight transactions
//
// Invariants verified exhaustively with TLC and via Quint simulation:
//   - `invNoLeakedOpenHandlesAfterClose`: zero unclosed `IDBDatabase` handles once closed and all opens settle
//   - `invNoStoresCreatedAfterClose`: late/post-close `onupgradeneeded` aborts without creating stores
//   - `invClosedMeansNothingWritten`: a caller told the vault is closed has written nothing
//   - `invNoDeadlockedWaitersAfterClose`: closing immediately unblocks every caller awaiting `#acquire()`
//   - `invCurrentSlotValid`: `#db` never keeps an open request that failed
//   - `invCoalescedReconnectSingleReplacement`: no duplicate `indexedDB.open()` while a healthy/pending slot exists

module connection {
  pure val CALLERS: Set[int] = Set(0, 1)
  pure val MAX_REQS: int = 3

  type OptInt =
    | NoInt
    | SomeInt(int)

  // Lifecycle phase of an `IDBOpenDBRequest` created by `openDatabase()`.
  // After `ReqBlocked`, the browser may later unblock and fire `onupgradeneeded` / `onsuccess`.
  type ReqPhase =
    | ReqPending
    | ReqUpgraded
    | ReqBlocked
    | ReqDone

  type OpenReq = {
    phase: ReqPhase,
    settled: bool,
  }

  type DbHandle = {
    closed: bool,
    forcedClosing: bool,
  }

  // Execution point of one `Connection.transact()` caller.
  type CallerPc =
    | PcIdle
    | PcWaitingOpen
    | PcGotDb
    | PcRetryingOpen
    | PcInTx
    | PcTxEnded(bool)
    | PcDone

  type Outcome =
    | OutNone
    | OutCommitted
    | OutClosed
    | OutUnavailable
    | OutCorrupted
    | OutError

  type Caller = {
    pc: CallerPc,
    slotId: OptInt,
    dbId: OptInt,
    outcome: Outcome,
    retriedAfterForcedClose: bool,
  }

  type Ghost = {
    storesCreatedAfterClose: bool,     // fault flag: onupgradeneeded created stores after close/blocked
    committed: Set[int],               // callers whose transaction committed
    txCommittedAfterClose: bool,       // observation flag: a commit already under way beat `close()`
    txAbortedAfterClose: bool,         // observation flag: a running transaction aborted after `close()`
    forcedCloseSeen: bool,             // observation flag: dbForcedClosing actually fired
    blockedThenLateClosed: bool,       // observation flag: ReqBlocked later fired onsuccess and was closed
    duplicateOpenWhileHealthy: bool,   // fault flag: opened a new req while an existing req/handle was healthy
  }

  // ---- State variables ----
  var connClosed: bool
  var currentSlot: OptInt              // Connection.#db (req id)
  var reqs: int -> OpenReq             // openDatabase requests created (1..nextReqId-1)
  var dbs: int -> DbHandle             // IDBDatabase handles returned by onsuccess
  var callers: int -> Caller
  var nextReqId: int
  var ghost: Ghost

  // ---- Pure helpers ----
  pure def isWaiting(pc: CallerPc): bool =
    pc == PcWaitingOpen or pc == PcRetryingOpen

  pure def unwrapInt(o: OptInt): int =
    match o {
      | NoInt => -1
      | SomeInt(n) => n
    }

  pure def hasDb(m: int -> DbHandle, id: int): bool =
    id.in(m.keys())

  pure def hasHealthySlot(rs: int -> OpenReq, ds: int -> DbHandle): bool =
    rs.keys().exists(id => {
      val r = rs.get(id)
      val pending = not(r.settled) and r.phase != ReqDone
      val healthyDb = hasDb(ds, id) and not(ds.get(id).closed) and not(ds.get(id).forcedClosing)
      pending or healthyDb
    })

  pure def waitingCount(cs: int -> Caller): int =
    CALLERS.filter(c => isWaiting(cs.get(c).pc)).size()

  pure def allReqsDone(rs: int -> OpenReq): bool =
    rs.keys().forall(id => rs.get(id).phase == ReqDone)

  // Rejects every caller waiting on `rid` with `out`.
  pure def failWaiters(cs: int -> Caller, rid: int, out: Outcome): int -> Caller =
    CALLERS.mapBy(c => {
      val st = cs.get(c)
      if (isWaiting(st.pc) and st.slotId == SomeInt(rid)) {
        { ...st, pc: PcDone, outcome: out }
      } else {
        st
      }
    })

  // Delivers opened `db` (`rid`) to every caller currently waiting on `rid`.
  pure def deliverDbToWaiters(cs: int -> Caller, rid: int): int -> Caller =
    CALLERS.mapBy(c => {
      val st = cs.get(c)
      if (st.pc == PcWaitingOpen and st.slotId == SomeInt(rid)) {
        { ...st, pc: PcGotDb, dbId: SomeInt(rid) }
      } else if (st.pc == PcRetryingOpen and st.slotId == SomeInt(rid)) {
        { ...st, pc: PcInTx, dbId: SomeInt(rid) }
      } else {
        st
      }
    })

  pure val freshGhost: Ghost = {
    storesCreatedAfterClose: false,
    committed: Set(),
    txCommittedAfterClose: false,
    txAbortedAfterClose: false,
    forcedCloseSeen: false,
    blockedThenLateClosed: false,
    duplicateOpenWhileHealthy: false,
  }

  // ---- Initialization ----
  action init = all {
    connClosed' = false,
    currentSlot' = NoInt,
    reqs' = Map(),
    dbs' = Map(),
    callers' = CALLERS.mapBy(_ => {
      pc: PcIdle,
      slotId: NoInt,
      dbId: NoInt,
      outcome: OutNone,
      retriedAfterForcedClose: false,
    }),
    nextReqId' = 1,
    ghost' = freshGhost,
  }

  // ---- Action 1: Caller starts `Connection.transact()` -> `#acquire()` ----
  action startTransact(cid: int): bool = {
    val st = callers.get(cid)
    all {
      st.pc == PcIdle,
      if (connClosed) {
        all {
          callers' = callers.put(cid, { ...st, pc: PcDone, outcome: OutClosed }),
          connClosed' = connClosed,
          currentSlot' = currentSlot,
          reqs' = reqs,
          dbs' = dbs,
          nextReqId' = nextReqId,
          ghost' = ghost,
        }
      } else {
        match currentSlot {
          | SomeInt(rid) => {
            // Reuse existing live or pending slot (`Connection.#db`).
            val r = reqs.get(rid)
            if (r.phase == ReqDone and hasDb(dbs, rid)) {
              all {
                callers' = callers.put(cid, { ...st, pc: PcGotDb, slotId: SomeInt(rid), dbId: SomeInt(rid) }),
                connClosed' = connClosed,
                currentSlot' = currentSlot,
                reqs' = reqs,
                dbs' = dbs,
                nextReqId' = nextReqId,
                ghost' = ghost,
              }
            } else {
              all {
                callers' = callers.put(cid, { ...st, pc: PcWaitingOpen, slotId: SomeInt(rid) }),
                connClosed' = connClosed,
                currentSlot' = currentSlot,
                reqs' = reqs,
                dbs' = dbs,
                nextReqId' = nextReqId,
                ghost' = ghost,
              }
            }
          }
          | NoInt => all {
            nextReqId <= MAX_REQS,
            val rid = nextReqId
            all {
              currentSlot' = SomeInt(rid),
              reqs' = reqs.put(rid, { phase: ReqPending, settled: false }),
              callers' = callers.put(cid, { ...st, pc: PcWaitingOpen, slotId: SomeInt(rid) }),
              nextReqId' = nextReqId + 1,
              ghost' = {
                ...ghost,
                duplicateOpenWhileHealthy: ghost.duplicateOpenWhileHealthy or hasHealthySlot(reqs, dbs),
              },
              connClosed' = connClosed,
              dbs' = dbs,
            }
          }
        }
      }
    }
  }

  // ---- Action 2: Caller calls `beginTransaction()` (with single coalesced retry on forced-closing DB) ----
  action beginTx(cid: int): bool = {
    val st = callers.get(cid)
    all {
      st.pc == PcGotDb,
      if (connClosed) {
        all {
          callers' = callers.put(cid, { ...st, pc: PcDone, outcome: OutClosed }),
          connClosed' = connClosed,
          currentSlot' = currentSlot,
          reqs' = reqs,
          dbs' = dbs,
          nextReqId' = nextReqId,
          ghost' = ghost,
        }
      } else {
        val did = unwrapInt(st.dbId)
        all {
          st.dbId != NoInt,
          val db = dbs.get(did)
          if (not(db.closed) and not(db.forcedClosing)) {
            // Fast path: healthy DB handle -> transaction begins.
            all {
              callers' = callers.put(cid, { ...st, pc: PcInTx }),
              connClosed' = connClosed,
              currentSlot' = currentSlot,
              reqs' = reqs,
              dbs' = dbs,
              nextReqId' = nextReqId,
              ghost' = ghost,
            }
          } else {
            // `isClosingConnectionError`: clear `#db` only if it still points to `first.slot`,
            // close `first.db`, and call `#acquire()` once to coalesce onto a replacement handle.
            val clearedSlot = if (currentSlot == st.slotId) NoInt else currentSlot
            val dbsAfterClose = dbs.put(did, { ...db, closed: true })
            val wasForcedClose = db.forcedClosing
            match clearedSlot {
              | SomeInt(otherRid) => {
                val r2 = reqs.get(otherRid)
                if (r2.phase == ReqDone and hasDb(dbsAfterClose, otherRid)) {
                  val db2 = dbsAfterClose.get(otherRid)
                  val nextCaller = if (db2.closed or db2.forcedClosing) {
                    { ...st, pc: PcDone, slotId: SomeInt(otherRid), dbId: SomeInt(otherRid), outcome: OutUnavailable, retriedAfterForcedClose: wasForcedClose }
                  } else {
                    { ...st, pc: PcInTx, slotId: SomeInt(otherRid), dbId: SomeInt(otherRid), retriedAfterForcedClose: wasForcedClose }
                  }
                  all {
                    currentSlot' = clearedSlot,
                    dbs' = dbsAfterClose,
                    callers' = callers.put(cid, nextCaller),
                    connClosed' = connClosed,
                    reqs' = reqs,
                    nextReqId' = nextReqId,
                    ghost' = ghost,
                  }
                } else {
                  all {
                    currentSlot' = clearedSlot,
                    dbs' = dbsAfterClose,
                    callers' = callers.put(cid, { ...st, pc: PcRetryingOpen, slotId: SomeInt(otherRid), dbId: NoInt, retriedAfterForcedClose: wasForcedClose }),
                    connClosed' = connClosed,
                    reqs' = reqs,
                    nextReqId' = nextReqId,
                    ghost' = ghost,
                  }
                }
              }
              | NoInt => all {
                nextReqId <= MAX_REQS,
                val rid = nextReqId
                all {
                  currentSlot' = SomeInt(rid),
                  reqs' = reqs.put(rid, { phase: ReqPending, settled: false }),
                  dbs' = dbsAfterClose,
                  callers' = callers.put(cid, { ...st, pc: PcRetryingOpen, slotId: SomeInt(rid), dbId: NoInt, retriedAfterForcedClose: wasForcedClose }),
                  nextReqId' = nextReqId + 1,
                  ghost' = {
                    ...ghost,
                    duplicateOpenWhileHealthy:
                      ghost.duplicateOpenWhileHealthy or hasHealthySlot(reqs, dbsAfterClose),
                  },
                  connClosed' = connClosed,
                }
              }
            }
          }
        }
      }
    }
  }

  // ---- Action 3: In-flight `IDBTransaction` ends, then `transact()` tells its caller ----
  // `close()` aborts every running transaction, but one whose commit already started still commits.
  // The browser may abort one at any time, for example for want of space.
  action endTx(cid: int, committed: bool): bool = {
    val st = callers.get(cid)
    all {
      st.pc == PcInTx,
      callers' = callers.put(cid, { ...st, pc: PcTxEnded(committed) }),
      ghost' = {
        ...ghost,
        committed: if (committed) ghost.committed.union(Set(cid)) else ghost.committed,
        txCommittedAfterClose:
          ghost.txCommittedAfterClose or (committed and connClosed),
        txAbortedAfterClose: ghost.txAbortedAfterClose or (not(committed) and connClosed),
      },
      connClosed' = connClosed,
      currentSlot' = currentSlot,
      reqs' = reqs,
      dbs' = dbs,
      nextReqId' = nextReqId,
    }
  }

  // `runTransaction()` resolves on `complete`, whether or not `close()` ran since, and the `catch`
  // in `transact()` turns a failure into `InvalidStateError` once closed. The callers here write: one
  // that only reads gets `InvalidStateError` either way.
  action settleTx(cid: int): bool = {
    val st = callers.get(cid)
    match st.pc {
      | PcTxEnded(resolved) => all {
        callers' = callers.put(cid, {
          ...st,
          pc: PcDone,
          outcome: if (resolved) OutCommitted else if (connClosed) OutClosed else OutUnavailable,
        }),
        ghost' = ghost,
        connClosed' = connClosed,
        currentSlot' = currentSlot,
        reqs' = reqs,
        dbs' = dbs,
        nextReqId' = nextReqId,
      }
      | _ => all {
        false,
        callers' = callers,
        ghost' = ghost,
        connClosed' = connClosed,
        currentSlot' = currentSlot,
        reqs' = reqs,
        dbs' = dbs,
        nextReqId' = nextReqId,
      }
    }
  }

  // ---- Action 4: `Connection.close()` ----
  action closeConnection: bool = all {
    not(connClosed),
    reqs.keys().size() > 0 or CALLERS.exists(c => callers.get(c).pc != PcIdle),
    connClosed' = true,
    currentSlot' = NoInt,
    // `pending?.then((db) => db.close(), () => {})` closes any already-resolved current handle.
    dbs' = dbs.keys().mapBy(did => {
      val db = dbs.get(did)
      if (currentSlot == SomeInt(did)) { ...db, closed: true } else db
    }),
    // Aborting the close signal rejects every waiting caller immediately with `InvalidStateError`.
    callers' = CALLERS.mapBy(c => {
      val st = callers.get(c)
      if (isWaiting(st.pc)) { ...st, pc: PcDone, outcome: OutClosed } else st
    }),
    reqs' = reqs,
    nextReqId' = nextReqId,
    ghost' = ghost,
  }

  // ---- Action 5: `IDBOpenDBRequest.onupgradeneeded` ----
  action reqUpgrade(rid: int): bool = {
    val r = reqs.get(rid)
    all {
      rid.in(reqs.keys()),
      r.phase == ReqPending or r.phase == ReqBlocked,
      if (r.settled or connClosed) {
        // `db.ts`: aborts upgrade transaction immediately so no stores are created after close/blocked.
        val nextCallers = failWaiters(callers, rid, OutError)
        all {
          reqs' = reqs.put(rid, { ...r, phase: ReqDone, settled: true }),
          currentSlot' = if (currentSlot == SomeInt(rid)) NoInt else currentSlot,
          callers' = nextCallers,
          connClosed' = connClosed,
          dbs' = dbs,
          nextReqId' = nextReqId,
          ghost' = ghost,
        }
      } else {
        all {
          reqs' = reqs.put(rid, { ...r, phase: ReqUpgraded }),
          ghost' = {
            ...ghost,
            storesCreatedAfterClose: ghost.storesCreatedAfterClose or connClosed or r.settled,
          },
          connClosed' = connClosed,
          currentSlot' = currentSlot,
          dbs' = dbs,
          callers' = callers,
          nextReqId' = nextReqId,
        }
      }
    }
  }

  // ---- Action 6: `IDBOpenDBRequest.onblocked` ----
  action reqBlocked(rid: int): bool = {
    val r = reqs.get(rid)
    all {
      rid.in(reqs.keys()),
      r.phase == ReqPending,
      not(r.settled),
      val nextCallers = failWaiters(callers, rid, OutUnavailable)
      all {
        reqs' = reqs.put(rid, { ...r, phase: ReqBlocked, settled: true }),
        currentSlot' = if (currentSlot == SomeInt(rid)) NoInt else currentSlot,
        callers' = nextCallers,
        connClosed' = connClosed,
        dbs' = dbs,
        nextReqId' = nextReqId,
        ghost' = ghost,
      }
    }
  }

  // ---- Action 7: `IDBOpenDBRequest.onerror` ----
  action reqError(rid: int): bool = {
    val r = reqs.get(rid)
    all {
      rid.in(reqs.keys()),
      r.phase == ReqPending or r.phase == ReqUpgraded or r.phase == ReqBlocked,
      val nextCallers = failWaiters(callers, rid, OutError)
      all {
        reqs' = reqs.put(rid, { ...r, phase: ReqDone, settled: true }),
        currentSlot' = if (currentSlot == SomeInt(rid)) NoInt else currentSlot,
        callers' = nextCallers,
        connClosed' = connClosed,
        dbs' = dbs,
        nextReqId' = nextReqId,
        ghost' = ghost,
      }
    }
  }

  // ---- Action 8: `IDBOpenDBRequest.onsuccess` (with valid or corrupted schema) ----
  action reqSuccess(rid: int, schemaOk: bool): bool = {
    val r = reqs.get(rid)
    all {
      rid.in(reqs.keys()),
      r.phase == ReqPending or r.phase == ReqUpgraded or r.phase == ReqBlocked,
      if (r.settled or connClosed) {
        // Late `onsuccess` after `onblocked` or `Connection.close()`: immediately `db.close()`.
        all {
          reqs' = reqs.put(rid, { ...r, phase: ReqDone, settled: true }),
          dbs' = dbs.put(rid, { closed: true, forcedClosing: false }),
          ghost' = {
            ...ghost,
            blockedThenLateClosed: ghost.blockedThenLateClosed or (r.phase == ReqBlocked),
          },
          connClosed' = connClosed,
          currentSlot' = currentSlot,
          callers' = callers,
          nextReqId' = nextReqId,
        }
      } else if (not(schemaOk)) {
        // `validateDatabaseSchema(db)` rejects with `corrupted` and calls `db.close()`.
        val nextCallers = failWaiters(callers, rid, OutCorrupted)
        all {
          reqs' = reqs.put(rid, { ...r, phase: ReqDone, settled: true }),
          dbs' = dbs.put(rid, { closed: true, forcedClosing: false }),
          currentSlot' = if (currentSlot == SomeInt(rid)) NoInt else currentSlot,
          callers' = nextCallers,
          connClosed' = connClosed,
          nextReqId' = nextReqId,
          ghost' = ghost,
        }
      } else {
        val nextCallers = deliverDbToWaiters(callers, rid)
        all {
          reqs' = reqs.put(rid, { ...r, phase: ReqDone, settled: true }),
          dbs' = dbs.put(rid, { closed: false, forcedClosing: false }),
          callers' = nextCallers,
          connClosed' = connClosed,
          currentSlot' = currentSlot,
          nextReqId' = nextReqId,
          ghost' = ghost,
        }
      }
    }
  }

  // ---- Action 9: Live DB browser events (`onversionchange` / browser forced close) ----
  action dbVersionChange(did: int): bool = all {
    did.in(dbs.keys()),
    not(dbs.get(did).closed),
    dbs' = dbs.put(did, { ...dbs.get(did), closed: true }),
    currentSlot' = if (currentSlot == SomeInt(did)) NoInt else currentSlot,
    connClosed' = connClosed,
    reqs' = reqs,
    callers' = callers,
    nextReqId' = nextReqId,
    ghost' = ghost,
  }

  action dbForcedClosing(did: int): bool = all {
    did.in(dbs.keys()),
    not(dbs.get(did).closed),
    not(dbs.get(did).forcedClosing),
    dbs' = dbs.put(did, { ...dbs.get(did), forcedClosing: true }),
    ghost' = { ...ghost, forcedCloseSeen: true },
    currentSlot' = currentSlot,
    connClosed' = connClosed,
    reqs' = reqs,
    callers' = callers,
    nextReqId' = nextReqId,
  }

  // ---- Stuttering step (keeps TLC deadlock-free at terminal closed states) ----
  action stutter: bool = all {
    connClosed' = connClosed,
    currentSlot' = currentSlot,
    reqs' = reqs,
    dbs' = dbs,
    callers' = callers,
    nextReqId' = nextReqId,
    ghost' = ghost,
  }

  action step: bool = any {
    nondet cid = CALLERS.oneOf()
    any {
      startTransact(cid),
      beginTx(cid),
      { nondet committed = Set(true, false).oneOf() endTx(cid, committed) },
      settleTx(cid),
    },
    closeConnection,
    all {
      reqs.keys().size() > 0,
      nondet rid = reqs.keys().oneOf()
      any {
        reqUpgrade(rid),
        reqBlocked(rid),
        reqError(rid),
        reqSuccess(rid, true),
        reqSuccess(rid, false),
      },
    },
    all {
      dbs.keys().size() > 0,
      nondet did = dbs.keys().oneOf()
      any {
        dbVersionChange(did),
        dbForcedClosing(did),
      },
    },
    stutter,
  }

  // =========================================================================
  // Formal Safety Invariants
  // =========================================================================

  // C1: Once closed and every pending `indexedDB.open` has settled, ZERO live handles leak.
  invariant invNoLeakedOpenHandlesAfterClose =
    (connClosed and allReqsDone(reqs)) implies dbs.keys().forall(did => dbs.get(did).closed)

  // C2: A caller told `InvalidStateError` wrote nothing, and one whose transaction committed is told so.
  invariant invClosedMeansNothingWritten =
    CALLERS.forall(c => {
      val st = callers.get(c)
      st.pc == PcDone implies (c.in(ghost.committed) iff st.outcome == OutCommitted)
    })

  // C3: Closing immediately clears `#db` and rejects every waiting caller.
  invariant invNoDeadlockedWaitersAfterClose =
    connClosed implies (currentSlot == NoInt and waitingCount(callers) == 0)

  // C4: Late/post-close `onupgradeneeded` never creates stores.
  invariant invNoStoresCreatedAfterClose =
    not(ghost.storesCreatedAfterClose)

  // C5: `#db` points to a request still open, or to the database it opened: one that failed is let go.
  invariant invCurrentSlotValid =
    match currentSlot {
      | NoInt => true
      | SomeInt(rid) => not(reqs.get(rid).settled) or (hasDb(dbs, rid) and not(dbs.get(rid).closed))
    }

  // C6: Callers coalesce onto an active/healthy slot and never open a duplicate replacement request.
  invariant invCoalescedReconnectSingleReplacement =
    not(ghost.duplicateOpenWhileHealthy)

  // =========================================================================
  // Reachability Observations (prove the spec is non-vacuous)
  // =========================================================================

  // Both callers recover from a browser-forced close on DB 1 by coalescing onto ONE replacement DB (req 2).
  observation obsCoalescedReconnect =
    ghost.forcedCloseSeen
      and nextReqId == 3
      and dbs.keys() == Set(1, 2)
      and dbs.get(1).closed
      and dbs.get(1).forcedClosing
      and CALLERS.forall(c =>
        callers.get(c).retriedAfterForcedClose
          and callers.get(c).outcome == OutCommitted
          and callers.get(c).dbId == SomeInt(2)
      )

  // A blocked open later fires late onsuccess and cleanly closes the late handle without leaking.
  observation obsBlockedThenLateSuccessClosed =
    ghost.blockedThenLateClosed
      and 1.in(reqs.keys())
      and reqs.get(1).phase == ReqDone
      and 1.in(dbs.keys())
      and dbs.get(1).closed

  // A commit already under way when `close()` runs still commits.
  observation obsInFlightTxCommittedAfterClose =
    ghost.txCommittedAfterClose

  observation obsTxAbortedAfterClose =
    ghost.txAbortedAfterClose

  // =========================================================================
  // Executable Quint Scenario Tests (`quint test`)
  // =========================================================================

  run coalescedForcedCloseReconnectTest =
    init
      .then(startTransact(0))
      .then(startTransact(1))
      .then(reqSuccess(1, true))
      .then(dbForcedClosing(1))
      .then(beginTx(0))   // opens replacement req 2
      .then(beginTx(1))   // coalesces onto req 2 (no req 3!)
      .then(reqSuccess(2, true))
      .then(endTx(0, true)).then(settleTx(0))
      .then(endTx(1, true)).then(settleTx(1))
      .expect(
        nextReqId == 3
        and ghost.forcedCloseSeen
        and not(ghost.duplicateOpenWhileHealthy)
        and CALLERS.forall(c =>
          callers.get(c).retriedAfterForcedClose
            and callers.get(c).outcome == OutCommitted
            and callers.get(c).dbId == SomeInt(2)
        )
        and dbs.get(1).closed
        and dbs.get(1).forcedClosing
        and not(dbs.get(2).closed)
      )

  run versionChangeThenLaterForcedCloseNotFalseWitnessTest =
    init
      .then(startTransact(0))
      .then(startTransact(1))
      .then(reqSuccess(1, true))
      .then(dbVersionChange(1))   // ordinary versionchange on DB 1 (NOT forced close)
      .then(beginTx(0))
      .then(beginTx(1))
      .then(reqSuccess(2, true))
      .then(endTx(0, true)).then(settleTx(0))
      .then(endTx(1, true)).then(settleTx(1))
      .then(dbForcedClosing(2))   // unrelated forced close on DB 2
      .expect(
        not(dbs.get(1).forcedClosing)
        and CALLERS.forall(c => not(callers.get(c).retriedAfterForcedClose))
      )

  run closeWhileBlockedAbortsLateUpgradeTest =
    init
      .then(startTransact(0))
      .then(closeConnection)
      .expect(callers.get(0).outcome == OutClosed)
      .then(reqUpgrade(1))
      .expect(reqs.get(1).phase == ReqDone and not(ghost.storesCreatedAfterClose))

  run blockedThenLateSuccessClosesHandleTest =
    init
      .then(startTransact(0))
      .then(reqBlocked(1))
      .expect(callers.get(0).outcome == OutUnavailable and currentSlot == NoInt)
      .then(reqSuccess(1, true))
      .expect(dbs.get(1).closed and ghost.blockedThenLateClosed)
}

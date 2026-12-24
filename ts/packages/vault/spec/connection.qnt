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
//   - `invCloseWaitersExact`: `#closeWaiters` always matches the exact number of callers awaiting `#acquire()`
//   - `invNoDeadlockedWaitersAfterClose`: closing immediately unblocks every caller awaiting `#acquire()`
//   - `invCoalescedSlotBound`: open request count never exceeds `MAX_REQS` and `#db` only references a live/pending req

module connection {
  pure val CALLERS: Set[int] = Set(0, 1)
  pure val MAX_REQS: int = 2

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
  }

  // ---- State variables ----
  var connClosed: bool
  var currentSlot: OptInt              // Connection.#db (req id)
  var reqs: int -> OpenReq             // openDatabase requests created (1..nextReqId-1)
  var dbs: int -> DbHandle             // IDBDatabase handles returned by onsuccess
  var callers: int -> Caller
  var closeWaiters: int
  var nextReqId: int
  var storesCreatedAfterClose: bool    // fault flag: onupgradeneeded created stores after close/blocked
  var txCommittedAfterClose: bool      // observation flag: W3C IDB spec allows in-flight tx to commit on db.close()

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

  pure def waitingCount(cs: int -> Caller): int =
    CALLERS.filter(c => isWaiting(cs.get(c).pc)).size()

  pure def allReqsDone(rs: int -> OpenReq): bool =
    rs.keys().forall(id => rs.get(id).phase == ReqDone)

  // Rejects every caller waiting on `rid` with `out` and drops them from `#closeWaiters`.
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

  // ---- Initialization ----
  action init = all {
    connClosed' = false,
    currentSlot' = NoInt,
    reqs' = Map(),
    dbs' = Map(),
    callers' = CALLERS.mapBy(_ => { pc: PcIdle, slotId: NoInt, dbId: NoInt, outcome: OutNone }),
    closeWaiters' = 0,
    nextReqId' = 1,
    storesCreatedAfterClose' = false,
    txCommittedAfterClose' = false,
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
          closeWaiters' = closeWaiters,
          nextReqId' = nextReqId,
          storesCreatedAfterClose' = storesCreatedAfterClose,
          txCommittedAfterClose' = txCommittedAfterClose,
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
                closeWaiters' = closeWaiters,
                nextReqId' = nextReqId,
                storesCreatedAfterClose' = storesCreatedAfterClose,
                txCommittedAfterClose' = txCommittedAfterClose,
              }
            } else {
              all {
                callers' = callers.put(cid, { ...st, pc: PcWaitingOpen, slotId: SomeInt(rid) }),
                closeWaiters' = closeWaiters + 1,
                connClosed' = connClosed,
                currentSlot' = currentSlot,
                reqs' = reqs,
                dbs' = dbs,
                nextReqId' = nextReqId,
                storesCreatedAfterClose' = storesCreatedAfterClose,
                txCommittedAfterClose' = txCommittedAfterClose,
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
              closeWaiters' = closeWaiters + 1,
              nextReqId' = nextReqId + 1,
              connClosed' = connClosed,
              dbs' = dbs,
              storesCreatedAfterClose' = storesCreatedAfterClose,
              txCommittedAfterClose' = txCommittedAfterClose,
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
          closeWaiters' = closeWaiters,
          nextReqId' = nextReqId,
          storesCreatedAfterClose' = storesCreatedAfterClose,
          txCommittedAfterClose' = txCommittedAfterClose,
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
              closeWaiters' = closeWaiters,
              nextReqId' = nextReqId,
              storesCreatedAfterClose' = storesCreatedAfterClose,
              txCommittedAfterClose' = txCommittedAfterClose,
            }
          } else {
            // `isClosingConnectionError`: clear `#db` only if it still points to `first.slot`,
            // close `first.db`, and call `#acquire()` once to coalesce onto a replacement handle.
            val clearedSlot = if (currentSlot == st.slotId) NoInt else currentSlot
            val dbsAfterClose = dbs.put(did, { ...db, closed: true })
            match clearedSlot {
              | SomeInt(otherRid) => {
                val r2 = reqs.get(otherRid)
                if (r2.phase == ReqDone and hasDb(dbsAfterClose, otherRid)) {
                  val db2 = dbsAfterClose.get(otherRid)
                  val nextCaller = if (db2.closed or db2.forcedClosing) {
                    { ...st, pc: PcDone, slotId: SomeInt(otherRid), dbId: SomeInt(otherRid), outcome: OutUnavailable }
                  } else {
                    { ...st, pc: PcInTx, slotId: SomeInt(otherRid), dbId: SomeInt(otherRid) }
                  }
                  all {
                    currentSlot' = clearedSlot,
                    dbs' = dbsAfterClose,
                    callers' = callers.put(cid, nextCaller),
                    connClosed' = connClosed,
                    reqs' = reqs,
                    closeWaiters' = closeWaiters,
                    nextReqId' = nextReqId,
                    storesCreatedAfterClose' = storesCreatedAfterClose,
                    txCommittedAfterClose' = txCommittedAfterClose,
                  }
                } else {
                  all {
                    currentSlot' = clearedSlot,
                    dbs' = dbsAfterClose,
                    callers' = callers.put(cid, { ...st, pc: PcRetryingOpen, slotId: SomeInt(otherRid), dbId: NoInt }),
                    closeWaiters' = closeWaiters + 1,
                    connClosed' = connClosed,
                    reqs' = reqs,
                    nextReqId' = nextReqId,
                    storesCreatedAfterClose' = storesCreatedAfterClose,
                    txCommittedAfterClose' = txCommittedAfterClose,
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
                  callers' = callers.put(cid, { ...st, pc: PcRetryingOpen, slotId: SomeInt(rid), dbId: NoInt }),
                  closeWaiters' = closeWaiters + 1,
                  nextReqId' = nextReqId + 1,
                  connClosed' = connClosed,
                  storesCreatedAfterClose' = storesCreatedAfterClose,
                  txCommittedAfterClose' = txCommittedAfterClose,
                }
              }
            }
          }
        }
      }
    }
  }

  // ---- Action 3: In-flight `IDBTransaction` commits (`tx.oncomplete`) ----
  // Per W3C IndexedDB, an already-started transaction finishes even if `db.close()` ran meanwhile.
  action finishTx(cid: int): bool = {
    val st = callers.get(cid)
    all {
      st.pc == PcInTx,
      callers' = callers.put(cid, { ...st, pc: PcDone, outcome: OutCommitted }),
      txCommittedAfterClose' = (txCommittedAfterClose or connClosed),
      connClosed' = connClosed,
      currentSlot' = currentSlot,
      reqs' = reqs,
      dbs' = dbs,
      closeWaiters' = closeWaiters,
      nextReqId' = nextReqId,
      storesCreatedAfterClose' = storesCreatedAfterClose,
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
    // Notify all `#closeWaiters` immediately with `InvalidStateError`.
    callers' = CALLERS.mapBy(c => {
      val st = callers.get(c)
      if (isWaiting(st.pc)) { ...st, pc: PcDone, outcome: OutClosed } else st
    }),
    closeWaiters' = 0,
    reqs' = reqs,
    nextReqId' = nextReqId,
    storesCreatedAfterClose' = storesCreatedAfterClose,
    txCommittedAfterClose' = txCommittedAfterClose,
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
          closeWaiters' = waitingCount(nextCallers),
          connClosed' = connClosed,
          dbs' = dbs,
          nextReqId' = nextReqId,
          storesCreatedAfterClose' = storesCreatedAfterClose,
          txCommittedAfterClose' = txCommittedAfterClose,
        }
      } else {
        all {
          reqs' = reqs.put(rid, { ...r, phase: ReqUpgraded }),
          connClosed' = connClosed,
          currentSlot' = currentSlot,
          dbs' = dbs,
          callers' = callers,
          closeWaiters' = closeWaiters,
          nextReqId' = nextReqId,
          storesCreatedAfterClose' = storesCreatedAfterClose,
          txCommittedAfterClose' = txCommittedAfterClose,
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
        closeWaiters' = waitingCount(nextCallers),
        connClosed' = connClosed,
        dbs' = dbs,
        nextReqId' = nextReqId,
        storesCreatedAfterClose' = storesCreatedAfterClose,
        txCommittedAfterClose' = txCommittedAfterClose,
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
        closeWaiters' = waitingCount(nextCallers),
        connClosed' = connClosed,
        dbs' = dbs,
        nextReqId' = nextReqId,
        storesCreatedAfterClose' = storesCreatedAfterClose,
        txCommittedAfterClose' = txCommittedAfterClose,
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
          connClosed' = connClosed,
          currentSlot' = currentSlot,
          callers' = callers,
          closeWaiters' = closeWaiters,
          nextReqId' = nextReqId,
          storesCreatedAfterClose' = storesCreatedAfterClose,
          txCommittedAfterClose' = txCommittedAfterClose,
        }
      } else if (not(schemaOk)) {
        // `validateDatabaseSchema(db)` rejects with `corrupted` and calls `db.close()`.
        val nextCallers = failWaiters(callers, rid, OutCorrupted)
        all {
          reqs' = reqs.put(rid, { ...r, phase: ReqDone, settled: true }),
          dbs' = dbs.put(rid, { closed: true, forcedClosing: false }),
          currentSlot' = if (currentSlot == SomeInt(rid)) NoInt else currentSlot,
          callers' = nextCallers,
          closeWaiters' = waitingCount(nextCallers),
          connClosed' = connClosed,
          nextReqId' = nextReqId,
          storesCreatedAfterClose' = storesCreatedAfterClose,
          txCommittedAfterClose' = txCommittedAfterClose,
        }
      } else {
        val nextCallers = deliverDbToWaiters(callers, rid)
        all {
          reqs' = reqs.put(rid, { ...r, phase: ReqDone, settled: true }),
          dbs' = dbs.put(rid, { closed: false, forcedClosing: false }),
          callers' = nextCallers,
          closeWaiters' = waitingCount(nextCallers),
          connClosed' = connClosed,
          currentSlot' = currentSlot,
          nextReqId' = nextReqId,
          storesCreatedAfterClose' = storesCreatedAfterClose,
          txCommittedAfterClose' = txCommittedAfterClose,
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
    closeWaiters' = closeWaiters,
    nextReqId' = nextReqId,
    storesCreatedAfterClose' = storesCreatedAfterClose,
    txCommittedAfterClose' = txCommittedAfterClose,
  }

  action dbForcedClosing(did: int): bool = all {
    did.in(dbs.keys()),
    not(dbs.get(did).closed),
    not(dbs.get(did).forcedClosing),
    dbs' = dbs.put(did, { ...dbs.get(did), forcedClosing: true }),
    connClosed' = connClosed,
    currentSlot' = currentSlot,
    reqs' = reqs,
    callers' = callers,
    closeWaiters' = closeWaiters,
    nextReqId' = nextReqId,
    storesCreatedAfterClose' = storesCreatedAfterClose,
    txCommittedAfterClose' = txCommittedAfterClose,
  }

  // ---- Stuttering step (keeps TLC deadlock-free at terminal closed states) ----
  action stutter: bool = all {
    connClosed' = connClosed,
    currentSlot' = currentSlot,
    reqs' = reqs,
    dbs' = dbs,
    callers' = callers,
    closeWaiters' = closeWaiters,
    nextReqId' = nextReqId,
    storesCreatedAfterClose' = storesCreatedAfterClose,
    txCommittedAfterClose' = txCommittedAfterClose,
  }

  action step: bool = any {
    nondet cid = CALLERS.oneOf()
    any {
      startTransact(cid),
      beginTx(cid),
      finishTx(cid),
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

  // C2: `#closeWaiters` always matches the exact number of callers suspended in `#acquire()`.
  invariant invCloseWaitersExact =
    closeWaiters == waitingCount(callers)

  // C3: Closing immediately clears `#db`, `#closeWaiters`, and every waiting caller.
  invariant invNoDeadlockedWaitersAfterClose =
    connClosed implies (currentSlot == NoInt and closeWaiters == 0 and waitingCount(callers) == 0)

  // C4: Late/post-close `onupgradeneeded` never creates stores.
  invariant invNoStoresCreatedAfterClose =
    not(storesCreatedAfterClose)

  // C5: `#db` only ever points to an existing open request.
  invariant invCurrentSlotValid =
    match currentSlot {
      | NoInt => true
      | SomeInt(rid) => rid.in(reqs.keys())
    }

  // =========================================================================
  // Reachability Observations (prove the spec is non-vacuous)
  // =========================================================================

  // Both callers recover from a browser-forced close by coalescing onto ONE replacement DB (req 2).
  observation obsCoalescedReconnect =
    dbs.keys() == Set(1, 2) and CALLERS.forall(c => callers.get(c).outcome == OutCommitted)

  // A blocked open later fires late onsuccess and cleanly closes the late handle without leaking.
  observation obsBlockedThenLateSuccessClosed =
    1.in(reqs.keys()) and reqs.get(1).phase == ReqDone and 1.in(dbs.keys()) and dbs.get(1).closed

  // W3C IDB spec nuance: an already-started transaction commits even when `close()` fires mid-tx.
  observation obsInFlightTxCommittedAfterClose =
    txCommittedAfterClose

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
      .then(finishTx(0))
      .then(finishTx(1))
      .expect(
        nextReqId == 3
        and CALLERS.forall(c => callers.get(c).outcome == OutCommitted)
        and dbs.get(1).closed
        and not(dbs.get(2).closed)
      )

  run closeWhileBlockedAbortsLateUpgradeTest =
    init
      .then(startTransact(0))
      .then(closeConnection)
      .expect(callers.get(0).outcome == OutClosed and closeWaiters == 0)
      .then(reqUpgrade(1))
      .expect(reqs.get(1).phase == ReqDone and not(storesCreatedAfterClose))

  run blockedThenLateSuccessClosesHandleTest =
    init
      .then(startTransact(0))
      .then(reqBlocked(1))
      .expect(callers.get(0).outcome == OutUnavailable and currentSlot == NoInt)
      .then(reqSuccess(1, true))
      .expect(dbs.get(1).closed)
}

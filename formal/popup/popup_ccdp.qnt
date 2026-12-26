// ============================================================================
// libID 1B Popup Transport + CCDP Asynchronous Concurrency Model (Quint 0.35.1)
// Target specifications (pinned at libid@03390823, post-#401/#407):
//   - specs/popup-transport.md (SP-POPUP-01..06, REQ-POPUP-ALLOW-01..04 exact-origin opener path,
//                               REQ-POPUP-DELIVER-01..06, REQ-POPUP-CONT-01..07 excl. 05A/Fallback Carrier,
//                               REQ-POPUP-CONTROL-01..02/04A/05..06/08 + direct-control refusal of 04,
//                               REQ-POPUP-LIFE-02..07 opener/continuity paths, REQ-POPUP-FAIL-02)
//   - specs/ccdp.md            (SP-CCDP-01, REQ-CCDP-03..08, REQ-CCDP-08A/08B;
//                               opener-cause document `DocOpenerCause` modeled for
//                               Callback opener failures, REQ-CCDP-03A/03B UI copy excluded)
//   - specs/ccdp-distribution.md (REQ-DIST-03)
//   - specs/oauth-bridge.md    (REQ-BRIDGE-01..04)
// Implementation references (libid@03390823, post-#401/#407):
//   - ts/packages/popup/src/port.ts        (lines 89-221, 293-309)
//   - ts/packages/popup/src/keeper.ts      (lines 39-89, 240-277, 312-329)
//   - ts/packages/popup/src/worker.ts      (lines 111-198)
//   - ts/packages/popup/src/connection.ts  (lines 298-317, 328-362, 383-393,
//                                           434-437, 467-470, 503-558, 627-680,
//                                           748-751, 771-801, 865-893, 960-982,
//                                           1016-1091)
//   - ts/packages/ceremony/src/ccdp/client/ceremony.ts (lines 226-272, 301-310, 346-388)
//   - ts/packages/ceremony/src/ccdp/client/sequence.ts (lines 37-118)
//   - ts/packages/ceremony/src/ccdp/documents/prefetch.ts (lines 24-49, 78-85)
//   - ts/packages/ceremony/src/ccdp/documents/callback.ts (lines 127-145)
//   - ts/packages/ceremony/src/ccdp/documents/prover.ts   (lines 47-78, 95-173, 212-268)
//
// Deployment & profile scope:
//   - Models the split-origin deployment (`bridgeOrigin != ccdpOrigin`,
//     `specs/ccdp.md:1032-1037`), where Bridge ("bridge") and CCDP ("ccdp") are
//     distinct browser origins; same-origin Bridge (`ceremony.ts:234-236`) is
//     documented in `formal/popup/README.md`.
//   - Models the notarized proving profile (abstracting the six X/GitHub proving
//     operations at `specs/ccdp.md:632`, `notarized/events.ts:6` into `"notary"` and
//     `"zk"` buckets); OIDC `"zk"`-only profiles (`specs/ccdp.md:632-634`,
//     `google/1/events.ts:5`, `telegram/1/events.ts:5`), per-platform operation-set
//     and dependency checking (`sequence.ts:107-108`), `navigate` control, destination
//     validation (`REQ-POPUP-CONTROL-03`), origin patterns, native-anchor binding,
//     opaque fragments, launch checks (`REQ-POPUP-LIFE-07/08`), and the optional
//     Fallback Carrier are explicitly excluded (see `formal/popup/README.md`).
// ============================================================================

module popup_ccdp {

  // --- Domains & Types ------------------------------------------------------

  type Origin = str // "app" | "evil_app" | "other_app" | "ccdp" | "bridge" | "oauth"

  type DocKind =
    | DocPrefetch
    | DocAuth
    | DocCallback
    | DocOpenerCause
    | DocProverUnisolated
    | DocProverFallbackPending
    | DocProverIsolated
    | DocTransportGeneric // Standalone `@libid/popup` started-port FIFO test mode (NOT CCDP)
    | DocClosed

  type CcdpPhase =
    | PhasePrefetch
    | PhaseAuth
    | PhaseProving
    | PhaseTerminal

  type Outcome =
    | OutcomeNone
    | OutcomeProof
    | OutcomeDenied
    | OutcomeFailed

  type ReturnKind =
    | RetNone
    | RetAccepted
    | RetDenied
    | RetInvalid

  type PortMsg =
    | CtrlAck                     // Step 3 handshake echo on MessagePort
    | CtrlRefuse                  // Step 3 handshake refusal (terminal!)
    | CtrlClosePopup              // Remote close control
    | CtrlDocumentDeparted        // Popup document departure / close notification
    | MsgMalformed                // Malformed / wrong-direction transport frame (`connection.ts:328-353`)
    | MsgPrefetchDone             // Phase 1: Prefetch -> App
    | MsgAuthDone                 // Phase 2: Callback (Bridge) -> App
    | MsgProverFallback           // Phase 3a: Prover fallback retrospective notice
    | MsgProverStarted            // Phase 3b: Isolated Prover (CCDP) -> App
    | MsgAppAux(int)              // Generic `@libid/popup` transport FIFO test msg (NOT CCDP)
    | MsgProveIdentity(int)       // Phase 3c: Honest App -> Prover (monotonic seq for FIFO check)
    | MsgAdvProveIdentity(int)    // Adversarial/duplicate/premature ProveIdentity injection (distinct from honest sends for M1 audit)
    | MsgProvingEvent({ op: str, stage: str }) // Phase 4a: { op: "notary"|"zk", stage: "started"|"finished" }
    | MsgIdentityProof            // Phase 4b: Prover -> App (proof)
    | MsgUserDenied               // Phase 4b: Prover -> App (denial)
    | MsgCeremonyFailed           // Phase 1/2/3/4: Popup -> App (technical failure)

  type PortState = {
    portId: int,
    docGen: int,
    appOrigin: Origin,
    popupOrigin: Origin,
    appOpen: bool,
    popupOpen: bool,
    handshakeAcked: bool,
    appToPopup: List[PortMsg],
    popupToApp: List[PortMsg],
    appSentSeq: List[int],
    proverReceivedSeq: List[int],
    appSentMsgs: List[PortMsg],
    popupReceivedMsgs: List[PortMsg],
    popupSentMsgs: List[PortMsg],
    appReceivedMsgs: List[PortMsg]
  }

  type KeeperEntry = {
    present: bool,
    ownerOrigin: Origin,
    portId: int,
    peerOrigin: Origin,
    claimToken: int,
    backlog: List[PortMsg]
  }

  type KeeperClaimRecord = {
    keptToken: int,
    presentedToken: int,
    isReplacementDoc: bool
  }

  // Tracks per-hop capability claims and non-evicting rogue-claim rejections
  // (`REQ-POPUP-CONT-01`, `SP-POPUP-06`, `worker.ts:116-198`).
  type KeeperClaimAudit = {
    claims: List[KeeperClaimRecord],
    lastRejectedToken: int,
    rejectedCount: int,
    justRejected: bool,
    preKeeper: KeeperEntry,
    prePortOpen: bool
  }

  type HandshakeReq = {
    pending: bool,
    popupOrigin: Origin,
    popupDoc: DocKind,
    docGen: int
  }

  type CredentialHandoff = {
    destOrigin: Origin,
    allowedOrigin: Origin
  }

  type ProverDeliveryRecord = {
    isolated: bool,
    doc: DocKind,
    portId: int,
    appOrigin: Origin
  }

  // Captures ALL 16 Application state variables + live active/pending port openness
  // (18 total properties) BEFORE a non-active/retired carrier delivery so
  // `inv_retired_carriers_inert` checks them against the ACTUAL COMMITTED POST-STATE
  // (`REQ-POPUP-CONTROL-08`)!
  type RetiredPreState = {
    present: bool,
    portId: int,
    origin: Origin,
    phase: CcdpPhase,
    outcome: Outcome,
    connClosed: bool,
    settle: int,
    active: int,
    pending: int,
    graceExp: bool,
    retired: Set[int],
    openerAlive: bool,
    pendingAuthNav: bool,
    authDone: bool,
    fallback: bool,
    provingObs: str -> str,
    prove: int,
    nextSeq: int,
    activePortOpen: bool,
    pendingPortOpen: bool
  }

  // Complete 100%-variable state snapshot (every single module `var` included!)
  // used to verify exact reachability of ALL 9 seeded initializer variants!
  type FullSnapshot = {
    appOrigin: Origin,
    appPhase: CcdpPhase,
    appOutcome: Outcome,
    appConnClosed: bool,
    appSettleCount: int,
    appActivePort: int,
    appPendingPort: int,
    appPendingGraceExpired: bool,
    appRetiredPorts: Set[int],
    appOpenerHandleAlive: bool,
    appPendingAuthNav: bool,
    appAuthDoneSeen: bool,
    appProverFallbackSeen: bool,
    appProvingObs: str -> str,
    appProveSentCount: int,
    nextAppSeq: int,
    popupDoc: DocKind,
    popupOrigin: Origin,
    popupGen: int,
    popupIsolated: bool,
    popupPort: int,
    popupPortStarted: bool,
    popupReturnKind: ReturnKind,
    popupAllowedAppOrigin: Origin,
    popupProverConsumedReturn: bool,
    popupProvingInFlight: bool,
    popupEnded: bool,
    popupOps: str -> str,
    popupKeeperChecked: bool,
    popupFallbackDone: bool,
    popupPrefetchWorkerReady: bool,
    popupPrefetchSent: bool,
    popupStartedSent: bool,
    hsReq: HandshakeReq,
    nextPortId: int,
    nextClaimToken: int,
    popupClaimToken: int,
    ports: int -> PortState,
    swKeeper: KeeperEntry,
    keeperClaimAudit: KeeperClaimAudit,
    phaseHistory: List[CcdpPhase],
    proverGateOrigin: Origin,
    terminalDeliveryOrigin: Origin,
    appProveSentOrigins: List[Origin],
    lastRetiredPreState: RetiredPreState,
    retiredDeliveryCount: int,
    popupSawProveRequest: bool,
    proverReturnAdmittedTriggered: bool,
    proverProofPort: int,
    proverProofOps: str -> str,
    credentialHandoffs: List[CredentialHandoff],
    proverDeliveries: List[ProverDeliveryRecord],
    outcomeHistory: List[Outcome],
    dupKeepTriggered: bool,
    keeperExpiredTriggered: bool,
    keeperPolicyMismatchTriggered: bool,
    fallbackUnavailableTriggered: bool,
    refusalTerminatedTriggered: bool,
    lostAtNavTriggered: bool,
    navRefusedTriggered: bool,
    windowLossDetectedTriggered: bool,
    activeDupAbortedTriggered: bool,
    postTerminalDupIgnoredTriggered: bool,
    decoderClosedTriggered: bool,
    bridgeResultRejectedTriggered: bool
  }

  // --- Helpers --------------------------------------------------------------

  pure def legalPhaseStep(a: CcdpPhase, b: CcdpPhase): bool =
    (a == b) or
    (a == PhasePrefetch and b == PhaseAuth) or
    (a == PhaseAuth and b == PhaseProving) or
    (b == PhaseTerminal)

  pure def isPrefixOf(pre: List[int], full: List[int]): bool =
    pre.length() <= full.length() and
    pre.indices().forall(i => pre[i] == full[i])

  pure def isPrefixOfMsg(pre: List[PortMsg], full: List[PortMsg]): bool =
    pre.length() <= full.length() and
    pre.indices().forall(i => pre[i] == full[i])

  pure def countProveIdentity(ms: List[PortMsg]): int =
    ms.foldl(0, (acc, m) => match m { | MsgProveIdentity(_) => acc + 1 | _ => acc })

  pure def isProveIdentityMsg(m: PortMsg): bool =
    match m { | MsgProveIdentity(_) => true | MsgAdvProveIdentity(_) => true | _ => false }

  pure def proveIdentitySeq(m: PortMsg): int =
    match m { | MsgProveIdentity(s) => s | MsgAdvProveIdentity(s) => s | _ => 0 }

  pure def docHasOutstandingHandshake(ps: int -> PortState, req: HandshakeReq, gen: int): bool =
    (req.pending and req.docGen == gen) or
    ps.keys().exists(pid =>
      val ch = ps.get(pid)
      ch.docGen == gen and not(ch.handshakeAcked)
    )

  pure def sendFromApp(ch: PortState, m: PortMsg): PortState = {
    ...ch,
    appToPopup: ch.appToPopup.append(m),
    appSentMsgs: ch.appSentMsgs.append(m)
  }

  pure def sendFromPopup(ch: PortState, m: PortMsg): PortState = {
    ...ch,
    popupToApp: ch.popupToApp.append(m),
    popupSentMsgs: ch.popupSentMsgs.append(m)
  }

  pure def sendFromPopupList(ch: PortState, ms: List[PortMsg]): PortState = {
    ...ch,
    popupToApp: ch.popupToApp.concat(ms),
    popupSentMsgs: ch.popupSentMsgs.concat(ms)
  }

  pure def auxSeqs(ms: List[PortMsg]): List[int] =
    ms.foldl([], (acc, m) => match m { | MsgAppAux(s) => acc.append(s) | _ => acc })

  pure def portAppOpen(ps: int -> PortState, pid: int): bool =
    pid != -1 and ps.keys().contains(pid) and ps.get(pid).appOpen

  pure def noRetiredPreState: RetiredPreState = {
    present: false,
    portId: -1,
    origin: "",
    phase: PhasePrefetch,
    outcome: OutcomeNone,
    connClosed: false,
    settle: 0,
    active: -1,
    pending: -1,
    graceExp: false,
    retired: Set(),
    openerAlive: false,
    pendingAuthNav: false,
    authDone: false,
    fallback: false,
    provingObs: Map(),
    prove: 0,
    nextSeq: 0,
    activePortOpen: false,
    pendingPortOpen: false
  }

  pure def isAllowedPopupOrigin(o: Origin): bool =
    o == "ccdp" or o == "bridge"

  pure def isProverDoc(d: DocKind): bool =
    d == DocProverUnisolated or d == DocProverIsolated

  pure def opHasState(m: str -> str, op: str, st: str): bool =
    if (m.keys().contains(op)) m.get(op) == st else false

  pure def emptyPort(pid: int, gen: int, ao: Origin, po: Origin): PortState = {
    portId: pid,
    docGen: gen,
    appOrigin: ao,
    popupOrigin: po,
    appOpen: true,
    popupOpen: true,
    handshakeAcked: false,
    appToPopup: [],
    popupToApp: [],
    appSentSeq: [],
    proverReceivedSeq: [],
    appSentMsgs: [],
    popupReceivedMsgs: [],
    popupSentMsgs: [],
    appReceivedMsgs: []
  }

  pure def emptyKeeper: KeeperEntry = {
    present: false,
    ownerOrigin: "",
    portId: -1,
    peerOrigin: "",
    claimToken: 0,
    backlog: []
  }

  pure def emptyKeeperClaimAudit: KeeperClaimAudit = {
    claims: [],
    lastRejectedToken: 0,
    rejectedCount: 0,
    justRejected: false,
    preKeeper: emptyKeeper,
    prePortOpen: false
  }

  pure def clearJustRejected(a: KeeperClaimAudit): KeeperClaimAudit = {
    ...a,
    justRejected: false
  }

  pure def noHandshakeReq: HandshakeReq = {
    pending: false,
    popupOrigin: "",
    popupDoc: DocClosed,
    docGen: 0
  }

  // Closes a port on the app side when retiring (`connection.ts:298, 356-362`)
  pure def closePortAppSide(ps: int -> PortState, pid: int): int -> PortState =
    if (pid != -1 and ps.keys().contains(pid))
      ps.put(pid, { ...ps.get(pid), appOpen: false })
    else
      ps

  // Canonical Phase-3 seed constructor (shared by `initAtProver` & all 6 Phase-3 reachability tests)
  pure def mkAtProverSnapshot(dip: bool, rk: ReturnKind): FullSnapshot = {
    val p1 = {
      ...emptyPort(1, 1, "app", "ccdp"),
      appOpen: false, popupOpen: false, handshakeAcked: true,
      popupSentMsgs: [MsgPrefetchDone], appReceivedMsgs: [MsgPrefetchDone]
    }
    val p2 = {
      ...emptyPort(2, 3, "app", "bridge"),
      appOpen: false, popupOpen: false, handshakeAcked: true,
      popupSentMsgs: [MsgAuthDone], appReceivedMsgs: [MsgAuthDone]
    }
    {
      appOrigin: "app",
      appPhase: PhaseAuth,
      appOutcome: OutcomeNone,
      appConnClosed: false,
      appSettleCount: 0,
      appActivePort: -1,
      appPendingPort: -1,
      appPendingGraceExpired: false,
      appRetiredPorts: Set(1, 2),
      appOpenerHandleAlive: true,
      appPendingAuthNav: false,
      appAuthDoneSeen: true,
      appProverFallbackSeen: false,
      appProvingObs: Map(),
      appProveSentCount: 0,
      nextAppSeq: 1,
      popupDoc: if (dip) DocProverIsolated else DocProverUnisolated,
      popupOrigin: "ccdp",
      popupGen: 4,
      popupIsolated: dip,
      popupPort: -1,
      popupPortStarted: false,
      popupReturnKind: rk,
      popupAllowedAppOrigin: "app",
      popupProverConsumedReturn: false,
      popupProvingInFlight: false,
      popupEnded: false,
      popupOps: Map(),
      popupKeeperChecked: false,
      popupFallbackDone: false,
      popupPrefetchWorkerReady: true,
      popupPrefetchSent: true,
      popupStartedSent: false,
      hsReq: noHandshakeReq,
      nextPortId: 3,
      nextClaimToken: 1,
      popupClaimToken: 0,
      ports: Map(1 -> p1, 2 -> p2),
      swKeeper: emptyKeeper,
      keeperClaimAudit: emptyKeeperClaimAudit,
      phaseHistory: [PhasePrefetch, PhaseAuth, PhaseAuth],
      proverGateOrigin: "",
      terminalDeliveryOrigin: "",
      appProveSentOrigins: [],
      lastRetiredPreState: noRetiredPreState,
      retiredDeliveryCount: 0,
      popupSawProveRequest: false,
      proverReturnAdmittedTriggered: false,
      proverProofPort: -1,
      proverProofOps: Map(),
      credentialHandoffs: [{ destOrigin: "ccdp", allowedOrigin: "app" }],
      proverDeliveries: [],
      outcomeHistory: [],
      dupKeepTriggered: false,
      keeperExpiredTriggered: false,
      keeperPolicyMismatchTriggered: false,
      fallbackUnavailableTriggered: false,
      refusalTerminatedTriggered: false,
      lostAtNavTriggered: false,
      navRefusedTriggered: false,
      windowLossDetectedTriggered: false,
      activeDupAbortedTriggered: false,
      postTerminalDupIgnoredTriggered: false,
      decoderClosedTriggered: false,
      bridgeResultRejectedTriggered: false
    }
  }

  // Canonical Pre-Readiness Phase-3 seed constructor right after DIP Prover
  // establishes carrier port 3 (shared by `initAtProverReady` & all 3 ready reachability tests)
  pure def mkAtProverReadySnapshot(rk: ReturnKind): FullSnapshot = {
    val p1 = {
      ...emptyPort(1, 1, "app", "ccdp"),
      appOpen: false, popupOpen: false, handshakeAcked: true,
      popupSentMsgs: [MsgPrefetchDone], appReceivedMsgs: [MsgPrefetchDone]
    }
    val p2 = {
      ...emptyPort(2, 3, "app", "bridge"),
      appOpen: false, popupOpen: false, handshakeAcked: true,
      popupSentMsgs: [MsgAuthDone], appReceivedMsgs: [MsgAuthDone]
    }
    val p3 = { ...emptyPort(3, 4, "app", "ccdp"), handshakeAcked: true }
    {
      ...mkAtProverSnapshot(true, rk),
      appActivePort: 3,
      popupPort: 3,
      popupPortStarted: true,
      popupKeeperChecked: true,
      nextPortId: 4,
      ports: Map(1 -> p1, 2 -> p2, 3 -> p3)
    }
  }

  // --- State Variables (65 total, ALL represented in `FullSnapshot`) --------

  // Application side
  var appOrigin: Origin              // starts "app"; may navigate to "evil_app" (TOCTOU)
  var appPhase: CcdpPhase
  var appOutcome: Outcome
  var appConnClosed: bool            // independent transport lifecycle (`connection.ts:383-393`)
  var appSettleCount: int
  var appActivePort: int             // -1 if no established carrier
  var appPendingPort: int            // -1 if no in-flight Step-2 handshake port
  var appPendingGraceExpired: bool   // pending-handshake grace expiry (`specs/popup-transport.md:527-529`)
  var appRetiredPorts: Set[int]
  var appOpenerHandleAlive: bool
  var appPendingAuthNav: bool        // true between MsgPrefetchDone and direct navigateAway
  var appAuthDoneSeen: bool          // `sequence.ts:95-105` one-shot authorization.finished
  var appProverFallbackSeen: bool    // `sequence.ts:95-105` one-shot prover-fallback
  var appProvingObs: str -> str      // `sequence.ts:96-117` per-op map ("notary"|"zk" -> "started"|"finished")
  var appProveSentCount: int
  var nextAppSeq: int                // strictly monotonic sequence counter (1, 2, 3, ...)

  // Popup side
  var popupDoc: DocKind
  var popupOrigin: Origin
  var popupGen: int                  // monotonically incremented per popup document generation
  var popupIsolated: bool
  var popupPort: int                 // -1 if none attached
  var popupPortStarted: bool         // false while unisolated Prover holds port (`REQ-DIST-03`)
  var popupReturnKind: ReturnKind    // RetNone | RetAccepted | RetDenied | RetInvalid
  var popupAllowedAppOrigin: Origin  // pinned by Callback in fragment (`REQ-CCDP-04`)
  var popupProverConsumedReturn: bool
  var popupProvingInFlight: bool     // async window between ProveIdentity admission & proof/fail
  var popupEnded: bool               // exact mirror of `ProverDocument.ended` (`prover.ts:137`)
  var popupOps: str -> str           // Prover's own required-operation completion state (`specs/ccdp.md:609-640`)
  var popupKeeperChecked: bool       // enforces PortKeeper claim precedence (`connection.ts:771-798`)
  var popupFallbackDone: bool        // prevents fallback loop if fallback arrives unisolated
  var popupPrefetchWorkerReady: bool // `prefetch.ts:31-49` worker register+dispatch before done
  var popupPrefetchSent: bool        // Prefetch finishes/fails at most once per document
  var popupStartedSent: bool         // Prover emits prover.started at most once per load
  var hsReq: HandshakeReq            // Step-1 postMessage request in flight

  // Entangled MessagePorts & Service Worker PortKeeper (on "ccdp")
  var nextPortId: int
  var nextClaimToken: int            // monotonic fresh per-hop continuity capability generator (`REQ-POPUP-CONT-01`)
  var popupClaimToken: int           // transient per-hop capability carried ONLY by replacement document (`0` = absent)
  var ports: int -> PortState
  var swKeeper: KeeperEntry
  var keeperClaimAudit: KeeperClaimAudit

  // Direct audit histories & reachability witnesses
  var phaseHistory: List[CcdpPhase]
  var proverGateOrigin: Origin
  var terminalDeliveryOrigin: Origin
  var appProveSentOrigins: List[Origin]
  var lastRetiredPreState: RetiredPreState
  var retiredDeliveryCount: int
  var popupSawProveRequest: bool
  var proverReturnAdmittedTriggered: bool
  var proverProofPort: int
  var proverProofOps: str -> str
  var credentialHandoffs: List[CredentialHandoff]
  var proverDeliveries: List[ProverDeliveryRecord]
  var outcomeHistory: List[Outcome]
  var dupKeepTriggered: bool
  var keeperExpiredTriggered: bool
  var keeperPolicyMismatchTriggered: bool
  var fallbackUnavailableTriggered: bool
  var refusalTerminatedTriggered: bool
  var lostAtNavTriggered: bool
  var navRefusedTriggered: bool
  var windowLossDetectedTriggered: bool
  var activeDupAbortedTriggered: bool
  var postTerminalDupIgnoredTriggered: bool
  var decoderClosedTriggered: bool
  var bridgeResultRejectedTriggered: bool

  val currentSnapshot: FullSnapshot = {
    appOrigin: appOrigin,
    appPhase: appPhase,
    appOutcome: appOutcome,
    appConnClosed: appConnClosed,
    appSettleCount: appSettleCount,
    appActivePort: appActivePort,
    appPendingPort: appPendingPort,
    appPendingGraceExpired: appPendingGraceExpired,
    appRetiredPorts: appRetiredPorts,
    appOpenerHandleAlive: appOpenerHandleAlive,
    appPendingAuthNav: appPendingAuthNav,
    appAuthDoneSeen: appAuthDoneSeen,
    appProverFallbackSeen: appProverFallbackSeen,
    appProvingObs: appProvingObs,
    appProveSentCount: appProveSentCount,
    nextAppSeq: nextAppSeq,
    popupDoc: popupDoc,
    popupOrigin: popupOrigin,
    popupGen: popupGen,
    popupIsolated: popupIsolated,
    popupPort: popupPort,
    popupPortStarted: popupPortStarted,
    popupReturnKind: popupReturnKind,
    popupAllowedAppOrigin: popupAllowedAppOrigin,
    popupProverConsumedReturn: popupProverConsumedReturn,
    popupProvingInFlight: popupProvingInFlight,
    popupEnded: popupEnded,
    popupOps: popupOps,
    popupKeeperChecked: popupKeeperChecked,
    popupFallbackDone: popupFallbackDone,
    popupPrefetchWorkerReady: popupPrefetchWorkerReady,
    popupPrefetchSent: popupPrefetchSent,
    popupStartedSent: popupStartedSent,
    hsReq: hsReq,
    nextPortId: nextPortId,
    nextClaimToken: nextClaimToken,
    popupClaimToken: popupClaimToken,
    ports: ports,
    swKeeper: swKeeper,
    keeperClaimAudit: keeperClaimAudit,
    phaseHistory: phaseHistory,
    proverGateOrigin: proverGateOrigin,
    terminalDeliveryOrigin: terminalDeliveryOrigin,
    appProveSentOrigins: appProveSentOrigins,
    lastRetiredPreState: lastRetiredPreState,
    retiredDeliveryCount: retiredDeliveryCount,
    popupSawProveRequest: popupSawProveRequest,
    proverReturnAdmittedTriggered: proverReturnAdmittedTriggered,
    proverProofPort: proverProofPort,
    proverProofOps: proverProofOps,
    credentialHandoffs: credentialHandoffs,
    proverDeliveries: proverDeliveries,
    outcomeHistory: outcomeHistory,
    dupKeepTriggered: dupKeepTriggered,
    keeperExpiredTriggered: keeperExpiredTriggered,
    keeperPolicyMismatchTriggered: keeperPolicyMismatchTriggered,
    fallbackUnavailableTriggered: fallbackUnavailableTriggered,
    refusalTerminatedTriggered: refusalTerminatedTriggered,
    lostAtNavTriggered: lostAtNavTriggered,
    navRefusedTriggered: navRefusedTriggered,
    windowLossDetectedTriggered: windowLossDetectedTriggered,
    activeDupAbortedTriggered: activeDupAbortedTriggered,
    postTerminalDupIgnoredTriggered: postTerminalDupIgnoredTriggered,
    decoderClosedTriggered: decoderClosedTriggered,
    bridgeResultRejectedTriggered: bridgeResultRejectedTriggered
  }

  action loadSnapshot(s: FullSnapshot): bool = all {
    appOrigin' = s.appOrigin,
    appPhase' = s.appPhase,
    appOutcome' = s.appOutcome,
    appConnClosed' = s.appConnClosed,
    appSettleCount' = s.appSettleCount,
    appActivePort' = s.appActivePort,
    appPendingPort' = s.appPendingPort,
    appPendingGraceExpired' = s.appPendingGraceExpired,
    appRetiredPorts' = s.appRetiredPorts,
    appOpenerHandleAlive' = s.appOpenerHandleAlive,
    appPendingAuthNav' = s.appPendingAuthNav,
    appAuthDoneSeen' = s.appAuthDoneSeen,
    appProverFallbackSeen' = s.appProverFallbackSeen,
    appProvingObs' = s.appProvingObs,
    appProveSentCount' = s.appProveSentCount,
    nextAppSeq' = s.nextAppSeq,
    popupDoc' = s.popupDoc,
    popupOrigin' = s.popupOrigin,
    popupGen' = s.popupGen,
    popupIsolated' = s.popupIsolated,
    popupPort' = s.popupPort,
    popupPortStarted' = s.popupPortStarted,
    popupReturnKind' = s.popupReturnKind,
    popupAllowedAppOrigin' = s.popupAllowedAppOrigin,
    popupProverConsumedReturn' = s.popupProverConsumedReturn,
    popupProvingInFlight' = s.popupProvingInFlight,
    popupEnded' = s.popupEnded,
    popupOps' = s.popupOps,
    popupKeeperChecked' = s.popupKeeperChecked,
    popupFallbackDone' = s.popupFallbackDone,
    popupPrefetchWorkerReady' = s.popupPrefetchWorkerReady,
    popupPrefetchSent' = s.popupPrefetchSent,
    popupStartedSent' = s.popupStartedSent,
    hsReq' = s.hsReq,
    nextPortId' = s.nextPortId,
    nextClaimToken' = s.nextClaimToken,
    popupClaimToken' = s.popupClaimToken,
    ports' = s.ports,
    swKeeper' = s.swKeeper,
    keeperClaimAudit' = s.keeperClaimAudit,
    phaseHistory' = s.phaseHistory,
    proverGateOrigin' = s.proverGateOrigin,
    terminalDeliveryOrigin' = s.terminalDeliveryOrigin,
    appProveSentOrigins' = s.appProveSentOrigins,
    lastRetiredPreState' = s.lastRetiredPreState,
    retiredDeliveryCount' = s.retiredDeliveryCount,
    popupSawProveRequest' = s.popupSawProveRequest,
    proverReturnAdmittedTriggered' = s.proverReturnAdmittedTriggered,
    proverProofPort' = s.proverProofPort,
    proverProofOps' = s.proverProofOps,
    credentialHandoffs' = s.credentialHandoffs,
    proverDeliveries' = s.proverDeliveries,
    outcomeHistory' = s.outcomeHistory,
    dupKeepTriggered' = s.dupKeepTriggered,
    keeperExpiredTriggered' = s.keeperExpiredTriggered,
    keeperPolicyMismatchTriggered' = s.keeperPolicyMismatchTriggered,
    fallbackUnavailableTriggered' = s.fallbackUnavailableTriggered,
    refusalTerminatedTriggered' = s.refusalTerminatedTriggered,
    lostAtNavTriggered' = s.lostAtNavTriggered,
    navRefusedTriggered' = s.navRefusedTriggered,
    windowLossDetectedTriggered' = s.windowLossDetectedTriggered,
    activeDupAbortedTriggered' = s.activeDupAbortedTriggered,
    postTerminalDupIgnoredTriggered' = s.postTerminalDupIgnoredTriggered,
    decoderClosedTriggered' = s.decoderClosedTriggered,
    bridgeResultRejectedTriggered' = s.bridgeResultRejectedTriggered
  }

  // --- Initializers ---------------------------------------------------------

  action init = all {
    appOrigin' = "app",
    appPhase' = PhasePrefetch,
    appOutcome' = OutcomeNone,
    appConnClosed' = false,
    appSettleCount' = 0,
    appActivePort' = -1,
    appPendingPort' = -1,
    appPendingGraceExpired' = false,
    appRetiredPorts' = Set(),
    appOpenerHandleAlive' = true,
    appPendingAuthNav' = false,
    appAuthDoneSeen' = false,
    appProverFallbackSeen' = false,
    appProvingObs' = Map(),
    appProveSentCount' = 0,
    nextAppSeq' = 1,

    popupDoc' = DocPrefetch,
    popupOrigin' = "ccdp",
    popupGen' = 1,
    popupIsolated' = false,
    popupPort' = -1,
    popupPortStarted' = false,
    popupReturnKind' = RetNone,
    popupAllowedAppOrigin' = "",
    popupProverConsumedReturn' = false,
    popupProvingInFlight' = false,
    popupEnded' = false,
    popupOps' = Map(),
    popupKeeperChecked' = true,
    popupFallbackDone' = false,
    popupPrefetchWorkerReady' = false,
    popupPrefetchSent' = false,
    popupStartedSent' = false,
    hsReq' = noHandshakeReq,

    nextPortId' = 1,
    nextClaimToken' = 1,
    popupClaimToken' = 0,
    ports' = Map(),
    swKeeper' = emptyKeeper,
    keeperClaimAudit' = emptyKeeperClaimAudit,

    phaseHistory' = [PhasePrefetch],
    proverGateOrigin' = "",
    terminalDeliveryOrigin' = "",
    appProveSentOrigins' = [],
    lastRetiredPreState' = noRetiredPreState,
    retiredDeliveryCount' = 0,
    popupSawProveRequest' = false,
    proverReturnAdmittedTriggered' = false,
    proverProofPort' = -1,
    proverProofOps' = Map(),
    credentialHandoffs' = [],
    proverDeliveries' = [],
    outcomeHistory' = [],
    dupKeepTriggered' = false,
    keeperExpiredTriggered' = false,
    keeperPolicyMismatchTriggered' = false,
    fallbackUnavailableTriggered' = false,
    refusalTerminatedTriggered' = false,
    lostAtNavTriggered' = false,
    navRefusedTriggered' = false,
    windowLossDetectedTriggered' = false,
    activeDupAbortedTriggered' = false,
    postTerminalDupIgnoredTriggered' = false,
    decoderClosedTriggered' = false,
    bridgeResultRejectedTriggered' = false
  }

  // Exact reachable Phase-3 seed right after Callback handoff & MsgAuthDone (all 6 variants)
  action initAtProver = {
    nondet dip = oneOf(Set(true, false))
    nondet rk = oneOf(Set(RetAccepted, RetDenied, RetInvalid))
    loadSnapshot(mkAtProverSnapshot(dip, rk))
  }

  // Exact reachable Pre-Readiness Phase-3 seed right after DIP Prover carrier established (all 3 variants)
  action initAtProverReady = {
    nondet rk = oneOf(Set(RetAccepted, RetDenied, RetInvalid))
    loadSnapshot(mkAtProverReadySnapshot(rk))
  }

  // Standalone `@libid/popup` generic started-port FIFO initializer (explicitly
  // decoupled from live CCDP Prover state per `specs/ccdp.md:241-245, 854-862`!)
  action initTransportFifo = {
    val p1 = { ...emptyPort(1, 1, "app", "ccdp"), handshakeAcked: true }
    loadSnapshot({
      ...mkAtProverReadySnapshot(RetNone),
      appPhase: PhasePrefetch,
      appActivePort: 1,
      appRetiredPorts: Set(),
      appAuthDoneSeen: false,
      popupDoc: DocTransportGeneric,
      popupGen: 1,
      popupIsolated: true,
      popupPort: 1,
      popupPortStarted: true,
      popupAllowedAppOrigin: "app",
      popupPrefetchWorkerReady: false,
      popupPrefetchSent: false,
      nextPortId: 2,
      ports: Map(1 -> p1),
      phaseHistory: [PhasePrefetch],
      credentialHandoffs: []
    })
  }

  // --- Step 1..3: Genuine 3-Step MessagePort Handshake (`port.ts:89-221`) ---

  // Step 1: Popup sends at most ONE handshake request per document generation
  // (`port.ts:169-222`, `connection.ts:765-801`)
  action popupSendHandshakeReq: bool = all {
    popupDoc == DocPrefetch or popupDoc == DocCallback or isProverDoc(popupDoc),
    not(popupEnded),
    popupPort == -1,
    not(hsReq.pending),
    appOpenerHandleAlive,
    isProverDoc(popupDoc) implies popupKeeperChecked,
    not(ports.keys().exists(pid => ports.get(pid).docGen == popupGen)),
    hsReq' = { pending: true, popupOrigin: popupOrigin, popupDoc: popupDoc, docGen: popupGen },
    // unchanged
    appOrigin' = appOrigin, appPhase' = appPhase, appOutcome' = appOutcome,
    appConnClosed' = appConnClosed, appSettleCount' = appSettleCount,
    appActivePort' = appActivePort, appPendingPort' = appPendingPort,
    appPendingGraceExpired' = appPendingGraceExpired,
    appRetiredPorts' = appRetiredPorts, appOpenerHandleAlive' = appOpenerHandleAlive,
    appPendingAuthNav' = appPendingAuthNav, appAuthDoneSeen' = appAuthDoneSeen,
    appProverFallbackSeen' = appProverFallbackSeen,
    appProvingObs' = appProvingObs,
    appProveSentCount' = appProveSentCount, nextAppSeq' = nextAppSeq,
    popupDoc' = popupDoc, popupOrigin' = popupOrigin, popupGen' = popupGen,
    popupIsolated' = popupIsolated,
    popupPort' = popupPort, popupPortStarted' = popupPortStarted,
    popupReturnKind' = popupReturnKind,
    popupAllowedAppOrigin' = popupAllowedAppOrigin,
    popupProverConsumedReturn' = popupProverConsumedReturn,
    popupProvingInFlight' = popupProvingInFlight,
    popupEnded' = popupEnded, popupOps' = popupOps,
    popupKeeperChecked' = popupKeeperChecked, popupFallbackDone' = popupFallbackDone,
    popupPrefetchWorkerReady' = popupPrefetchWorkerReady,
    popupPrefetchSent' = popupPrefetchSent, popupStartedSent' = popupStartedSent,
    nextPortId' = nextPortId, ports' = ports, swKeeper' = swKeeper,
    phaseHistory' = phaseHistory, proverGateOrigin' = proverGateOrigin,
    terminalDeliveryOrigin' = terminalDeliveryOrigin,
    appProveSentOrigins' = appProveSentOrigins,
    lastRetiredPreState' = noRetiredPreState,
    retiredDeliveryCount' = retiredDeliveryCount,
    popupSawProveRequest' = popupSawProveRequest,
    proverReturnAdmittedTriggered' = proverReturnAdmittedTriggered,
    proverProofPort' = proverProofPort,
    proverProofOps' = proverProofOps,
    credentialHandoffs' = credentialHandoffs, proverDeliveries' = proverDeliveries,
    outcomeHistory' = outcomeHistory, dupKeepTriggered' = dupKeepTriggered,
    keeperExpiredTriggered' = keeperExpiredTriggered,
    keeperPolicyMismatchTriggered' = keeperPolicyMismatchTriggered,
    fallbackUnavailableTriggered' = fallbackUnavailableTriggered,
    refusalTerminatedTriggered' = refusalTerminatedTriggered,
    lostAtNavTriggered' = lostAtNavTriggered,
    navRefusedTriggered' = navRefusedTriggered,
    windowLossDetectedTriggered' = windowLossDetectedTriggered,
    activeDupAbortedTriggered' = activeDupAbortedTriggered,
    postTerminalDupIgnoredTriggered' = postTerminalDupIgnoredTriggered,
    decoderClosedTriggered' = decoderClosedTriggered,
    bridgeResultRejectedTriggered' = bridgeResultRejectedTriggered,
    nextClaimToken' = nextClaimToken,
    popupClaimToken' = popupClaimToken,
    keeperClaimAudit' = clearJustRejected(keeperClaimAudit)
  }

  // Step 2: Opener answers handshake; gated strictly on transport lifetime
  // `not(appConnClosed)` (NOT ceremony settlement, `specs/ccdp.md:374-380`)!
  action openerSendHandshakePort: bool = all {
    hsReq.pending,
    appOpenerHandleAlive,
    appOrigin == "app" implies (isAllowedPopupOrigin(hsReq.popupOrigin) and not(appConnClosed)),
    val pid = nextPortId
    val ch = emptyPort(pid, hsReq.docGen, appOrigin, hsReq.popupOrigin)
    val basePorts = if (appOrigin == "app" and appPendingPort != -1)
      closePortAppSide(ports, appPendingPort)
    else
      ports
    all {
      nextPortId' = pid + 1,
      ports' = basePorts.put(pid, ch),
      appPendingPort' = if (appOrigin == "app") pid else appPendingPort,
      appPendingGraceExpired' = if (appOrigin == "app") false else appPendingGraceExpired,
      appRetiredPorts' = if (appOrigin == "app" and appPendingPort != -1)
        appRetiredPorts.union(Set(appPendingPort))
      else
        appRetiredPorts,
      hsReq' = noHandshakeReq,
      // unchanged
      appOrigin' = appOrigin, appPhase' = appPhase, appOutcome' = appOutcome,
      appConnClosed' = appConnClosed, appSettleCount' = appSettleCount,
      appActivePort' = appActivePort, appOpenerHandleAlive' = appOpenerHandleAlive,
      appPendingAuthNav' = appPendingAuthNav, appAuthDoneSeen' = appAuthDoneSeen,
      appProverFallbackSeen' = appProverFallbackSeen,
      appProvingObs' = appProvingObs,
      appProveSentCount' = appProveSentCount, nextAppSeq' = nextAppSeq,
      popupDoc' = popupDoc, popupOrigin' = popupOrigin, popupGen' = popupGen,
      popupIsolated' = popupIsolated,
      popupPort' = popupPort, popupPortStarted' = popupPortStarted,
      popupReturnKind' = popupReturnKind,
      popupAllowedAppOrigin' = popupAllowedAppOrigin,
      popupProverConsumedReturn' = popupProverConsumedReturn,
      popupProvingInFlight' = popupProvingInFlight,
      popupEnded' = popupEnded, popupOps' = popupOps,
      popupKeeperChecked' = popupKeeperChecked, popupFallbackDone' = popupFallbackDone,
      popupPrefetchWorkerReady' = popupPrefetchWorkerReady,
      popupPrefetchSent' = popupPrefetchSent, popupStartedSent' = popupStartedSent,
      swKeeper' = swKeeper,
      phaseHistory' = phaseHistory, proverGateOrigin' = proverGateOrigin,
      terminalDeliveryOrigin' = terminalDeliveryOrigin,
      appProveSentOrigins' = appProveSentOrigins,
      lastRetiredPreState' = noRetiredPreState,
    retiredDeliveryCount' = retiredDeliveryCount,
    popupSawProveRequest' = popupSawProveRequest,
    proverReturnAdmittedTriggered' = proverReturnAdmittedTriggered,
    proverProofPort' = proverProofPort,
    proverProofOps' = proverProofOps,
      credentialHandoffs' = credentialHandoffs, proverDeliveries' = proverDeliveries,
      outcomeHistory' = outcomeHistory, dupKeepTriggered' = dupKeepTriggered,
      keeperExpiredTriggered' = keeperExpiredTriggered,
      keeperPolicyMismatchTriggered' = keeperPolicyMismatchTriggered,
      fallbackUnavailableTriggered' = fallbackUnavailableTriggered,
      refusalTerminatedTriggered' = refusalTerminatedTriggered,
      lostAtNavTriggered' = lostAtNavTriggered,
      navRefusedTriggered' = navRefusedTriggered,
      windowLossDetectedTriggered' = windowLossDetectedTriggered,
      activeDupAbortedTriggered' = activeDupAbortedTriggered,
      postTerminalDupIgnoredTriggered' = postTerminalDupIgnoredTriggered,
      decoderClosedTriggered' = decoderClosedTriggered,
      bridgeResultRejectedTriggered' = bridgeResultRejectedTriggered,
      nextClaimToken' = nextClaimToken,
      popupClaimToken' = popupClaimToken,
      keeperClaimAudit' = clearJustRejected(keeperClaimAudit)
    }
  }

  // Step 3a (Popup side, `port.ts:169-217`, `connection.ts:771-798`)
  action popupVerifyAndEchoPort: bool = {
    nondet pid = oneOf(ports.keys())
    val ch = ports.get(pid)
    val originAllowed =
      if (popupDoc == DocPrefetch)
        true
      else if (popupDoc == DocCallback)
        ch.appOrigin == "app"
      else if (isProverDoc(popupDoc))
        ch.appOrigin == popupAllowedAppOrigin and popupAllowedAppOrigin != ""
      else
        false
    val shouldStart =
      if (popupDoc == DocProverUnisolated) false else true
    all {
      popupDoc == DocPrefetch or popupDoc == DocCallback or isProverDoc(popupDoc),
      not(popupEnded),
      isProverDoc(popupDoc) implies popupKeeperChecked,
      popupPort == -1,
      not(ch.handshakeAcked),
      ch.popupOpen,
      ch.docGen == popupGen,
      ch.popupOrigin == popupOrigin,
      if (originAllowed) all {
        popupDoc' = popupDoc,
        popupOrigin' = popupOrigin,
        popupGen' = popupGen,
        popupPort' = pid,
        popupPortStarted' = shouldStart,
        popupReturnKind' = popupReturnKind,
        popupEnded' = popupEnded,
        popupOps' = popupOps,
        appOpenerHandleAlive' = appOpenerHandleAlive,
        ports' = ports.put(pid, {
          ...ch,
          handshakeAcked: true,
          popupToApp: ch.popupToApp.append(CtrlAck)
        })
      } else all {
        popupDoc' = DocClosed,
        popupOrigin' = "",
        popupGen' = popupGen + 1,
        popupPort' = -1,
        popupPortStarted' = false,
        popupReturnKind' = RetNone,
        popupEnded' = true,
        popupOps' = Map(),
        appOpenerHandleAlive' = false,
        ports' = ports.put(pid, {
          ...ch,
          popupOpen: false,
          popupToApp: ch.popupToApp.append(CtrlRefuse)
        })
      },
      // unchanged
      appOrigin' = appOrigin, appPhase' = appPhase, appOutcome' = appOutcome,
      appConnClosed' = appConnClosed, appSettleCount' = appSettleCount,
      appActivePort' = appActivePort, appPendingPort' = appPendingPort,
      appPendingGraceExpired' = appPendingGraceExpired,
      appRetiredPorts' = appRetiredPorts,
      appPendingAuthNav' = appPendingAuthNav, appAuthDoneSeen' = appAuthDoneSeen,
      appProverFallbackSeen' = appProverFallbackSeen,
      appProvingObs' = appProvingObs,
      appProveSentCount' = appProveSentCount, nextAppSeq' = nextAppSeq,
      popupIsolated' = popupIsolated,
      popupAllowedAppOrigin' = popupAllowedAppOrigin,
      popupProverConsumedReturn' = popupProverConsumedReturn,
      popupProvingInFlight' = popupProvingInFlight,
      popupKeeperChecked' = popupKeeperChecked, popupFallbackDone' = popupFallbackDone,
      popupPrefetchWorkerReady' = popupPrefetchWorkerReady,
      popupPrefetchSent' = popupPrefetchSent, popupStartedSent' = popupStartedSent,
      hsReq' = hsReq, nextPortId' = nextPortId, swKeeper' = swKeeper,
      phaseHistory' = phaseHistory, proverGateOrigin' = proverGateOrigin,
      terminalDeliveryOrigin' = terminalDeliveryOrigin,
      appProveSentOrigins' = appProveSentOrigins,
      lastRetiredPreState' = noRetiredPreState,
    retiredDeliveryCount' = retiredDeliveryCount,
    popupSawProveRequest' = popupSawProveRequest,
    proverReturnAdmittedTriggered' = proverReturnAdmittedTriggered,
    proverProofPort' = proverProofPort,
    proverProofOps' = proverProofOps,
      credentialHandoffs' = credentialHandoffs, proverDeliveries' = proverDeliveries,
      outcomeHistory' = outcomeHistory, dupKeepTriggered' = dupKeepTriggered,
      keeperExpiredTriggered' = keeperExpiredTriggered,
      keeperPolicyMismatchTriggered' = keeperPolicyMismatchTriggered,
      fallbackUnavailableTriggered' = fallbackUnavailableTriggered,
      refusalTerminatedTriggered' = refusalTerminatedTriggered,
      lostAtNavTriggered' = lostAtNavTriggered,
      navRefusedTriggered' = navRefusedTriggered,
      windowLossDetectedTriggered' = windowLossDetectedTriggered,
      activeDupAbortedTriggered' = activeDupAbortedTriggered,
      postTerminalDupIgnoredTriggered' = postTerminalDupIgnoredTriggered,
      decoderClosedTriggered' = decoderClosedTriggered,
      bridgeResultRejectedTriggered' = bridgeResultRejectedTriggered,
      nextClaimToken' = nextClaimToken,
      popupClaimToken' = popupClaimToken,
      keeperClaimAudit' = clearJustRejected(keeperClaimAudit)
    }
  }

  action popupRefuseHonestPending: bool = all {
    popupDoc == DocCallback or isProverDoc(popupDoc),
    not(popupEnded),
    isProverDoc(popupDoc) implies popupKeeperChecked,
    popupPort == -1,
    appPendingPort != -1,
    ports.keys().contains(appPendingPort),
    val ch = ports.get(appPendingPort)
    all {
      not(ch.handshakeAcked),
      ch.popupOpen,
      ch.docGen == popupGen,
      ch.popupOrigin == popupOrigin,
      popupDoc' = DocClosed,
      popupOrigin' = "",
      popupGen' = popupGen + 1,
      popupPort' = -1,
      popupPortStarted' = false,
      popupReturnKind' = RetNone,
      popupEnded' = true,
      popupOps' = Map(),
      appOpenerHandleAlive' = false,
      ports' = ports.put(appPendingPort, {
        ...ch,
        popupOpen: false,
        popupToApp: ch.popupToApp.append(CtrlRefuse)
      })
    },
    // unchanged
    appOrigin' = appOrigin, appPhase' = appPhase, appOutcome' = appOutcome,
    appConnClosed' = appConnClosed, appSettleCount' = appSettleCount,
    appActivePort' = appActivePort, appPendingPort' = appPendingPort,
    appPendingGraceExpired' = appPendingGraceExpired,
    appRetiredPorts' = appRetiredPorts,
    appPendingAuthNav' = appPendingAuthNav, appAuthDoneSeen' = appAuthDoneSeen,
    appProverFallbackSeen' = appProverFallbackSeen,
    appProvingObs' = appProvingObs,
    appProveSentCount' = appProveSentCount, nextAppSeq' = nextAppSeq,
    popupIsolated' = popupIsolated,
    popupAllowedAppOrigin' = popupAllowedAppOrigin,
    popupProverConsumedReturn' = popupProverConsumedReturn,
    popupProvingInFlight' = popupProvingInFlight,
    popupKeeperChecked' = popupKeeperChecked, popupFallbackDone' = popupFallbackDone,
    popupPrefetchWorkerReady' = popupPrefetchWorkerReady,
    popupPrefetchSent' = popupPrefetchSent, popupStartedSent' = popupStartedSent,
    hsReq' = hsReq, nextPortId' = nextPortId, swKeeper' = swKeeper,
    phaseHistory' = phaseHistory, proverGateOrigin' = proverGateOrigin,
    terminalDeliveryOrigin' = terminalDeliveryOrigin,
    appProveSentOrigins' = appProveSentOrigins,
    lastRetiredPreState' = noRetiredPreState,
    retiredDeliveryCount' = retiredDeliveryCount,
    popupSawProveRequest' = popupSawProveRequest,
    proverReturnAdmittedTriggered' = proverReturnAdmittedTriggered,
    proverProofPort' = proverProofPort,
    proverProofOps' = proverProofOps,
    credentialHandoffs' = credentialHandoffs, proverDeliveries' = proverDeliveries,
    outcomeHistory' = outcomeHistory, dupKeepTriggered' = dupKeepTriggered,
    keeperExpiredTriggered' = keeperExpiredTriggered,
    keeperPolicyMismatchTriggered' = keeperPolicyMismatchTriggered,
    fallbackUnavailableTriggered' = fallbackUnavailableTriggered,
    refusalTerminatedTriggered' = refusalTerminatedTriggered,
    lostAtNavTriggered' = lostAtNavTriggered,
    navRefusedTriggered' = navRefusedTriggered,
    windowLossDetectedTriggered' = windowLossDetectedTriggered,
    activeDupAbortedTriggered' = activeDupAbortedTriggered,
    postTerminalDupIgnoredTriggered' = postTerminalDupIgnoredTriggered,
    decoderClosedTriggered' = decoderClosedTriggered,
    bridgeResultRejectedTriggered' = bridgeResultRejectedTriggered,
    nextClaimToken' = nextClaimToken,
    popupClaimToken' = popupClaimToken,
    keeperClaimAudit' = clearJustRejected(keeperClaimAudit)
  }

  // Step 3b (App side, `port.ts:116-128`, `connection.ts:434-437`)
  action appCompleteHandshake: bool = {
    val pid = appPendingPort
    all {
      appOrigin == "app",
      not(appConnClosed),
      pid != -1,
      ports.keys().contains(pid),
      val ch = ports.get(pid)
      all {
        ch.appOpen,
        ch.popupToApp.length() > 0,
        ch.popupToApp[0] == CtrlAck or ch.popupToApp[0] == CtrlRefuse,
        val msg = ch.popupToApp[0]
        val rest = ch.popupToApp.slice(1, ch.popupToApp.length())
        if (msg == CtrlAck) {
          val retiredPrev = if (appActivePort != -1 and appActivePort != pid)
            closePortAppSide(ports, appActivePort)
          else
            ports
          all {
            appActivePort' = pid,
            appPendingPort' = -1,
            appPendingGraceExpired' = false,
            appRetiredPorts' = if (appActivePort != -1 and appActivePort != pid)
              appRetiredPorts.union(Set(appActivePort))
            else
              appRetiredPorts,
            appConnClosed' = appConnClosed,
            appPhase' = appPhase,
            appOutcome' = appOutcome,
            appSettleCount' = appSettleCount,
            phaseHistory' = phaseHistory,
            outcomeHistory' = outcomeHistory,
            refusalTerminatedTriggered' = refusalTerminatedTriggered,
            ports' = retiredPrev.put(pid, { ...ch, popupToApp: rest })
          }
        } else {
          val closedActive = closePortAppSide(ports, appActivePort)
          val didSettle = (appOutcome == OutcomeNone)
          val newRetired = if (appActivePort != -1)
            appRetiredPorts.union(Set(pid, appActivePort))
          else
            appRetiredPorts.union(Set(pid))
          all {
            appActivePort' = -1,
            appPendingPort' = -1,
            appPendingGraceExpired' = false,
            appRetiredPorts' = newRetired,
            appConnClosed' = true,
            appPhase' = if (didSettle) PhaseTerminal else appPhase,
            appOutcome' = if (didSettle) OutcomeFailed else appOutcome,
            appSettleCount' = if (didSettle) appSettleCount + 1 else appSettleCount,
            phaseHistory' = if (didSettle) phaseHistory.append(PhaseTerminal) else phaseHistory,
            outcomeHistory' = if (didSettle) outcomeHistory.append(OutcomeFailed) else outcomeHistory,
            refusalTerminatedTriggered' = true,
            ports' = closedActive.put(pid, { ...ch, appOpen: false, popupToApp: rest })
          }
        }
      },
      // unchanged
      appOrigin' = appOrigin, appOpenerHandleAlive' = appOpenerHandleAlive,
      appPendingAuthNav' = appPendingAuthNav, appAuthDoneSeen' = appAuthDoneSeen,
      appProverFallbackSeen' = appProverFallbackSeen,
      appProvingObs' = appProvingObs,
      appProveSentCount' = appProveSentCount, nextAppSeq' = nextAppSeq,
      popupDoc' = popupDoc, popupOrigin' = popupOrigin, popupGen' = popupGen,
      popupIsolated' = popupIsolated,
      popupPort' = popupPort, popupPortStarted' = popupPortStarted,
      popupReturnKind' = popupReturnKind,
      popupAllowedAppOrigin' = popupAllowedAppOrigin,
      popupProverConsumedReturn' = popupProverConsumedReturn,
      popupProvingInFlight' = popupProvingInFlight,
      popupEnded' = popupEnded, popupOps' = popupOps,
      popupKeeperChecked' = popupKeeperChecked, popupFallbackDone' = popupFallbackDone,
      popupPrefetchWorkerReady' = popupPrefetchWorkerReady,
      popupPrefetchSent' = popupPrefetchSent, popupStartedSent' = popupStartedSent,
      hsReq' = hsReq, nextPortId' = nextPortId, swKeeper' = swKeeper,
      proverGateOrigin' = proverGateOrigin,
      terminalDeliveryOrigin' = terminalDeliveryOrigin,
      appProveSentOrigins' = appProveSentOrigins,
      lastRetiredPreState' = noRetiredPreState,
    retiredDeliveryCount' = retiredDeliveryCount,
    popupSawProveRequest' = popupSawProveRequest,
    proverReturnAdmittedTriggered' = proverReturnAdmittedTriggered,
    proverProofPort' = proverProofPort,
    proverProofOps' = proverProofOps,
      credentialHandoffs' = credentialHandoffs, proverDeliveries' = proverDeliveries,
      dupKeepTriggered' = dupKeepTriggered,
      keeperExpiredTriggered' = keeperExpiredTriggered,
      keeperPolicyMismatchTriggered' = keeperPolicyMismatchTriggered,
      fallbackUnavailableTriggered' = fallbackUnavailableTriggered,
      lostAtNavTriggered' = lostAtNavTriggered,
      navRefusedTriggered' = navRefusedTriggered,
      windowLossDetectedTriggered' = windowLossDetectedTriggered,
      activeDupAbortedTriggered' = activeDupAbortedTriggered,
      postTerminalDupIgnoredTriggered' = postTerminalDupIgnoredTriggered,
      decoderClosedTriggered' = decoderClosedTriggered,
      bridgeResultRejectedTriggered' = bridgeResultRejectedTriggered,
      nextClaimToken' = nextClaimToken,
      popupClaimToken' = popupClaimToken,
      keeperClaimAudit' = clearJustRejected(keeperClaimAudit)
    }
  }

  // --- Phase 1: Prefetch Worker Dispatch -> Direct navigateAway -> OAuth ----

  action prefetchRegisterAndDispatch: bool = all {
    popupDoc == DocPrefetch,
    popupPort != -1,
    not(popupPrefetchWorkerReady),
    not(popupPrefetchSent),
    val ch = ports.get(popupPort)
    all {
      ch.popupOpen,
      ch.handshakeAcked,
      popupPrefetchWorkerReady' = true
    },
    // unchanged
    appOrigin' = appOrigin, appPhase' = appPhase, appOutcome' = appOutcome,
    appConnClosed' = appConnClosed, appSettleCount' = appSettleCount,
    appActivePort' = appActivePort, appPendingPort' = appPendingPort,
    appPendingGraceExpired' = appPendingGraceExpired,
    appRetiredPorts' = appRetiredPorts, appOpenerHandleAlive' = appOpenerHandleAlive,
    appPendingAuthNav' = appPendingAuthNav, appAuthDoneSeen' = appAuthDoneSeen,
    appProverFallbackSeen' = appProverFallbackSeen,
    appProvingObs' = appProvingObs,
    appProveSentCount' = appProveSentCount, nextAppSeq' = nextAppSeq,
    popupDoc' = popupDoc, popupOrigin' = popupOrigin, popupGen' = popupGen,
    popupIsolated' = popupIsolated,
    popupPort' = popupPort, popupPortStarted' = popupPortStarted,
    popupReturnKind' = popupReturnKind,
    popupAllowedAppOrigin' = popupAllowedAppOrigin,
    popupProverConsumedReturn' = popupProverConsumedReturn,
    popupProvingInFlight' = popupProvingInFlight,
    popupEnded' = popupEnded, popupOps' = popupOps,
    popupKeeperChecked' = popupKeeperChecked, popupFallbackDone' = popupFallbackDone,
    popupPrefetchSent' = popupPrefetchSent, popupStartedSent' = popupStartedSent,
    hsReq' = hsReq, nextPortId' = nextPortId, ports' = ports, swKeeper' = swKeeper,
    phaseHistory' = phaseHistory, proverGateOrigin' = proverGateOrigin,
    terminalDeliveryOrigin' = terminalDeliveryOrigin,
    appProveSentOrigins' = appProveSentOrigins,
    lastRetiredPreState' = noRetiredPreState,
    retiredDeliveryCount' = retiredDeliveryCount,
    popupSawProveRequest' = popupSawProveRequest,
    proverReturnAdmittedTriggered' = proverReturnAdmittedTriggered,
    proverProofPort' = proverProofPort,
    proverProofOps' = proverProofOps,
    credentialHandoffs' = credentialHandoffs, proverDeliveries' = proverDeliveries,
    outcomeHistory' = outcomeHistory, dupKeepTriggered' = dupKeepTriggered,
    keeperExpiredTriggered' = keeperExpiredTriggered,
    keeperPolicyMismatchTriggered' = keeperPolicyMismatchTriggered,
    fallbackUnavailableTriggered' = fallbackUnavailableTriggered,
    refusalTerminatedTriggered' = refusalTerminatedTriggered,
    lostAtNavTriggered' = lostAtNavTriggered,
    navRefusedTriggered' = navRefusedTriggered,
    windowLossDetectedTriggered' = windowLossDetectedTriggered,
    activeDupAbortedTriggered' = activeDupAbortedTriggered,
    postTerminalDupIgnoredTriggered' = postTerminalDupIgnoredTriggered,
    decoderClosedTriggered' = decoderClosedTriggered,
    bridgeResultRejectedTriggered' = bridgeResultRejectedTriggered,
    nextClaimToken' = nextClaimToken,
    popupClaimToken' = popupClaimToken,
    keeperClaimAudit' = clearJustRejected(keeperClaimAudit)
  }

  action prefetchFinish: bool = all {
    popupDoc == DocPrefetch,
    popupPrefetchWorkerReady,
    not(popupPrefetchSent),
    popupPort != -1,
    val ch = ports.get(popupPort)
    all {
      ch.popupOpen,
      popupPrefetchSent' = true,
      ports' = ports.put(popupPort, sendFromPopup(ch, MsgPrefetchDone))
    },
    // unchanged
    appOrigin' = appOrigin, appPhase' = appPhase, appOutcome' = appOutcome,
    appConnClosed' = appConnClosed, appSettleCount' = appSettleCount,
    appActivePort' = appActivePort, appPendingPort' = appPendingPort,
    appPendingGraceExpired' = appPendingGraceExpired,
    appRetiredPorts' = appRetiredPorts, appOpenerHandleAlive' = appOpenerHandleAlive,
    appPendingAuthNav' = appPendingAuthNav, appAuthDoneSeen' = appAuthDoneSeen,
    appProverFallbackSeen' = appProverFallbackSeen,
    appProvingObs' = appProvingObs,
    appProveSentCount' = appProveSentCount, nextAppSeq' = nextAppSeq,
    popupDoc' = popupDoc, popupOrigin' = popupOrigin, popupGen' = popupGen,
    popupIsolated' = popupIsolated,
    popupPort' = popupPort, popupPortStarted' = popupPortStarted,
    popupReturnKind' = popupReturnKind,
    popupAllowedAppOrigin' = popupAllowedAppOrigin,
    popupProverConsumedReturn' = popupProverConsumedReturn,
    popupProvingInFlight' = popupProvingInFlight,
    popupEnded' = popupEnded, popupOps' = popupOps,
    popupKeeperChecked' = popupKeeperChecked, popupFallbackDone' = popupFallbackDone,
    popupPrefetchWorkerReady' = popupPrefetchWorkerReady,
    popupStartedSent' = popupStartedSent,
    hsReq' = hsReq, nextPortId' = nextPortId, swKeeper' = swKeeper,
    phaseHistory' = phaseHistory, proverGateOrigin' = proverGateOrigin,
    terminalDeliveryOrigin' = terminalDeliveryOrigin,
    appProveSentOrigins' = appProveSentOrigins,
    lastRetiredPreState' = noRetiredPreState,
    retiredDeliveryCount' = retiredDeliveryCount,
    popupSawProveRequest' = popupSawProveRequest,
    proverReturnAdmittedTriggered' = proverReturnAdmittedTriggered,
    proverProofPort' = proverProofPort,
    proverProofOps' = proverProofOps,
    credentialHandoffs' = credentialHandoffs, proverDeliveries' = proverDeliveries,
    outcomeHistory' = outcomeHistory, dupKeepTriggered' = dupKeepTriggered,
    keeperExpiredTriggered' = keeperExpiredTriggered,
    keeperPolicyMismatchTriggered' = keeperPolicyMismatchTriggered,
    fallbackUnavailableTriggered' = fallbackUnavailableTriggered,
    refusalTerminatedTriggered' = refusalTerminatedTriggered,
    lostAtNavTriggered' = lostAtNavTriggered,
    navRefusedTriggered' = navRefusedTriggered,
    windowLossDetectedTriggered' = windowLossDetectedTriggered,
    activeDupAbortedTriggered' = activeDupAbortedTriggered,
    postTerminalDupIgnoredTriggered' = postTerminalDupIgnoredTriggered,
    decoderClosedTriggered' = decoderClosedTriggered,
    bridgeResultRejectedTriggered' = bridgeResultRejectedTriggered,
    nextClaimToken' = nextClaimToken,
    popupClaimToken' = popupClaimToken,
    keeperClaimAudit' = clearJustRejected(keeperClaimAudit)
  }

  // Prefetch fails locally before connecting (`specs/ccdp.md:821-822`, `prefetch.ts:78-85`)
  // either because opener handle is lost OR because a live silent opener times out
  // after Prefetch sent its handshake request!
  action prefetchFailBeforeConnect(closeAccepted: bool): bool = all {
    popupDoc == DocPrefetch,
    not(popupPrefetchSent),
    not(popupEnded),
    popupPort == -1,
    not(appOpenerHandleAlive) or docHasOutstandingHandshake(ports, hsReq, popupGen),
    popupPrefetchSent' = true,
    popupEnded' = true,
    hsReq' = if (hsReq.pending and hsReq.docGen == popupGen) noHandshakeReq else hsReq,
    popupDoc' = if (closeAccepted) DocClosed else popupDoc,
    popupOrigin' = if (closeAccepted) "" else popupOrigin,
    popupGen' = if (closeAccepted) popupGen + 1 else popupGen,
    appOpenerHandleAlive' = if (closeAccepted) false else appOpenerHandleAlive,
    // unchanged
    appOrigin' = appOrigin, appPhase' = appPhase, appOutcome' = appOutcome,
    appConnClosed' = appConnClosed, appSettleCount' = appSettleCount,
    appActivePort' = appActivePort, appPendingPort' = appPendingPort,
    appPendingGraceExpired' = appPendingGraceExpired,
    appRetiredPorts' = appRetiredPorts,
    appPendingAuthNav' = appPendingAuthNav, appAuthDoneSeen' = appAuthDoneSeen,
    appProverFallbackSeen' = appProverFallbackSeen,
    appProvingObs' = appProvingObs,
    appProveSentCount' = appProveSentCount, nextAppSeq' = nextAppSeq,
    popupIsolated' = popupIsolated, popupPort' = popupPort,
    popupPortStarted' = popupPortStarted, popupReturnKind' = popupReturnKind,
    popupAllowedAppOrigin' = popupAllowedAppOrigin,
    popupProverConsumedReturn' = popupProverConsumedReturn,
    popupProvingInFlight' = popupProvingInFlight, popupOps' = popupOps,
    popupKeeperChecked' = popupKeeperChecked, popupFallbackDone' = popupFallbackDone,
    popupPrefetchWorkerReady' = popupPrefetchWorkerReady,
    popupStartedSent' = popupStartedSent,
    nextPortId' = nextPortId, ports' = ports, swKeeper' = swKeeper,
    phaseHistory' = phaseHistory, proverGateOrigin' = proverGateOrigin,
    terminalDeliveryOrigin' = terminalDeliveryOrigin,
    appProveSentOrigins' = appProveSentOrigins,
    lastRetiredPreState' = noRetiredPreState,
    retiredDeliveryCount' = retiredDeliveryCount,
    popupSawProveRequest' = popupSawProveRequest,
    proverReturnAdmittedTriggered' = proverReturnAdmittedTriggered,
    proverProofPort' = proverProofPort,
    proverProofOps' = proverProofOps,
    credentialHandoffs' = credentialHandoffs, proverDeliveries' = proverDeliveries,
    outcomeHistory' = outcomeHistory, dupKeepTriggered' = dupKeepTriggered,
    keeperExpiredTriggered' = keeperExpiredTriggered,
    keeperPolicyMismatchTriggered' = keeperPolicyMismatchTriggered,
    fallbackUnavailableTriggered' = fallbackUnavailableTriggered,
    refusalTerminatedTriggered' = refusalTerminatedTriggered,
    lostAtNavTriggered' = lostAtNavTriggered,
    navRefusedTriggered' = navRefusedTriggered,
    windowLossDetectedTriggered' = windowLossDetectedTriggered,
    activeDupAbortedTriggered' = activeDupAbortedTriggered,
    postTerminalDupIgnoredTriggered' = postTerminalDupIgnoredTriggered,
    decoderClosedTriggered' = decoderClosedTriggered,
    bridgeResultRejectedTriggered' = bridgeResultRejectedTriggered,
    nextClaimToken' = nextClaimToken,
    popupClaimToken' = popupClaimToken,
    keeperClaimAudit' = clearJustRejected(keeperClaimAudit)
  }

  // Prefetch fails before authorization (`REQ-CCDP-08A`, `prefetch.ts:78-85`):
  // requests `window.close()` after sending `MsgCeremonyFailed`.
  //   - `closeAccepted == true` : pagehide emits `CtrlDocumentDeparted` & closes popup.
  //   - `closeAccepted == false`: browser refused closure (document stays open without departed).
  action prefetchFail(closeAccepted: bool): bool = all {
    popupDoc == DocPrefetch,
    not(popupPrefetchSent),
    not(popupEnded),
    popupPort != -1,
    val ch = ports.get(popupPort)
    all {
      ch.popupOpen,
      ch.handshakeAcked,
      popupPrefetchSent' = true,
      popupEnded' = true,
      if (closeAccepted) all {
        popupDoc' = DocClosed,
        popupOrigin' = "",
        popupGen' = popupGen + 1,
        popupPort' = -1,
        popupPortStarted' = false,
        appOpenerHandleAlive' = false,
        ports' = ports.put(popupPort, {
          ...sendFromPopupList(ch, [MsgCeremonyFailed, CtrlDocumentDeparted]),
          popupOpen: false
        })
      } else all {
        // Browser refused closure under REQ-CCDP-08A
        popupDoc' = popupDoc,
        popupOrigin' = popupOrigin,
        popupGen' = popupGen,
        popupPort' = popupPort,
        popupPortStarted' = popupPortStarted,
        appOpenerHandleAlive' = appOpenerHandleAlive,
        ports' = ports.put(popupPort, sendFromPopup(ch, MsgCeremonyFailed))
      }
    },
    // unchanged
    appOrigin' = appOrigin, appPhase' = appPhase, appOutcome' = appOutcome,
    appConnClosed' = appConnClosed, appSettleCount' = appSettleCount,
    appActivePort' = appActivePort, appPendingPort' = appPendingPort,
    appPendingGraceExpired' = appPendingGraceExpired,
    appRetiredPorts' = appRetiredPorts,
    appPendingAuthNav' = appPendingAuthNav, appAuthDoneSeen' = appAuthDoneSeen,
    appProverFallbackSeen' = appProverFallbackSeen,
    appProvingObs' = appProvingObs,
    appProveSentCount' = appProveSentCount, nextAppSeq' = nextAppSeq,
    popupIsolated' = popupIsolated, popupReturnKind' = popupReturnKind,
    popupAllowedAppOrigin' = popupAllowedAppOrigin,
    popupProverConsumedReturn' = popupProverConsumedReturn,
    popupProvingInFlight' = popupProvingInFlight,
    popupOps' = popupOps,
    popupKeeperChecked' = popupKeeperChecked, popupFallbackDone' = popupFallbackDone,
    popupPrefetchWorkerReady' = popupPrefetchWorkerReady,
    popupStartedSent' = popupStartedSent,
    hsReq' = hsReq, nextPortId' = nextPortId, swKeeper' = swKeeper,
    phaseHistory' = phaseHistory, proverGateOrigin' = proverGateOrigin,
    terminalDeliveryOrigin' = terminalDeliveryOrigin,
    appProveSentOrigins' = appProveSentOrigins,
    lastRetiredPreState' = noRetiredPreState,
    retiredDeliveryCount' = retiredDeliveryCount,
    popupSawProveRequest' = popupSawProveRequest,
    proverReturnAdmittedTriggered' = proverReturnAdmittedTriggered,
    proverProofPort' = proverProofPort,
    proverProofOps' = proverProofOps,
    credentialHandoffs' = credentialHandoffs, proverDeliveries' = proverDeliveries,
    outcomeHistory' = outcomeHistory, dupKeepTriggered' = dupKeepTriggered,
    keeperExpiredTriggered' = keeperExpiredTriggered,
    keeperPolicyMismatchTriggered' = keeperPolicyMismatchTriggered,
    fallbackUnavailableTriggered' = fallbackUnavailableTriggered,
    refusalTerminatedTriggered' = refusalTerminatedTriggered,
    lostAtNavTriggered' = lostAtNavTriggered,
    navRefusedTriggered' = navRefusedTriggered,
    windowLossDetectedTriggered' = windowLossDetectedTriggered,
    activeDupAbortedTriggered' = activeDupAbortedTriggered,
    postTerminalDupIgnoredTriggered' = postTerminalDupIgnoredTriggered,
    decoderClosedTriggered' = decoderClosedTriggered,
    bridgeResultRejectedTriggered' = bridgeResultRejectedTriggered,
    nextClaimToken' = nextClaimToken,
    popupClaimToken' = popupClaimToken,
    keeperClaimAudit' = clearJustRejected(keeperClaimAudit)
  }

  // Application Direct-Control `navigateAway(authorizationUrl)` (`REQ-POPUP-CONTROL-04A`,
  // `specs/popup-transport.md:398-402`, `ceremony.ts:242-251`, `connection.ts:533-542, 627-643`):
  //   1. Handle lost/closed (`not(appOpenerHandleAlive)` or `popupDoc != DocPrefetch`):
  //      fails ceremony (`lostAtNavTriggered`) while keeping transport open (`REQ-POPUP-LIFE-07`).
  //   2. Handle usable & browser refuses `location.replace` (`navRefused == true`):
  //      retires Prefetch carrier (and any pending port), closes logical connection,
  //      settles `OutcomeFailed` once, and never enters `DocAuth`!
  //   3. Handle usable & navigation accepted (`navRefused == false`):
  //      retires Prefetch carrier and navigates popup directly to `DocAuth`.
  action appNavigateAwayToOAuth(navRefused: bool): bool = all {
    appOrigin == "app",
    appOutcome == OutcomeNone,
    not(appConnClosed),
    appPendingAuthNav,
    popupDoc == DocPrefetch or popupDoc == DocClosed,
    if (appOpenerHandleAlive and popupDoc == DocPrefetch and not(navRefused)) {
      val closedApp = closePortAppSide(ports, appActivePort)
      val retiredSet = if (appActivePort != -1) appRetiredPorts.union(Set(appActivePort)) else appRetiredPorts
      all {
        appPendingAuthNav' = false,
        appPhase' = appPhase,
        appOutcome' = appOutcome,
        appConnClosed' = appConnClosed,
        appActivePort' = -1,
        appPendingPort' = appPendingPort,
        appPendingGraceExpired' = appPendingGraceExpired,
        appRetiredPorts' = retiredSet,
        appSettleCount' = appSettleCount,
        phaseHistory' = phaseHistory,
        outcomeHistory' = outcomeHistory,
        lostAtNavTriggered' = lostAtNavTriggered,
        navRefusedTriggered' = navRefusedTriggered,
        popupDoc' = DocAuth,
        popupOrigin' = "oauth",
        popupGen' = popupGen + 1,
        popupPort' = -1,
        popupPortStarted' = false,
        ports' = if (popupPort != -1 and closedApp.keys().contains(popupPort))
          val pch = closedApp.get(popupPort)
          closedApp.put(popupPort, { ...pch, popupOpen: false })
        else
          closedApp
      }
    } else if (appOpenerHandleAlive and popupDoc == DocPrefetch and navRefused) {
      // Browser refused `location.replace` after carrier retirement (`connection.ts:634-643`):
      // fails logical connection and settles ceremony once without entering DocAuth!
      val closedPending = closePortAppSide(ports, appPendingPort)
      val closedBoth = closePortAppSide(closedPending, appActivePort)
      val retiredSet = appRetiredPorts
        .union(if (appActivePort != -1) Set(appActivePort) else Set())
        .union(if (appPendingPort != -1) Set(appPendingPort) else Set())
      all {
        appPendingAuthNav' = false,
        appPhase' = PhaseTerminal,
        appOutcome' = OutcomeFailed,
        appConnClosed' = true,
        appActivePort' = -1,
        appPendingPort' = -1,
        appPendingGraceExpired' = false,
        appRetiredPorts' = retiredSet,
        appSettleCount' = appSettleCount + 1,
        phaseHistory' = phaseHistory.append(PhaseTerminal),
        outcomeHistory' = outcomeHistory.append(OutcomeFailed),
        lostAtNavTriggered' = lostAtNavTriggered,
        navRefusedTriggered' = true,
        popupDoc' = popupDoc,
        popupOrigin' = popupOrigin,
        popupGen' = popupGen,
        popupPort' = popupPort,
        popupPortStarted' = popupPortStarted,
        ports' = closedBoth
      }
    } else all {
      // Handle closed/lost (`connection.ts:533-542`, `REQ-POPUP-LIFE-07`)
      appPendingAuthNav' = false,
      appPhase' = PhaseTerminal,
      appOutcome' = OutcomeFailed,
      appConnClosed' = appConnClosed,
      appActivePort' = appActivePort,
      appPendingPort' = appPendingPort,
      appPendingGraceExpired' = appPendingGraceExpired,
      appRetiredPorts' = appRetiredPorts,
      appSettleCount' = appSettleCount + 1,
      phaseHistory' = phaseHistory.append(PhaseTerminal),
      outcomeHistory' = outcomeHistory.append(OutcomeFailed),
      lostAtNavTriggered' = true,
      navRefusedTriggered' = navRefusedTriggered,
      popupDoc' = popupDoc,
      popupOrigin' = popupOrigin,
      popupGen' = popupGen,
      popupPort' = popupPort,
      popupPortStarted' = popupPortStarted,
      ports' = ports
    },
    // unchanged
    appOrigin' = appOrigin,
    appOpenerHandleAlive' = appOpenerHandleAlive,
    appAuthDoneSeen' = appAuthDoneSeen,
    appProverFallbackSeen' = appProverFallbackSeen,
    appProvingObs' = appProvingObs,
    appProveSentCount' = appProveSentCount, nextAppSeq' = nextAppSeq,
    popupIsolated' = popupIsolated, popupReturnKind' = popupReturnKind,
    popupAllowedAppOrigin' = popupAllowedAppOrigin,
    popupProverConsumedReturn' = popupProverConsumedReturn,
    popupProvingInFlight' = popupProvingInFlight,
    popupEnded' = popupEnded, popupOps' = popupOps,
    popupKeeperChecked' = popupKeeperChecked, popupFallbackDone' = popupFallbackDone,
    popupPrefetchWorkerReady' = popupPrefetchWorkerReady,
    popupPrefetchSent' = popupPrefetchSent, popupStartedSent' = popupStartedSent,
    hsReq' = hsReq, nextPortId' = nextPortId, swKeeper' = swKeeper,
    proverGateOrigin' = proverGateOrigin,
    terminalDeliveryOrigin' = terminalDeliveryOrigin,
    appProveSentOrigins' = appProveSentOrigins,
    lastRetiredPreState' = noRetiredPreState,
    retiredDeliveryCount' = retiredDeliveryCount,
    popupSawProveRequest' = popupSawProveRequest,
    proverReturnAdmittedTriggered' = proverReturnAdmittedTriggered,
    proverProofPort' = proverProofPort,
    proverProofOps' = proverProofOps,
    credentialHandoffs' = credentialHandoffs, proverDeliveries' = proverDeliveries,
    dupKeepTriggered' = dupKeepTriggered,
    keeperExpiredTriggered' = keeperExpiredTriggered,
    keeperPolicyMismatchTriggered' = keeperPolicyMismatchTriggered,
    fallbackUnavailableTriggered' = fallbackUnavailableTriggered,
    refusalTerminatedTriggered' = refusalTerminatedTriggered,
    windowLossDetectedTriggered' = windowLossDetectedTriggered,
    activeDupAbortedTriggered' = activeDupAbortedTriggered,
    postTerminalDupIgnoredTriggered' = postTerminalDupIgnoredTriggered,
    decoderClosedTriggered' = decoderClosedTriggered,
    bridgeResultRejectedTriggered' = bridgeResultRejectedTriggered,
    nextClaimToken' = nextClaimToken,
    popupClaimToken' = popupClaimToken,
    keeperClaimAudit' = clearJustRejected(keeperClaimAudit)
  }

  // OAuth platform login page severs opener handle via COOP (`connection.ts:467-470`)
  action oauthSeversOpenerHandle: bool = all {
    popupDoc == DocAuth,
    appOpenerHandleAlive,
    appOpenerHandleAlive' = false,
    // unchanged
    appOrigin' = appOrigin, appPhase' = appPhase, appOutcome' = appOutcome,
    appConnClosed' = appConnClosed, appSettleCount' = appSettleCount,
    appActivePort' = appActivePort, appPendingPort' = appPendingPort,
    appPendingGraceExpired' = appPendingGraceExpired,
    appRetiredPorts' = appRetiredPorts,
    appPendingAuthNav' = appPendingAuthNav, appAuthDoneSeen' = appAuthDoneSeen,
    appProverFallbackSeen' = appProverFallbackSeen,
    appProvingObs' = appProvingObs,
    appProveSentCount' = appProveSentCount, nextAppSeq' = nextAppSeq,
    popupDoc' = popupDoc, popupOrigin' = popupOrigin, popupGen' = popupGen,
    popupIsolated' = popupIsolated,
    popupPort' = popupPort, popupPortStarted' = popupPortStarted,
    popupReturnKind' = popupReturnKind,
    popupAllowedAppOrigin' = popupAllowedAppOrigin,
    popupProverConsumedReturn' = popupProverConsumedReturn,
    popupProvingInFlight' = popupProvingInFlight,
    popupEnded' = popupEnded, popupOps' = popupOps,
    popupKeeperChecked' = popupKeeperChecked, popupFallbackDone' = popupFallbackDone,
    popupPrefetchWorkerReady' = popupPrefetchWorkerReady,
    popupPrefetchSent' = popupPrefetchSent, popupStartedSent' = popupStartedSent,
    hsReq' = hsReq, nextPortId' = nextPortId, ports' = ports, swKeeper' = swKeeper,
    phaseHistory' = phaseHistory, proverGateOrigin' = proverGateOrigin,
    terminalDeliveryOrigin' = terminalDeliveryOrigin,
    appProveSentOrigins' = appProveSentOrigins,
    lastRetiredPreState' = noRetiredPreState,
    retiredDeliveryCount' = retiredDeliveryCount,
    popupSawProveRequest' = popupSawProveRequest,
    proverReturnAdmittedTriggered' = proverReturnAdmittedTriggered,
    proverProofPort' = proverProofPort,
    proverProofOps' = proverProofOps,
    credentialHandoffs' = credentialHandoffs, proverDeliveries' = proverDeliveries,
    outcomeHistory' = outcomeHistory, dupKeepTriggered' = dupKeepTriggered,
    keeperExpiredTriggered' = keeperExpiredTriggered,
    keeperPolicyMismatchTriggered' = keeperPolicyMismatchTriggered,
    fallbackUnavailableTriggered' = fallbackUnavailableTriggered,
    refusalTerminatedTriggered' = refusalTerminatedTriggered,
    lostAtNavTriggered' = lostAtNavTriggered,
    navRefusedTriggered' = navRefusedTriggered,
    windowLossDetectedTriggered' = windowLossDetectedTriggered,
    activeDupAbortedTriggered' = activeDupAbortedTriggered,
    postTerminalDupIgnoredTriggered' = postTerminalDupIgnoredTriggered,
    decoderClosedTriggered' = decoderClosedTriggered,
    bridgeResultRejectedTriggered' = bridgeResultRejectedTriggered,
    nextClaimToken' = nextClaimToken,
    popupClaimToken' = popupClaimToken,
    keeperClaimAudit' = clearJustRejected(keeperClaimAudit)
  }

  // Pending-handshake grace timer expires when popup handle was lost mid-handshake
  // (`specs/popup-transport.md:527-529`, `connection.test.ts:489-514`)
  action appPendingHandshakeGraceExpire: bool = all {
    appOrigin == "app",
    not(appConnClosed),
    appPendingPort != -1,
    not(appOpenerHandleAlive),
    not(appPendingGraceExpired),
    appPendingGraceExpired' = true,
    // unchanged
    appOrigin' = appOrigin, appPhase' = appPhase, appOutcome' = appOutcome,
    appConnClosed' = appConnClosed, appSettleCount' = appSettleCount,
    appActivePort' = appActivePort, appPendingPort' = appPendingPort,
    appRetiredPorts' = appRetiredPorts, appOpenerHandleAlive' = appOpenerHandleAlive,
    appPendingAuthNav' = appPendingAuthNav, appAuthDoneSeen' = appAuthDoneSeen,
    appProverFallbackSeen' = appProverFallbackSeen,
    appProvingObs' = appProvingObs,
    appProveSentCount' = appProveSentCount, nextAppSeq' = nextAppSeq,
    popupDoc' = popupDoc, popupOrigin' = popupOrigin, popupGen' = popupGen,
    popupIsolated' = popupIsolated,
    popupPort' = popupPort, popupPortStarted' = popupPortStarted,
    popupReturnKind' = popupReturnKind,
    popupAllowedAppOrigin' = popupAllowedAppOrigin,
    popupProverConsumedReturn' = popupProverConsumedReturn,
    popupProvingInFlight' = popupProvingInFlight,
    popupEnded' = popupEnded, popupOps' = popupOps,
    popupKeeperChecked' = popupKeeperChecked, popupFallbackDone' = popupFallbackDone,
    popupPrefetchWorkerReady' = popupPrefetchWorkerReady,
    popupPrefetchSent' = popupPrefetchSent, popupStartedSent' = popupStartedSent,
    hsReq' = hsReq, nextPortId' = nextPortId, ports' = ports, swKeeper' = swKeeper,
    phaseHistory' = phaseHistory, proverGateOrigin' = proverGateOrigin,
    terminalDeliveryOrigin' = terminalDeliveryOrigin,
    appProveSentOrigins' = appProveSentOrigins,
    lastRetiredPreState' = noRetiredPreState,
    retiredDeliveryCount' = retiredDeliveryCount,
    popupSawProveRequest' = popupSawProveRequest,
    proverReturnAdmittedTriggered' = proverReturnAdmittedTriggered,
    proverProofPort' = proverProofPort,
    proverProofOps' = proverProofOps,
    credentialHandoffs' = credentialHandoffs, proverDeliveries' = proverDeliveries,
    outcomeHistory' = outcomeHistory, dupKeepTriggered' = dupKeepTriggered,
    keeperExpiredTriggered' = keeperExpiredTriggered,
    keeperPolicyMismatchTriggered' = keeperPolicyMismatchTriggered,
    fallbackUnavailableTriggered' = fallbackUnavailableTriggered,
    refusalTerminatedTriggered' = refusalTerminatedTriggered,
    lostAtNavTriggered' = lostAtNavTriggered,
    navRefusedTriggered' = navRefusedTriggered,
    windowLossDetectedTriggered' = windowLossDetectedTriggered,
    activeDupAbortedTriggered' = activeDupAbortedTriggered,
    postTerminalDupIgnoredTriggered' = postTerminalDupIgnoredTriggered,
    decoderClosedTriggered' = decoderClosedTriggered,
    bridgeResultRejectedTriggered' = bridgeResultRejectedTriggered,
    nextClaimToken' = nextClaimToken,
    popupClaimToken' = popupClaimToken,
    keeperClaimAudit' = clearJustRejected(keeperClaimAudit)
  }

  // Application 30-second pending-handshake lapse while popup handle is still alive
  // (`port.ts:89-97, 119-134`): fires whenever the Application has not yet processed the
  // acknowledgement (even if `CtrlAck` is already queued in `popupToApp`!), closing ONLY
  // the Application side of the pending port (`closePortAppSide`) while keeping the
  // logical connection open and leaving the popup's endpoint state unchanged.
  action appPendingHandshakeTimeout: bool = all {
    appOrigin == "app",
    not(appConnClosed),
    appPendingPort != -1,
    appOpenerHandleAlive,
    ports.keys().contains(appPendingPort),
    all {
      appPendingPort' = -1,
      appPendingGraceExpired' = false,
      appRetiredPorts' = appRetiredPorts.union(Set(appPendingPort)),
      ports' = closePortAppSide(ports, appPendingPort)
    },
    // unchanged
    appOrigin' = appOrigin, appPhase' = appPhase, appOutcome' = appOutcome,
    appConnClosed' = appConnClosed, appSettleCount' = appSettleCount,
    appActivePort' = appActivePort, appOpenerHandleAlive' = appOpenerHandleAlive,
    appPendingAuthNav' = appPendingAuthNav, appAuthDoneSeen' = appAuthDoneSeen,
    appProverFallbackSeen' = appProverFallbackSeen,
    appProvingObs' = appProvingObs,
    appProveSentCount' = appProveSentCount, nextAppSeq' = nextAppSeq,
    popupDoc' = popupDoc, popupOrigin' = popupOrigin, popupGen' = popupGen,
    popupIsolated' = popupIsolated,
    popupPort' = popupPort, popupPortStarted' = popupPortStarted,
    popupReturnKind' = popupReturnKind,
    popupAllowedAppOrigin' = popupAllowedAppOrigin,
    popupProverConsumedReturn' = popupProverConsumedReturn,
    popupProvingInFlight' = popupProvingInFlight,
    popupEnded' = popupEnded, popupOps' = popupOps,
    popupKeeperChecked' = popupKeeperChecked, popupFallbackDone' = popupFallbackDone,
    popupPrefetchWorkerReady' = popupPrefetchWorkerReady,
    popupPrefetchSent' = popupPrefetchSent, popupStartedSent' = popupStartedSent,
    hsReq' = hsReq, nextPortId' = nextPortId, swKeeper' = swKeeper,
    phaseHistory' = phaseHistory, proverGateOrigin' = proverGateOrigin,
    terminalDeliveryOrigin' = terminalDeliveryOrigin,
    appProveSentOrigins' = appProveSentOrigins,
    lastRetiredPreState' = noRetiredPreState,
    retiredDeliveryCount' = retiredDeliveryCount,
    popupSawProveRequest' = popupSawProveRequest,
    proverReturnAdmittedTriggered' = proverReturnAdmittedTriggered,
    proverProofPort' = proverProofPort,
    proverProofOps' = proverProofOps,
    credentialHandoffs' = credentialHandoffs, proverDeliveries' = proverDeliveries,
    outcomeHistory' = outcomeHistory, dupKeepTriggered' = dupKeepTriggered,
    keeperExpiredTriggered' = keeperExpiredTriggered,
    keeperPolicyMismatchTriggered' = keeperPolicyMismatchTriggered,
    fallbackUnavailableTriggered' = fallbackUnavailableTriggered,
    refusalTerminatedTriggered' = refusalTerminatedTriggered,
    lostAtNavTriggered' = lostAtNavTriggered,
    navRefusedTriggered' = navRefusedTriggered,
    windowLossDetectedTriggered' = windowLossDetectedTriggered,
    activeDupAbortedTriggered' = activeDupAbortedTriggered,
    postTerminalDupIgnoredTriggered' = postTerminalDupIgnoredTriggered,
    decoderClosedTriggered' = decoderClosedTriggered,
    bridgeResultRejectedTriggered' = bridgeResultRejectedTriggered,
    nextClaimToken' = nextClaimToken,
    popupClaimToken' = popupClaimToken,
    keeperClaimAudit' = clearJustRejected(keeperClaimAudit)
  }

  // Application window-loss poll (`connection.ts:503-521`, `connection.test.ts:489-514`):
  // fires when no active carrier exists, popup handle is closed/lost, and either
  // no handshake is pending OR the pending handshake's grace window expired!
  action appDetectWindowLost: bool = all {
    appOrigin == "app",
    not(appConnClosed),
    appActivePort == -1,
    not(appOpenerHandleAlive),
    appPendingPort == -1 or appPendingGraceExpired,
    val didSettle = (appOutcome == OutcomeNone)
    val closedPending = closePortAppSide(ports, appPendingPort)
    val newRetired = if (appPendingPort != -1) appRetiredPorts.union(Set(appPendingPort)) else appRetiredPorts
    all {
      appConnClosed' = true,
      appPendingPort' = -1,
      appPendingGraceExpired' = false,
      appRetiredPorts' = newRetired,
      ports' = closedPending,
      appPendingAuthNav' = false,
      appPhase' = if (didSettle) PhaseTerminal else appPhase,
      appOutcome' = if (didSettle) OutcomeFailed else appOutcome,
      appSettleCount' = if (didSettle) appSettleCount + 1 else appSettleCount,
      phaseHistory' = if (didSettle) phaseHistory.append(PhaseTerminal) else phaseHistory,
      outcomeHistory' = if (didSettle) outcomeHistory.append(OutcomeFailed) else outcomeHistory,
      windowLossDetectedTriggered' = true
    },
    // unchanged
    appOrigin' = appOrigin, appActivePort' = appActivePort,
    appOpenerHandleAlive' = appOpenerHandleAlive,
    appAuthDoneSeen' = appAuthDoneSeen,
    appProverFallbackSeen' = appProverFallbackSeen,
    appProvingObs' = appProvingObs,
    appProveSentCount' = appProveSentCount, nextAppSeq' = nextAppSeq,
    popupDoc' = popupDoc, popupOrigin' = popupOrigin, popupGen' = popupGen,
    popupIsolated' = popupIsolated,
    popupPort' = popupPort, popupPortStarted' = popupPortStarted,
    popupReturnKind' = popupReturnKind,
    popupAllowedAppOrigin' = popupAllowedAppOrigin,
    popupProverConsumedReturn' = popupProverConsumedReturn,
    popupProvingInFlight' = popupProvingInFlight,
    popupEnded' = popupEnded, popupOps' = popupOps,
    popupKeeperChecked' = popupKeeperChecked, popupFallbackDone' = popupFallbackDone,
    popupPrefetchWorkerReady' = popupPrefetchWorkerReady,
    popupPrefetchSent' = popupPrefetchSent, popupStartedSent' = popupStartedSent,
    hsReq' = hsReq, nextPortId' = nextPortId, swKeeper' = swKeeper,
    proverGateOrigin' = proverGateOrigin,
    terminalDeliveryOrigin' = terminalDeliveryOrigin,
    appProveSentOrigins' = appProveSentOrigins,
    lastRetiredPreState' = noRetiredPreState,
    retiredDeliveryCount' = retiredDeliveryCount,
    popupSawProveRequest' = popupSawProveRequest,
    proverReturnAdmittedTriggered' = proverReturnAdmittedTriggered,
    proverProofPort' = proverProofPort,
    proverProofOps' = proverProofOps,
    credentialHandoffs' = credentialHandoffs, proverDeliveries' = proverDeliveries,
    dupKeepTriggered' = dupKeepTriggered,
    keeperExpiredTriggered' = keeperExpiredTriggered,
    keeperPolicyMismatchTriggered' = keeperPolicyMismatchTriggered,
    fallbackUnavailableTriggered' = fallbackUnavailableTriggered,
    refusalTerminatedTriggered' = refusalTerminatedTriggered,
    lostAtNavTriggered' = lostAtNavTriggered,
    navRefusedTriggered' = navRefusedTriggered,
    activeDupAbortedTriggered' = activeDupAbortedTriggered,
    postTerminalDupIgnoredTriggered' = postTerminalDupIgnoredTriggered,
    decoderClosedTriggered' = decoderClosedTriggered,
    bridgeResultRejectedTriggered' = bridgeResultRejectedTriggered,
    nextClaimToken' = nextClaimToken,
    popupClaimToken' = popupClaimToken,
    keeperClaimAudit' = clearJustRejected(keeperClaimAudit)
  }

  action oauthRedirectToCallback(rk: ReturnKind): bool = all {
    popupDoc == DocAuth,
    rk != RetNone,
    popupDoc' = DocCallback,
    popupOrigin' = "bridge",
    popupGen' = popupGen + 1,
    popupReturnKind' = rk,
    popupPort' = -1,
    popupPortStarted' = false,
    // unchanged
    appOrigin' = appOrigin, appPhase' = appPhase, appOutcome' = appOutcome,
    appConnClosed' = appConnClosed, appSettleCount' = appSettleCount,
    appActivePort' = appActivePort, appPendingPort' = appPendingPort,
    appPendingGraceExpired' = appPendingGraceExpired,
    appRetiredPorts' = appRetiredPorts, appOpenerHandleAlive' = appOpenerHandleAlive,
    appPendingAuthNav' = appPendingAuthNav, appAuthDoneSeen' = appAuthDoneSeen,
    appProverFallbackSeen' = appProverFallbackSeen,
    appProvingObs' = appProvingObs,
    appProveSentCount' = appProveSentCount, nextAppSeq' = nextAppSeq,
    popupIsolated' = popupIsolated,
    popupAllowedAppOrigin' = popupAllowedAppOrigin,
    popupProverConsumedReturn' = popupProverConsumedReturn,
    popupProvingInFlight' = popupProvingInFlight,
    popupEnded' = popupEnded, popupOps' = popupOps,
    popupKeeperChecked' = popupKeeperChecked, popupFallbackDone' = popupFallbackDone,
    popupPrefetchWorkerReady' = popupPrefetchWorkerReady,
    popupPrefetchSent' = popupPrefetchSent, popupStartedSent' = popupStartedSent,
    hsReq' = hsReq, nextPortId' = nextPortId, ports' = ports, swKeeper' = swKeeper,
    phaseHistory' = phaseHistory, proverGateOrigin' = proverGateOrigin,
    terminalDeliveryOrigin' = terminalDeliveryOrigin,
    appProveSentOrigins' = appProveSentOrigins,
    lastRetiredPreState' = noRetiredPreState,
    retiredDeliveryCount' = retiredDeliveryCount,
    popupSawProveRequest' = popupSawProveRequest,
    proverReturnAdmittedTriggered' = proverReturnAdmittedTriggered,
    proverProofPort' = proverProofPort,
    proverProofOps' = proverProofOps,
    credentialHandoffs' = credentialHandoffs, proverDeliveries' = proverDeliveries,
    outcomeHistory' = outcomeHistory, dupKeepTriggered' = dupKeepTriggered,
    keeperExpiredTriggered' = keeperExpiredTriggered,
    keeperPolicyMismatchTriggered' = keeperPolicyMismatchTriggered,
    fallbackUnavailableTriggered' = fallbackUnavailableTriggered,
    refusalTerminatedTriggered' = refusalTerminatedTriggered,
    lostAtNavTriggered' = lostAtNavTriggered,
    navRefusedTriggered' = navRefusedTriggered,
    windowLossDetectedTriggered' = windowLossDetectedTriggered,
    activeDupAbortedTriggered' = activeDupAbortedTriggered,
    postTerminalDupIgnoredTriggered' = postTerminalDupIgnoredTriggered,
    decoderClosedTriggered' = decoderClosedTriggered,
    bridgeResultRejectedTriggered' = bridgeResultRejectedTriggered,
    nextClaimToken' = nextClaimToken,
    popupClaimToken' = popupClaimToken,
    keeperClaimAudit' = clearJustRejected(keeperClaimAudit)
  }

  // Callback fails locally when opener is lost OR live opener stays silent after
  // Callback sent its handshake request (`specs/popup-transport.md:364-370`,
  // `specs/ccdp.md:234-239, 1027-1031`, `callback.ts:140-156`, `openerCause.ts:8-10`):
  // drops the OAuth return and navigates to the opener-cause document (`DocOpenerCause`),
  // which then requests `window.close()` via `openerCauseClose`.
  action callbackFailNoOpener: bool = all {
    popupDoc == DocCallback,
    not(popupEnded),
    popupPort == -1,
    not(appOpenerHandleAlive),
    popupDoc' = DocOpenerCause,
    popupOrigin' = "ccdp",
    popupGen' = popupGen + 1,
    popupReturnKind' = RetNone,
    popupEnded' = true,
    popupOps' = Map(),
    hsReq' = if (hsReq.pending and hsReq.docGen == popupGen) noHandshakeReq else hsReq,
    // unchanged
    appOrigin' = appOrigin, appPhase' = appPhase, appOutcome' = appOutcome,
    appConnClosed' = appConnClosed, appSettleCount' = appSettleCount,
    appActivePort' = appActivePort, appPendingPort' = appPendingPort,
    appPendingGraceExpired' = appPendingGraceExpired,
    appRetiredPorts' = appRetiredPorts, appOpenerHandleAlive' = appOpenerHandleAlive,
    appPendingAuthNav' = appPendingAuthNav, appAuthDoneSeen' = appAuthDoneSeen,
    appProverFallbackSeen' = appProverFallbackSeen,
    appProvingObs' = appProvingObs,
    appProveSentCount' = appProveSentCount, nextAppSeq' = nextAppSeq,
    popupIsolated' = popupIsolated, popupPort' = popupPort,
    popupPortStarted' = popupPortStarted,
    popupAllowedAppOrigin' = popupAllowedAppOrigin,
    popupProverConsumedReturn' = popupProverConsumedReturn,
    popupProvingInFlight' = popupProvingInFlight,
    popupKeeperChecked' = popupKeeperChecked, popupFallbackDone' = popupFallbackDone,
    popupPrefetchWorkerReady' = popupPrefetchWorkerReady,
    popupPrefetchSent' = popupPrefetchSent, popupStartedSent' = popupStartedSent,
    nextPortId' = nextPortId, ports' = ports, swKeeper' = swKeeper,
    phaseHistory' = phaseHistory, proverGateOrigin' = proverGateOrigin,
    terminalDeliveryOrigin' = terminalDeliveryOrigin,
    appProveSentOrigins' = appProveSentOrigins,
    lastRetiredPreState' = noRetiredPreState,
    retiredDeliveryCount' = retiredDeliveryCount,
    popupSawProveRequest' = popupSawProveRequest,
    proverReturnAdmittedTriggered' = proverReturnAdmittedTriggered,
    proverProofPort' = proverProofPort,
    proverProofOps' = proverProofOps,
    credentialHandoffs' = credentialHandoffs, proverDeliveries' = proverDeliveries,
    outcomeHistory' = outcomeHistory, dupKeepTriggered' = dupKeepTriggered,
    keeperExpiredTriggered' = keeperExpiredTriggered,
    keeperPolicyMismatchTriggered' = keeperPolicyMismatchTriggered,
    fallbackUnavailableTriggered' = fallbackUnavailableTriggered,
    refusalTerminatedTriggered' = refusalTerminatedTriggered,
    lostAtNavTriggered' = lostAtNavTriggered,
    navRefusedTriggered' = navRefusedTriggered,
    windowLossDetectedTriggered' = windowLossDetectedTriggered,
    activeDupAbortedTriggered' = activeDupAbortedTriggered,
    postTerminalDupIgnoredTriggered' = postTerminalDupIgnoredTriggered,
    decoderClosedTriggered' = decoderClosedTriggered,
    bridgeResultRejectedTriggered' = bridgeResultRejectedTriggered,
    nextClaimToken' = nextClaimToken,
    popupClaimToken' = popupClaimToken,
    keeperClaimAudit' = clearJustRejected(keeperClaimAudit)
  }

  action callbackFailHandshakeTimeout: bool = all {
    popupDoc == DocCallback,
    not(popupEnded),
    popupPort == -1,
    appOpenerHandleAlive,
    docHasOutstandingHandshake(ports, hsReq, popupGen),
    popupDoc' = DocOpenerCause,
    popupOrigin' = "ccdp",
    popupGen' = popupGen + 1,
    popupReturnKind' = RetNone,
    popupEnded' = true,
    popupOps' = Map(),
    hsReq' = if (hsReq.pending and hsReq.docGen == popupGen) noHandshakeReq else hsReq,
    // unchanged
    appOrigin' = appOrigin, appPhase' = appPhase, appOutcome' = appOutcome,
    appConnClosed' = appConnClosed, appSettleCount' = appSettleCount,
    appActivePort' = appActivePort, appPendingPort' = appPendingPort,
    appPendingGraceExpired' = appPendingGraceExpired,
    appRetiredPorts' = appRetiredPorts, appOpenerHandleAlive' = appOpenerHandleAlive,
    appPendingAuthNav' = appPendingAuthNav, appAuthDoneSeen' = appAuthDoneSeen,
    appProverFallbackSeen' = appProverFallbackSeen,
    appProvingObs' = appProvingObs,
    appProveSentCount' = appProveSentCount, nextAppSeq' = nextAppSeq,
    popupIsolated' = popupIsolated, popupPort' = popupPort,
    popupPortStarted' = popupPortStarted,
    popupAllowedAppOrigin' = popupAllowedAppOrigin,
    popupProverConsumedReturn' = popupProverConsumedReturn,
    popupProvingInFlight' = popupProvingInFlight,
    popupKeeperChecked' = popupKeeperChecked, popupFallbackDone' = popupFallbackDone,
    popupPrefetchWorkerReady' = popupPrefetchWorkerReady,
    popupPrefetchSent' = popupPrefetchSent, popupStartedSent' = popupStartedSent,
    nextPortId' = nextPortId, ports' = ports, swKeeper' = swKeeper,
    phaseHistory' = phaseHistory, proverGateOrigin' = proverGateOrigin,
    terminalDeliveryOrigin' = terminalDeliveryOrigin,
    appProveSentOrigins' = appProveSentOrigins,
    lastRetiredPreState' = noRetiredPreState,
    retiredDeliveryCount' = retiredDeliveryCount,
    popupSawProveRequest' = popupSawProveRequest,
    proverReturnAdmittedTriggered' = proverReturnAdmittedTriggered,
    proverProofPort' = proverProofPort,
    proverProofOps' = proverProofOps,
    credentialHandoffs' = credentialHandoffs, proverDeliveries' = proverDeliveries,
    outcomeHistory' = outcomeHistory, dupKeepTriggered' = dupKeepTriggered,
    keeperExpiredTriggered' = keeperExpiredTriggered,
    keeperPolicyMismatchTriggered' = keeperPolicyMismatchTriggered,
    fallbackUnavailableTriggered' = fallbackUnavailableTriggered,
    refusalTerminatedTriggered' = refusalTerminatedTriggered,
    lostAtNavTriggered' = lostAtNavTriggered,
    navRefusedTriggered' = navRefusedTriggered,
    windowLossDetectedTriggered' = windowLossDetectedTriggered,
    activeDupAbortedTriggered' = activeDupAbortedTriggered,
    postTerminalDupIgnoredTriggered' = postTerminalDupIgnoredTriggered,
    decoderClosedTriggered' = decoderClosedTriggered,
    bridgeResultRejectedTriggered' = bridgeResultRejectedTriggered,
    nextClaimToken' = nextClaimToken,
    popupClaimToken' = popupClaimToken,
    keeperClaimAudit' = clearJustRejected(keeperClaimAudit)
  }

  // Opener-cause document requests window closure (`specs/ccdp.md:893-896`,
  // `openerCause.ts:8-10`): when accepted, clears `appOpenerHandleAlive` so
  // `appDetectWindowLost` settles the ceremony cleanly; when refused, stays open.
  action openerCauseClose(closeAccepted: bool): bool = all {
    popupDoc == DocOpenerCause,
    popupDoc' = if (closeAccepted) DocClosed else popupDoc,
    popupOrigin' = if (closeAccepted) "" else popupOrigin,
    popupGen' = if (closeAccepted) popupGen + 1 else popupGen,
    appOpenerHandleAlive' = if (closeAccepted) false else appOpenerHandleAlive,
    // unchanged
    appOrigin' = appOrigin, appPhase' = appPhase, appOutcome' = appOutcome,
    appConnClosed' = appConnClosed, appSettleCount' = appSettleCount,
    appActivePort' = appActivePort, appPendingPort' = appPendingPort,
    appPendingGraceExpired' = appPendingGraceExpired,
    appRetiredPorts' = appRetiredPorts,
    appPendingAuthNav' = appPendingAuthNav, appAuthDoneSeen' = appAuthDoneSeen,
    appProverFallbackSeen' = appProverFallbackSeen,
    appProvingObs' = appProvingObs,
    appProveSentCount' = appProveSentCount, nextAppSeq' = nextAppSeq,
    popupIsolated' = popupIsolated, popupPort' = popupPort,
    popupPortStarted' = popupPortStarted, popupReturnKind' = popupReturnKind,
    popupAllowedAppOrigin' = popupAllowedAppOrigin,
    popupProverConsumedReturn' = popupProverConsumedReturn,
    popupProvingInFlight' = popupProvingInFlight,
    popupEnded' = popupEnded, popupOps' = popupOps,
    popupKeeperChecked' = popupKeeperChecked, popupFallbackDone' = popupFallbackDone,
    popupPrefetchWorkerReady' = popupPrefetchWorkerReady,
    popupPrefetchSent' = popupPrefetchSent, popupStartedSent' = popupStartedSent,
    hsReq' = hsReq, nextPortId' = nextPortId, ports' = ports, swKeeper' = swKeeper,
    phaseHistory' = phaseHistory, proverGateOrigin' = proverGateOrigin,
    terminalDeliveryOrigin' = terminalDeliveryOrigin,
    appProveSentOrigins' = appProveSentOrigins,
    lastRetiredPreState' = noRetiredPreState,
    retiredDeliveryCount' = retiredDeliveryCount,
    popupSawProveRequest' = popupSawProveRequest,
    proverReturnAdmittedTriggered' = proverReturnAdmittedTriggered,
    proverProofPort' = proverProofPort,
    proverProofOps' = proverProofOps,
    credentialHandoffs' = credentialHandoffs, proverDeliveries' = proverDeliveries,
    outcomeHistory' = outcomeHistory, dupKeepTriggered' = dupKeepTriggered,
    keeperExpiredTriggered' = keeperExpiredTriggered,
    keeperPolicyMismatchTriggered' = keeperPolicyMismatchTriggered,
    fallbackUnavailableTriggered' = fallbackUnavailableTriggered,
    refusalTerminatedTriggered' = refusalTerminatedTriggered,
    lostAtNavTriggered' = lostAtNavTriggered,
    navRefusedTriggered' = navRefusedTriggered,
    windowLossDetectedTriggered' = windowLossDetectedTriggered,
    activeDupAbortedTriggered' = activeDupAbortedTriggered,
    postTerminalDupIgnoredTriggered' = postTerminalDupIgnoredTriggered,
    decoderClosedTriggered' = decoderClosedTriggered,
    bridgeResultRejectedTriggered' = bridgeResultRejectedTriggered,
    nextClaimToken' = nextClaimToken,
    popupClaimToken' = popupClaimToken,
    keeperClaimAudit' = clearJustRejected(keeperClaimAudit)
  }

  // Honest technical failure on Callback after connecting (`specs/ccdp.md:368, 966-968`,
  // `callback.ts:127-145`, `callback.test.ts:232-239, 386-391`)
  action callbackSendCeremonyFailed(closeAccepted: bool): bool = all {
    popupDoc == DocCallback,
    popupPort != -1,
    not(popupEnded),
    val ch = ports.get(popupPort)
    all {
      ch.popupOpen,
      ch.handshakeAcked,
      popupReturnKind' = RetNone,
      popupEnded' = true,
      popupOps' = Map(),
      popupDoc' = if (closeAccepted) DocClosed else popupDoc,
      popupOrigin' = if (closeAccepted) "" else popupOrigin,
      popupGen' = if (closeAccepted) popupGen + 1 else popupGen,
      popupPort' = if (closeAccepted) -1 else popupPort,
      popupPortStarted' = if (closeAccepted) false else popupPortStarted,
      appOpenerHandleAlive' = if (closeAccepted) false else appOpenerHandleAlive,
      ports' = ports.put(popupPort, if (closeAccepted)
        { ...sendFromPopupList(ch, [MsgCeremonyFailed, CtrlDocumentDeparted]), popupOpen: false }
      else
        sendFromPopup(ch, MsgCeremonyFailed))
    },
    // unchanged
    appOrigin' = appOrigin, appPhase' = appPhase, appOutcome' = appOutcome,
    appConnClosed' = appConnClosed, appSettleCount' = appSettleCount,
    appActivePort' = appActivePort, appPendingPort' = appPendingPort,
    appPendingGraceExpired' = appPendingGraceExpired,
    appRetiredPorts' = appRetiredPorts,
    appPendingAuthNav' = appPendingAuthNav, appAuthDoneSeen' = appAuthDoneSeen,
    appProverFallbackSeen' = appProverFallbackSeen,
    appProvingObs' = appProvingObs,
    appProveSentCount' = appProveSentCount, nextAppSeq' = nextAppSeq,
    popupIsolated' = popupIsolated,
    popupAllowedAppOrigin' = popupAllowedAppOrigin,
    popupProverConsumedReturn' = popupProverConsumedReturn,
    popupProvingInFlight' = popupProvingInFlight,
    popupKeeperChecked' = popupKeeperChecked, popupFallbackDone' = popupFallbackDone,
    popupPrefetchWorkerReady' = popupPrefetchWorkerReady,
    popupPrefetchSent' = popupPrefetchSent, popupStartedSent' = popupStartedSent,
    hsReq' = hsReq, nextPortId' = nextPortId, swKeeper' = swKeeper,
    phaseHistory' = phaseHistory, proverGateOrigin' = proverGateOrigin,
    terminalDeliveryOrigin' = terminalDeliveryOrigin,
    appProveSentOrigins' = appProveSentOrigins,
    lastRetiredPreState' = noRetiredPreState,
    retiredDeliveryCount' = retiredDeliveryCount,
    popupSawProveRequest' = popupSawProveRequest,
    proverReturnAdmittedTriggered' = proverReturnAdmittedTriggered,
    proverProofPort' = proverProofPort,
    proverProofOps' = proverProofOps,
    credentialHandoffs' = credentialHandoffs, proverDeliveries' = proverDeliveries,
    outcomeHistory' = outcomeHistory, dupKeepTriggered' = dupKeepTriggered,
    keeperExpiredTriggered' = keeperExpiredTriggered,
    keeperPolicyMismatchTriggered' = keeperPolicyMismatchTriggered,
    fallbackUnavailableTriggered' = fallbackUnavailableTriggered,
    refusalTerminatedTriggered' = refusalTerminatedTriggered,
    lostAtNavTriggered' = lostAtNavTriggered,
    navRefusedTriggered' = navRefusedTriggered,
    windowLossDetectedTriggered' = windowLossDetectedTriggered,
    activeDupAbortedTriggered' = activeDupAbortedTriggered,
    postTerminalDupIgnoredTriggered' = postTerminalDupIgnoredTriggered,
    decoderClosedTriggered' = decoderClosedTriggered,
    bridgeResultRejectedTriggered' = bridgeResultRejectedTriggered,
    nextClaimToken' = nextClaimToken,
    popupClaimToken' = popupClaimToken,
    keeperClaimAudit' = clearJustRejected(keeperClaimAudit)
  }

  // --- Phase 2: Callback -> Private Handoff to Prover (Single Handoff Record) ---

  action callbackHandoffToProver(dipIsolated: bool): bool = all {
    popupDoc == DocCallback,
    popupPort != -1,
    not(popupEnded),
    popupReturnKind != RetNone,
    val ch = ports.get(popupPort)
    val handoff = { destOrigin: "ccdp", allowedOrigin: ch.appOrigin }
    all {
      ch.popupOpen,
      ch.handshakeAcked,
      ports' = ports.put(popupPort, {
        ...sendFromPopup(ch, MsgAuthDone),
        popupOpen: false
      }),
      popupDoc' = if (dipIsolated) DocProverIsolated else DocProverUnisolated,
      popupOrigin' = handoff.destOrigin,
      popupGen' = popupGen + 1,
      popupIsolated' = dipIsolated,
      popupPort' = -1,
      popupPortStarted' = false,
      popupAllowedAppOrigin' = handoff.allowedOrigin,
      popupProverConsumedReturn' = false,
      popupProvingInFlight' = false,
      popupEnded' = false,
      popupOps' = Map(),
      popupKeeperChecked' = false,
      popupFallbackDone' = false,
      popupStartedSent' = false,
      popupSawProveRequest' = false,
      credentialHandoffs' = credentialHandoffs.append(handoff)
    },
    // unchanged
    appOrigin' = appOrigin, appPhase' = appPhase, appOutcome' = appOutcome,
    appConnClosed' = appConnClosed, appSettleCount' = appSettleCount,
    appActivePort' = appActivePort, appPendingPort' = appPendingPort,
    appPendingGraceExpired' = appPendingGraceExpired,
    appRetiredPorts' = appRetiredPorts, appOpenerHandleAlive' = appOpenerHandleAlive,
    appPendingAuthNav' = appPendingAuthNav, appAuthDoneSeen' = appAuthDoneSeen,
    appProverFallbackSeen' = appProverFallbackSeen,
    appProvingObs' = appProvingObs,
    appProveSentCount' = appProveSentCount, nextAppSeq' = nextAppSeq,
    popupReturnKind' = popupReturnKind,
    popupPrefetchWorkerReady' = popupPrefetchWorkerReady,
    popupPrefetchSent' = popupPrefetchSent,
    hsReq' = hsReq, nextPortId' = nextPortId, swKeeper' = swKeeper,
    phaseHistory' = phaseHistory, proverGateOrigin' = proverGateOrigin,
    terminalDeliveryOrigin' = terminalDeliveryOrigin,
    appProveSentOrigins' = appProveSentOrigins,
    lastRetiredPreState' = noRetiredPreState,
    retiredDeliveryCount' = retiredDeliveryCount,
    proverReturnAdmittedTriggered' = proverReturnAdmittedTriggered,
    proverProofPort' = proverProofPort,
    proverProofOps' = proverProofOps,
    proverDeliveries' = proverDeliveries, outcomeHistory' = outcomeHistory,
    dupKeepTriggered' = dupKeepTriggered,
    keeperExpiredTriggered' = keeperExpiredTriggered,
    keeperPolicyMismatchTriggered' = keeperPolicyMismatchTriggered,
    fallbackUnavailableTriggered' = fallbackUnavailableTriggered,
    refusalTerminatedTriggered' = refusalTerminatedTriggered,
    lostAtNavTriggered' = lostAtNavTriggered,
    navRefusedTriggered' = navRefusedTriggered,
    windowLossDetectedTriggered' = windowLossDetectedTriggered,
    activeDupAbortedTriggered' = activeDupAbortedTriggered,
    postTerminalDupIgnoredTriggered' = postTerminalDupIgnoredTriggered,
    decoderClosedTriggered' = decoderClosedTriggered,
    bridgeResultRejectedTriggered' = bridgeResultRejectedTriggered,
    nextClaimToken' = nextClaimToken,
    popupClaimToken' = popupClaimToken,
    keeperClaimAudit' = clearJustRejected(keeperClaimAudit)
  }

  // --- Phase 3: PortKeeper Precedence, Fallback, Expiry, Dup-Keep & Policy ---

  // Prover skips or misses PortKeeper claim when it carries no capability (`0`),
  // when `swKeeper` is empty, or when its capability does not match (`REQ-POPUP-CONT-01`,
  // `connection.ts:777-788`, `worker.ts:116-188`); clears its single-use token and
  // leaves any held `swKeeper` entry intact.
  action proverCheckKeeperEmpty: bool = all {
    isProverDoc(popupDoc),
    not(popupEnded),
    popupPort == -1,
    not(popupKeeperChecked),
    (popupClaimToken == 0 or not(swKeeper.present) or swKeeper.claimToken != popupClaimToken),
    popupKeeperChecked' = true,
    popupClaimToken' = 0,
    nextClaimToken' = nextClaimToken,
    keeperClaimAudit' = clearJustRejected(keeperClaimAudit),
    // unchanged
    appOrigin' = appOrigin, appPhase' = appPhase, appOutcome' = appOutcome,
    appConnClosed' = appConnClosed, appSettleCount' = appSettleCount,
    appActivePort' = appActivePort, appPendingPort' = appPendingPort,
    appPendingGraceExpired' = appPendingGraceExpired,
    appRetiredPorts' = appRetiredPorts, appOpenerHandleAlive' = appOpenerHandleAlive,
    appPendingAuthNav' = appPendingAuthNav, appAuthDoneSeen' = appAuthDoneSeen,
    appProverFallbackSeen' = appProverFallbackSeen,
    appProvingObs' = appProvingObs,
    appProveSentCount' = appProveSentCount, nextAppSeq' = nextAppSeq,
    popupDoc' = popupDoc, popupOrigin' = popupOrigin, popupGen' = popupGen,
    popupIsolated' = popupIsolated,
    popupPort' = popupPort, popupPortStarted' = popupPortStarted,
    popupReturnKind' = popupReturnKind,
    popupAllowedAppOrigin' = popupAllowedAppOrigin,
    popupProverConsumedReturn' = popupProverConsumedReturn,
    popupProvingInFlight' = popupProvingInFlight,
    popupEnded' = popupEnded, popupOps' = popupOps,
    popupFallbackDone' = popupFallbackDone,
    popupPrefetchWorkerReady' = popupPrefetchWorkerReady,
    popupPrefetchSent' = popupPrefetchSent, popupStartedSent' = popupStartedSent,
    hsReq' = hsReq, nextPortId' = nextPortId, ports' = ports, swKeeper' = swKeeper,
    phaseHistory' = phaseHistory, proverGateOrigin' = proverGateOrigin,
    terminalDeliveryOrigin' = terminalDeliveryOrigin,
    appProveSentOrigins' = appProveSentOrigins,
    lastRetiredPreState' = noRetiredPreState,
    retiredDeliveryCount' = retiredDeliveryCount,
    popupSawProveRequest' = popupSawProveRequest,
    proverReturnAdmittedTriggered' = proverReturnAdmittedTriggered,
    proverProofPort' = proverProofPort,
    proverProofOps' = proverProofOps,
    credentialHandoffs' = credentialHandoffs, proverDeliveries' = proverDeliveries,
    outcomeHistory' = outcomeHistory, dupKeepTriggered' = dupKeepTriggered,
    keeperExpiredTriggered' = keeperExpiredTriggered,
    keeperPolicyMismatchTriggered' = keeperPolicyMismatchTriggered,
    fallbackUnavailableTriggered' = fallbackUnavailableTriggered,
    refusalTerminatedTriggered' = refusalTerminatedTriggered,
    lostAtNavTriggered' = lostAtNavTriggered,
    navRefusedTriggered' = navRefusedTriggered,
    windowLossDetectedTriggered' = windowLossDetectedTriggered,
    activeDupAbortedTriggered' = activeDupAbortedTriggered,
    postTerminalDupIgnoredTriggered' = postTerminalDupIgnoredTriggered,
    decoderClosedTriggered' = decoderClosedTriggered,
    bridgeResultRejectedTriggered' = bridgeResultRejectedTriggered
  }

  // Isolated/unisolated Prover with empty keeper and no fallback fails locally
  // (`fallback-unavailable`, `connection.ts:788-801`, `specs/popup-transport.md:363-370, 484-488`)
  // either because the opener handle is lost OR because a live silent opener timed
  // out after Prover sent its handshake request! Calls `closeWindow()` (`prover.ts:249-261`):
  //   - `closeAccepted == true` : closes popup and clears `appOpenerHandleAlive` (so
  //     `appDetectWindowLost` settles the Application when no active carrier remains;
  //     after silent keeper expiry, the selected carrier remains open per `connection.ts:509-510`).
  //   - `closeAccepted == false`: browser refused closure (popup remains visible & ended).
  // Clears retained return and does NOT fabricate `CtrlDocumentDeparted`.
  action proverFailFallbackUnavailable(closeAccepted: bool): bool = all {
    isProverDoc(popupDoc),
    not(popupEnded),
    popupPort == -1,
    popupKeeperChecked,
    (not(swKeeper.present) or popupClaimToken == 0),
    not(appOpenerHandleAlive) or docHasOutstandingHandshake(ports, hsReq, popupGen),
    popupDoc' = if (closeAccepted) DocClosed else popupDoc,
    popupClaimToken' = 0,
    nextClaimToken' = nextClaimToken,
    keeperClaimAudit' = clearJustRejected(keeperClaimAudit),
    popupOrigin' = if (closeAccepted) "" else popupOrigin,
    popupGen' = if (closeAccepted) popupGen + 1 else popupGen,
    appOpenerHandleAlive' = if (closeAccepted) false else appOpenerHandleAlive,
    hsReq' = if (hsReq.pending and hsReq.docGen == popupGen) noHandshakeReq else hsReq,
    popupReturnKind' = RetNone,
    popupProverConsumedReturn' = true,
    popupEnded' = true,
    popupOps' = Map(),
    fallbackUnavailableTriggered' = true,
    // unchanged
    appOrigin' = appOrigin, appPhase' = appPhase, appOutcome' = appOutcome,
    appConnClosed' = appConnClosed, appSettleCount' = appSettleCount,
    appActivePort' = appActivePort, appPendingPort' = appPendingPort,
    appPendingGraceExpired' = appPendingGraceExpired,
    appRetiredPorts' = appRetiredPorts,
    appPendingAuthNav' = appPendingAuthNav, appAuthDoneSeen' = appAuthDoneSeen,
    appProverFallbackSeen' = appProverFallbackSeen,
    appProvingObs' = appProvingObs,
    appProveSentCount' = appProveSentCount, nextAppSeq' = nextAppSeq,
    popupIsolated' = popupIsolated, popupPort' = popupPort,
    popupPortStarted' = popupPortStarted,
    popupAllowedAppOrigin' = popupAllowedAppOrigin,
    popupProvingInFlight' = popupProvingInFlight,
    popupKeeperChecked' = popupKeeperChecked, popupFallbackDone' = popupFallbackDone,
    popupPrefetchWorkerReady' = popupPrefetchWorkerReady,
    popupPrefetchSent' = popupPrefetchSent, popupStartedSent' = popupStartedSent,
    nextPortId' = nextPortId, ports' = ports, swKeeper' = swKeeper,
    phaseHistory' = phaseHistory, proverGateOrigin' = proverGateOrigin,
    terminalDeliveryOrigin' = terminalDeliveryOrigin,
    appProveSentOrigins' = appProveSentOrigins,
    lastRetiredPreState' = noRetiredPreState,
    retiredDeliveryCount' = retiredDeliveryCount,
    popupSawProveRequest' = popupSawProveRequest,
    proverReturnAdmittedTriggered' = proverReturnAdmittedTriggered,
    proverProofPort' = proverProofPort,
    proverProofOps' = proverProofOps,
    credentialHandoffs' = credentialHandoffs, proverDeliveries' = proverDeliveries,
    outcomeHistory' = outcomeHistory, dupKeepTriggered' = dupKeepTriggered,
    keeperExpiredTriggered' = keeperExpiredTriggered,
    keeperPolicyMismatchTriggered' = keeperPolicyMismatchTriggered,
    refusalTerminatedTriggered' = refusalTerminatedTriggered,
    lostAtNavTriggered' = lostAtNavTriggered,
    navRefusedTriggered' = navRefusedTriggered,
    windowLossDetectedTriggered' = windowLossDetectedTriggered,
    activeDupAbortedTriggered' = activeDupAbortedTriggered,
    postTerminalDupIgnoredTriggered' = postTerminalDupIgnoredTriggered,
    decoderClosedTriggered' = decoderClosedTriggered,
    bridgeResultRejectedTriggered' = bridgeResultRejectedTriggered
  }

  // REQ-POPUP-CONT-05 (`connection.ts:1023-1028, 1043-1061`, `keeper.ts:247-262, 312-329`,
  // `connection.test.ts:2195-2211`): PortKeeper handoff failure drops return, closes
  // endpoint, and NEVER navigates to fallback!
  //   - `beforeTransfer == true` : failure before transfer (e.g., missing worker) ->
  //     source still owns port and emits `CtrlDocumentDeparted`.
  //   - `beforeTransfer == false`: failure after transfer (e.g., silent keeper ack timeout) ->
  //     port was already transferred so source departure is a no-op (no `CtrlDocumentDeparted`);
  //     closing the popup leaves the Application silently waiting on its selected carrier (`connection.ts:509-510`, `REQ-POPUP-DELIVER-05`) until local cancellation or a worker-sent departure!
  action proverUnisolatedKeepFail(beforeTransfer: bool): bool = all {
    popupDoc == DocProverUnisolated,
    popupPort != -1,
    not(popupPortStarted),
    val ch = ports.get(popupPort)
    all {
      ch.popupOpen,
      ports' = if (beforeTransfer)
        ports.put(popupPort, {
          ...sendFromPopup(ch, CtrlDocumentDeparted),
          popupOpen: false
        })
      else
        ports.put(popupPort, { ...ch, popupOpen: false }),
      popupDoc' = DocClosed,
      popupOrigin' = "",
      popupGen' = popupGen + 1,
      popupPort' = -1,
      popupPortStarted' = false,
      popupReturnKind' = RetNone,
      popupProverConsumedReturn' = true,
      popupEnded' = true,
      popupOps' = Map(),
      appOpenerHandleAlive' = false,
      popupClaimToken' = 0,
      nextClaimToken' = nextClaimToken,
      keeperClaimAudit' = clearJustRejected(keeperClaimAudit)
    },
    // unchanged
    appOrigin' = appOrigin, appPhase' = appPhase, appOutcome' = appOutcome,
    appConnClosed' = appConnClosed, appSettleCount' = appSettleCount,
    appActivePort' = appActivePort, appPendingPort' = appPendingPort,
    appPendingGraceExpired' = appPendingGraceExpired,
    appRetiredPorts' = appRetiredPorts,
    appPendingAuthNav' = appPendingAuthNav, appAuthDoneSeen' = appAuthDoneSeen,
    appProverFallbackSeen' = appProverFallbackSeen,
    appProvingObs' = appProvingObs,
    appProveSentCount' = appProveSentCount, nextAppSeq' = nextAppSeq,
    popupIsolated' = popupIsolated,
    popupAllowedAppOrigin' = popupAllowedAppOrigin,
    popupProvingInFlight' = popupProvingInFlight,
    popupKeeperChecked' = popupKeeperChecked, popupFallbackDone' = popupFallbackDone,
    popupPrefetchWorkerReady' = popupPrefetchWorkerReady,
    popupPrefetchSent' = popupPrefetchSent, popupStartedSent' = popupStartedSent,
    hsReq' = hsReq, nextPortId' = nextPortId, swKeeper' = swKeeper,
    phaseHistory' = phaseHistory, proverGateOrigin' = proverGateOrigin,
    terminalDeliveryOrigin' = terminalDeliveryOrigin,
    appProveSentOrigins' = appProveSentOrigins,
    lastRetiredPreState' = noRetiredPreState,
    retiredDeliveryCount' = retiredDeliveryCount,
    popupSawProveRequest' = popupSawProveRequest,
    proverReturnAdmittedTriggered' = proverReturnAdmittedTriggered,
    proverProofPort' = proverProofPort,
    proverProofOps' = proverProofOps,
    credentialHandoffs' = credentialHandoffs, proverDeliveries' = proverDeliveries,
    outcomeHistory' = outcomeHistory, dupKeepTriggered' = dupKeepTriggered,
    keeperExpiredTriggered' = keeperExpiredTriggered,
    keeperPolicyMismatchTriggered' = keeperPolicyMismatchTriggered,
    fallbackUnavailableTriggered' = fallbackUnavailableTriggered,
    refusalTerminatedTriggered' = refusalTerminatedTriggered,
    lostAtNavTriggered' = lostAtNavTriggered,
    navRefusedTriggered' = navRefusedTriggered,
    windowLossDetectedTriggered' = windowLossDetectedTriggered,
    activeDupAbortedTriggered' = activeDupAbortedTriggered,
    postTerminalDupIgnoredTriggered' = postTerminalDupIgnoredTriggered,
    decoderClosedTriggered' = decoderClosedTriggered,
    bridgeResultRejectedTriggered' = bridgeResultRejectedTriggered
  }

  // Unisolated Prover keeps its port under a fresh per-hop capability `tok`
  // (`REQ-POPUP-CONT-01`, `SP-POPUP-06`, `connection.ts:966-980`, `keeper.ts:39-46, 240-262`)
  // carried ONLY in the same-origin replacement document's transient fragment.
  action proverUnisolatedKeepAndLeave: bool = all {
    popupDoc == DocProverUnisolated,
    popupPort != -1,
    not(popupPortStarted),
    not(swKeeper.present),
    val ch = ports.get(popupPort)
    val tok = nextClaimToken
    all {
      ch.popupOpen,
      swKeeper' = {
        present: true,
        ownerOrigin: "ccdp",
        portId: popupPort,
        peerOrigin: ch.appOrigin,
        claimToken: tok,
        backlog: []
      },
      nextClaimToken' = nextClaimToken + 1,
      popupClaimToken' = tok,
      keeperClaimAudit' = clearJustRejected(keeperClaimAudit),
      popupDoc' = DocProverFallbackPending,
      popupOrigin' = "ccdp",
      popupGen' = popupGen + 1,
      popupPort' = -1,
      popupPortStarted' = false,
      popupIsolated' = false,
      popupKeeperChecked' = false
    },
    // unchanged
    appOrigin' = appOrigin, appPhase' = appPhase, appOutcome' = appOutcome,
    appConnClosed' = appConnClosed, appSettleCount' = appSettleCount,
    appActivePort' = appActivePort, appPendingPort' = appPendingPort,
    appPendingGraceExpired' = appPendingGraceExpired,
    appRetiredPorts' = appRetiredPorts, appOpenerHandleAlive' = appOpenerHandleAlive,
    appPendingAuthNav' = appPendingAuthNav, appAuthDoneSeen' = appAuthDoneSeen,
    appProverFallbackSeen' = appProverFallbackSeen,
    appProvingObs' = appProvingObs,
    appProveSentCount' = appProveSentCount, nextAppSeq' = nextAppSeq,
    popupReturnKind' = popupReturnKind,
    popupAllowedAppOrigin' = popupAllowedAppOrigin,
    popupProverConsumedReturn' = popupProverConsumedReturn,
    popupProvingInFlight' = popupProvingInFlight,
    popupEnded' = popupEnded, popupOps' = popupOps,
    popupFallbackDone' = popupFallbackDone,
    popupPrefetchWorkerReady' = popupPrefetchWorkerReady,
    popupPrefetchSent' = popupPrefetchSent, popupStartedSent' = popupStartedSent,
    hsReq' = hsReq, nextPortId' = nextPortId, ports' = ports,
    phaseHistory' = phaseHistory, proverGateOrigin' = proverGateOrigin,
    terminalDeliveryOrigin' = terminalDeliveryOrigin,
    appProveSentOrigins' = appProveSentOrigins,
    lastRetiredPreState' = noRetiredPreState,
    retiredDeliveryCount' = retiredDeliveryCount,
    popupSawProveRequest' = popupSawProveRequest,
    proverReturnAdmittedTriggered' = proverReturnAdmittedTriggered,
    proverProofPort' = proverProofPort,
    proverProofOps' = proverProofOps,
    credentialHandoffs' = credentialHandoffs, proverDeliveries' = proverDeliveries,
    outcomeHistory' = outcomeHistory, dupKeepTriggered' = dupKeepTriggered,
    keeperExpiredTriggered' = keeperExpiredTriggered,
    keeperPolicyMismatchTriggered' = keeperPolicyMismatchTriggered,
    fallbackUnavailableTriggered' = fallbackUnavailableTriggered,
    refusalTerminatedTriggered' = refusalTerminatedTriggered,
    lostAtNavTriggered' = lostAtNavTriggered,
    navRefusedTriggered' = navRefusedTriggered,
    windowLossDetectedTriggered' = windowLossDetectedTriggered,
    activeDupAbortedTriggered' = activeDupAbortedTriggered,
    postTerminalDupIgnoredTriggered' = postTerminalDupIgnoredTriggered,
    decoderClosedTriggered' = decoderClosedTriggered,
    bridgeResultRejectedTriggered' = bridgeResultRejectedTriggered
  }

  // Competing same-origin KEEP colliding on `(connectionId, claimToken)` (`worker.ts:125-134`)
  action competingDuplicateKeep: bool = all {
    swKeeper.present,
    ports.keys().contains(swKeeper.portId),
    val existing = ports.get(swKeeper.portId)
    val dupPid = nextPortId
    val dupPort = {
      ...sendFromPopup(emptyPort(dupPid, popupGen, "app", "ccdp"), CtrlDocumentDeparted),
      appOpen: false,
      popupOpen: false
    }
    all {
      swKeeper' = emptyKeeper,
      nextPortId' = dupPid + 1,
      ports' = ports
        .put(swKeeper.portId, {
          ...sendFromPopup(existing, CtrlDocumentDeparted),
          popupOpen: false
        })
        .put(dupPid, dupPort),
      dupKeepTriggered' = true
    },
    // unchanged
    appOrigin' = appOrigin, appPhase' = appPhase, appOutcome' = appOutcome,
    appConnClosed' = appConnClosed, appSettleCount' = appSettleCount,
    appActivePort' = appActivePort, appPendingPort' = appPendingPort,
    appPendingGraceExpired' = appPendingGraceExpired,
    appRetiredPorts' = appRetiredPorts, appOpenerHandleAlive' = appOpenerHandleAlive,
    appPendingAuthNav' = appPendingAuthNav, appAuthDoneSeen' = appAuthDoneSeen,
    appProverFallbackSeen' = appProverFallbackSeen,
    appProvingObs' = appProvingObs,
    appProveSentCount' = appProveSentCount, nextAppSeq' = nextAppSeq,
    popupDoc' = popupDoc, popupOrigin' = popupOrigin, popupGen' = popupGen,
    popupIsolated' = popupIsolated,
    popupPort' = popupPort, popupPortStarted' = popupPortStarted,
    popupReturnKind' = popupReturnKind,
    popupAllowedAppOrigin' = popupAllowedAppOrigin,
    popupProverConsumedReturn' = popupProverConsumedReturn,
    popupProvingInFlight' = popupProvingInFlight,
    popupEnded' = popupEnded, popupOps' = popupOps,
    popupKeeperChecked' = popupKeeperChecked, popupFallbackDone' = popupFallbackDone,
    popupPrefetchWorkerReady' = popupPrefetchWorkerReady,
    popupPrefetchSent' = popupPrefetchSent, popupStartedSent' = popupStartedSent,
    hsReq' = hsReq,
    phaseHistory' = phaseHistory, proverGateOrigin' = proverGateOrigin,
    terminalDeliveryOrigin' = terminalDeliveryOrigin,
    appProveSentOrigins' = appProveSentOrigins,
    lastRetiredPreState' = noRetiredPreState,
    retiredDeliveryCount' = retiredDeliveryCount,
    popupSawProveRequest' = popupSawProveRequest,
    proverReturnAdmittedTriggered' = proverReturnAdmittedTriggered,
    proverProofPort' = proverProofPort,
    proverProofOps' = proverProofOps,
    credentialHandoffs' = credentialHandoffs, proverDeliveries' = proverDeliveries,
    outcomeHistory' = outcomeHistory,
    keeperExpiredTriggered' = keeperExpiredTriggered,
    keeperPolicyMismatchTriggered' = keeperPolicyMismatchTriggered,
    fallbackUnavailableTriggered' = fallbackUnavailableTriggered,
    refusalTerminatedTriggered' = refusalTerminatedTriggered,
    lostAtNavTriggered' = lostAtNavTriggered,
    navRefusedTriggered' = navRefusedTriggered,
    windowLossDetectedTriggered' = windowLossDetectedTriggered,
    activeDupAbortedTriggered' = activeDupAbortedTriggered,
    postTerminalDupIgnoredTriggered' = postTerminalDupIgnoredTriggered,
    decoderClosedTriggered' = decoderClosedTriggered,
    bridgeResultRejectedTriggered' = bridgeResultRejectedTriggered,
    nextClaimToken' = nextClaimToken,
    popupClaimToken' = popupClaimToken,
    keeperClaimAudit' = clearJustRejected(keeperClaimAudit)
  }

  // PortKeeper claim deadline expires (`worker.ts:165-168`, `REQ-POPUP-CONT-01/03`)
  action swKeeperExpire: bool = all {
    swKeeper.present,
    ports.keys().contains(swKeeper.portId),
    val existing = ports.get(swKeeper.portId)
    all {
      swKeeper' = emptyKeeper,
      ports' = ports.put(swKeeper.portId, { ...existing, popupOpen: false }),
      keeperExpiredTriggered' = true
    },
    // unchanged
    appOrigin' = appOrigin, appPhase' = appPhase, appOutcome' = appOutcome,
    appConnClosed' = appConnClosed, appSettleCount' = appSettleCount,
    appActivePort' = appActivePort, appPendingPort' = appPendingPort,
    appPendingGraceExpired' = appPendingGraceExpired,
    appRetiredPorts' = appRetiredPorts, appOpenerHandleAlive' = appOpenerHandleAlive,
    appPendingAuthNav' = appPendingAuthNav, appAuthDoneSeen' = appAuthDoneSeen,
    appProverFallbackSeen' = appProverFallbackSeen,
    appProvingObs' = appProvingObs,
    appProveSentCount' = appProveSentCount, nextAppSeq' = nextAppSeq,
    popupDoc' = popupDoc, popupOrigin' = popupOrigin, popupGen' = popupGen,
    popupIsolated' = popupIsolated,
    popupPort' = popupPort, popupPortStarted' = popupPortStarted,
    popupReturnKind' = popupReturnKind,
    popupAllowedAppOrigin' = popupAllowedAppOrigin,
    popupProverConsumedReturn' = popupProverConsumedReturn,
    popupProvingInFlight' = popupProvingInFlight,
    popupEnded' = popupEnded, popupOps' = popupOps,
    popupKeeperChecked' = popupKeeperChecked, popupFallbackDone' = popupFallbackDone,
    popupPrefetchWorkerReady' = popupPrefetchWorkerReady,
    popupPrefetchSent' = popupPrefetchSent, popupStartedSent' = popupStartedSent,
    hsReq' = hsReq, nextPortId' = nextPortId,
    phaseHistory' = phaseHistory, proverGateOrigin' = proverGateOrigin,
    terminalDeliveryOrigin' = terminalDeliveryOrigin,
    appProveSentOrigins' = appProveSentOrigins,
    lastRetiredPreState' = noRetiredPreState,
    retiredDeliveryCount' = retiredDeliveryCount,
    popupSawProveRequest' = popupSawProveRequest,
    proverReturnAdmittedTriggered' = proverReturnAdmittedTriggered,
    proverProofPort' = proverProofPort,
    proverProofOps' = proverProofOps,
    credentialHandoffs' = credentialHandoffs, proverDeliveries' = proverDeliveries,
    outcomeHistory' = outcomeHistory, dupKeepTriggered' = dupKeepTriggered,
    keeperPolicyMismatchTriggered' = keeperPolicyMismatchTriggered,
    fallbackUnavailableTriggered' = fallbackUnavailableTriggered,
    refusalTerminatedTriggered' = refusalTerminatedTriggered,
    lostAtNavTriggered' = lostAtNavTriggered,
    navRefusedTriggered' = navRefusedTriggered,
    windowLossDetectedTriggered' = windowLossDetectedTriggered,
    activeDupAbortedTriggered' = activeDupAbortedTriggered,
    postTerminalDupIgnoredTriggered' = postTerminalDupIgnoredTriggered,
    decoderClosedTriggered' = decoderClosedTriggered,
    bridgeResultRejectedTriggered' = bridgeResultRejectedTriggered,
    nextClaimToken' = nextClaimToken,
    popupClaimToken' = popupClaimToken,
    keeperClaimAudit' = clearJustRejected(keeperClaimAudit)
  }

  // Destination document loads with a different allowlist policy (`connection.test.ts:2856-2882`)
  action proverReloadWithDifferentPolicy: bool = all {
    popupDoc == DocProverIsolated,
    popupPort == -1,
    swKeeper.present,
    popupAllowedAppOrigin == "app",
    popupAllowedAppOrigin' = "other_app",
    popupGen' = popupGen + 1,
    // unchanged
    appOrigin' = appOrigin, appPhase' = appPhase, appOutcome' = appOutcome,
    appConnClosed' = appConnClosed, appSettleCount' = appSettleCount,
    appActivePort' = appActivePort, appPendingPort' = appPendingPort,
    appPendingGraceExpired' = appPendingGraceExpired,
    appRetiredPorts' = appRetiredPorts, appOpenerHandleAlive' = appOpenerHandleAlive,
    appPendingAuthNav' = appPendingAuthNav, appAuthDoneSeen' = appAuthDoneSeen,
    appProverFallbackSeen' = appProverFallbackSeen,
    appProvingObs' = appProvingObs,
    appProveSentCount' = appProveSentCount, nextAppSeq' = nextAppSeq,
    popupDoc' = popupDoc, popupOrigin' = popupOrigin, popupIsolated' = popupIsolated,
    popupPort' = popupPort, popupPortStarted' = popupPortStarted,
    popupReturnKind' = popupReturnKind,
    popupProverConsumedReturn' = popupProverConsumedReturn,
    popupProvingInFlight' = popupProvingInFlight,
    popupEnded' = popupEnded, popupOps' = popupOps,
    popupKeeperChecked' = popupKeeperChecked, popupFallbackDone' = popupFallbackDone,
    popupPrefetchWorkerReady' = popupPrefetchWorkerReady,
    popupPrefetchSent' = popupPrefetchSent, popupStartedSent' = popupStartedSent,
    hsReq' = hsReq, nextPortId' = nextPortId, ports' = ports, swKeeper' = swKeeper,
    phaseHistory' = phaseHistory, proverGateOrigin' = proverGateOrigin,
    terminalDeliveryOrigin' = terminalDeliveryOrigin,
    appProveSentOrigins' = appProveSentOrigins,
    lastRetiredPreState' = noRetiredPreState,
    retiredDeliveryCount' = retiredDeliveryCount,
    popupSawProveRequest' = popupSawProveRequest,
    proverReturnAdmittedTriggered' = proverReturnAdmittedTriggered,
    proverProofPort' = proverProofPort,
    proverProofOps' = proverProofOps,
    credentialHandoffs' = credentialHandoffs, proverDeliveries' = proverDeliveries,
    outcomeHistory' = outcomeHistory, dupKeepTriggered' = dupKeepTriggered,
    keeperExpiredTriggered' = keeperExpiredTriggered,
    keeperPolicyMismatchTriggered' = keeperPolicyMismatchTriggered,
    fallbackUnavailableTriggered' = fallbackUnavailableTriggered,
    refusalTerminatedTriggered' = refusalTerminatedTriggered,
    lostAtNavTriggered' = lostAtNavTriggered,
    navRefusedTriggered' = navRefusedTriggered,
    windowLossDetectedTriggered' = windowLossDetectedTriggered,
    activeDupAbortedTriggered' = activeDupAbortedTriggered,
    postTerminalDupIgnoredTriggered' = postTerminalDupIgnoredTriggered,
    decoderClosedTriggered' = decoderClosedTriggered,
    bridgeResultRejectedTriggered' = bridgeResultRejectedTriggered,
    nextClaimToken' = nextClaimToken,
    popupClaimToken' = popupClaimToken,
    keeperClaimAudit' = clearJustRejected(keeperClaimAudit)
  }

  // `/prover/fallback` loads (`connection.ts:865-874`, `REQ-DIST-03`, `REQ-POPUP-CONT-01`):
  // receives the replacement document's transient `popupClaimToken`.
  action proverFallbackLoad(becameIsolated: bool): bool = all {
    popupDoc == DocProverFallbackPending,
    nextClaimToken' = nextClaimToken,
    if (becameIsolated) all {
      popupDoc' = DocProverIsolated,
      popupOrigin' = "ccdp",
      popupGen' = popupGen + 1,
      popupIsolated' = true,
      popupFallbackDone' = true,
      appOpenerHandleAlive' = false,
      popupKeeperChecked' = false,
      popupClaimToken' = popupClaimToken,
      popupReturnKind' = popupReturnKind,
      popupProverConsumedReturn' = popupProverConsumedReturn,
      popupStartedSent' = false,
      popupSawProveRequest' = false,
      popupEnded' = false,
      popupOps' = Map(),
      swKeeper' = swKeeper,
      keeperClaimAudit' = clearJustRejected(keeperClaimAudit),
      ports' = ports
    } else all {
      val canClaim = swKeeper.present and popupClaimToken > 0 and swKeeper.claimToken == popupClaimToken and ports.keys().contains(swKeeper.portId)
      all {
        popupDoc' = DocClosed,
        popupOrigin' = "",
        popupGen' = popupGen + 1,
        popupIsolated' = false,
        popupFallbackDone' = true,
        appOpenerHandleAlive' = false,
        popupKeeperChecked' = true,
        popupClaimToken' = 0,
        popupReturnKind' = RetNone,
        popupProverConsumedReturn' = true,
        popupStartedSent' = popupStartedSent,
        popupSawProveRequest' = false,
        popupEnded' = true,
        popupOps' = Map(),
        swKeeper' = if (canClaim) emptyKeeper else swKeeper,
        keeperClaimAudit' = if (canClaim) {
          ...clearJustRejected(keeperClaimAudit),
          claims: keeperClaimAudit.claims.append({
            keptToken: swKeeper.claimToken,
            presentedToken: popupClaimToken,
            isReplacementDoc: true
          })
        } else clearJustRejected(keeperClaimAudit),
        ports' = if (canClaim)
          val kch = ports.get(swKeeper.portId)
          ports.put(swKeeper.portId, {
            ...sendFromPopup(kch, CtrlDocumentDeparted),
            popupOpen: false
          })
        else
          ports
      }
    },
    // unchanged
    appOrigin' = appOrigin, appPhase' = appPhase, appOutcome' = appOutcome,
    appConnClosed' = appConnClosed, appSettleCount' = appSettleCount,
    appActivePort' = appActivePort, appPendingPort' = appPendingPort,
    appPendingGraceExpired' = appPendingGraceExpired,
    appRetiredPorts' = appRetiredPorts,
    appPendingAuthNav' = appPendingAuthNav, appAuthDoneSeen' = appAuthDoneSeen,
    appProverFallbackSeen' = appProverFallbackSeen,
    appProvingObs' = appProvingObs,
    appProveSentCount' = appProveSentCount, nextAppSeq' = nextAppSeq,
    popupPort' = -1, popupPortStarted' = false,
    popupAllowedAppOrigin' = popupAllowedAppOrigin,
    popupProvingInFlight' = popupProvingInFlight,
    popupPrefetchWorkerReady' = popupPrefetchWorkerReady,
    popupPrefetchSent' = popupPrefetchSent,
    hsReq' = hsReq, nextPortId' = nextPortId,
    phaseHistory' = phaseHistory, proverGateOrigin' = proverGateOrigin,
    terminalDeliveryOrigin' = terminalDeliveryOrigin,
    appProveSentOrigins' = appProveSentOrigins,
    lastRetiredPreState' = noRetiredPreState,
    retiredDeliveryCount' = retiredDeliveryCount,
    proverReturnAdmittedTriggered' = proverReturnAdmittedTriggered,
    proverProofPort' = proverProofPort,
    proverProofOps' = proverProofOps,
    credentialHandoffs' = credentialHandoffs, proverDeliveries' = proverDeliveries,
    outcomeHistory' = outcomeHistory, dupKeepTriggered' = dupKeepTriggered,
    keeperExpiredTriggered' = keeperExpiredTriggered,
    keeperPolicyMismatchTriggered' = keeperPolicyMismatchTriggered,
    fallbackUnavailableTriggered' = fallbackUnavailableTriggered,
    refusalTerminatedTriggered' = refusalTerminatedTriggered,
    lostAtNavTriggered' = lostAtNavTriggered,
    navRefusedTriggered' = navRefusedTriggered,
    windowLossDetectedTriggered' = windowLossDetectedTriggered,
    activeDupAbortedTriggered' = activeDupAbortedTriggered,
    postTerminalDupIgnoredTriggered' = postTerminalDupIgnoredTriggered,
    decoderClosedTriggered' = decoderClosedTriggered,
    bridgeResultRejectedTriggered' = bridgeResultRejectedTriggered
  }

  // Isolated Prover claims held port (`connection.ts:308-317`, `prover.ts:110-130`):
  // starts the claimed port WITHOUT emitting `prover.started` yet so queued inbound
  // requests can exercise the before-ready window (`proverEmitStarted` emits notices next!).
  action proverIsolatedClaimFromKeeper: bool = all {
    popupDoc == DocProverIsolated,
    popupIsolated,
    popupPort == -1,
    popupClaimToken > 0,
    swKeeper.present,
    swKeeper.ownerOrigin == "ccdp",
    swKeeper.claimToken == popupClaimToken,
    val pid = swKeeper.portId
    val ch = ports.get(pid)
    val recheckOk = (swKeeper.peerOrigin == popupAllowedAppOrigin) and (popupAllowedAppOrigin != "")
    all {
      swKeeper' = emptyKeeper,
      popupKeeperChecked' = true,
      popupClaimToken' = 0,
      nextClaimToken' = nextClaimToken,
      keeperClaimAudit' = {
        ...clearJustRejected(keeperClaimAudit),
        claims: keeperClaimAudit.claims.append({
          keptToken: swKeeper.claimToken,
          presentedToken: popupClaimToken,
          isReplacementDoc: true
        })
      },
      if (recheckOk and ch.popupOpen) all {
        popupDoc' = popupDoc,
        popupOrigin' = popupOrigin,
        popupGen' = popupGen,
        popupPort' = pid,
        popupPortStarted' = true,
        popupStartedSent' = false,
        popupReturnKind' = popupReturnKind,
        popupProverConsumedReturn' = popupProverConsumedReturn,
        popupEnded' = popupEnded,
        popupOps' = popupOps,
        keeperPolicyMismatchTriggered' = keeperPolicyMismatchTriggered,
        ports' = ports.put(pid, {
          ...ch,
          appToPopup: swKeeper.backlog.concat(ch.appToPopup)
        })
      } else all {
        popupDoc' = DocClosed,
        popupOrigin' = "",
        popupGen' = popupGen + 1,
        popupPort' = -1,
        popupPortStarted' = false,
        popupStartedSent' = popupStartedSent,
        popupReturnKind' = RetNone,
        popupProverConsumedReturn' = true,
        popupEnded' = true,
        popupOps' = Map(),
        keeperPolicyMismatchTriggered' = true,
        ports' = ports.put(pid, {
          ...sendFromPopup(ch, CtrlDocumentDeparted),
          popupOpen: false
        })
      }
    },
    // unchanged
    appOrigin' = appOrigin, appPhase' = appPhase, appOutcome' = appOutcome,
    appConnClosed' = appConnClosed, appSettleCount' = appSettleCount,
    appActivePort' = appActivePort, appPendingPort' = appPendingPort,
    appPendingGraceExpired' = appPendingGraceExpired,
    appRetiredPorts' = appRetiredPorts, appOpenerHandleAlive' = appOpenerHandleAlive,
    appPendingAuthNav' = appPendingAuthNav, appAuthDoneSeen' = appAuthDoneSeen,
    appProverFallbackSeen' = appProverFallbackSeen,
    appProvingObs' = appProvingObs,
    appProveSentCount' = appProveSentCount, nextAppSeq' = nextAppSeq,
    popupIsolated' = popupIsolated,
    popupAllowedAppOrigin' = popupAllowedAppOrigin,
    popupProvingInFlight' = popupProvingInFlight,
    popupFallbackDone' = popupFallbackDone,
    popupPrefetchWorkerReady' = popupPrefetchWorkerReady,
    popupPrefetchSent' = popupPrefetchSent,
    hsReq' = hsReq, nextPortId' = nextPortId,
    phaseHistory' = phaseHistory, proverGateOrigin' = proverGateOrigin,
    terminalDeliveryOrigin' = terminalDeliveryOrigin,
    appProveSentOrigins' = appProveSentOrigins,
    lastRetiredPreState' = noRetiredPreState,
    retiredDeliveryCount' = retiredDeliveryCount,
    popupSawProveRequest' = popupSawProveRequest,
    proverReturnAdmittedTriggered' = proverReturnAdmittedTriggered,
    proverProofPort' = proverProofPort,
    proverProofOps' = proverProofOps,
    credentialHandoffs' = credentialHandoffs, proverDeliveries' = proverDeliveries,
    outcomeHistory' = outcomeHistory, dupKeepTriggered' = dupKeepTriggered,
    keeperExpiredTriggered' = keeperExpiredTriggered,
    fallbackUnavailableTriggered' = fallbackUnavailableTriggered,
    refusalTerminatedTriggered' = refusalTerminatedTriggered,
    lostAtNavTriggered' = lostAtNavTriggered,
    navRefusedTriggered' = navRefusedTriggered,
    windowLossDetectedTriggered' = windowLossDetectedTriggered,
    activeDupAbortedTriggered' = activeDupAbortedTriggered,
    postTerminalDupIgnoredTriggered' = postTerminalDupIgnoredTriggered,
    decoderClosedTriggered' = decoderClosedTriggered,
    bridgeResultRejectedTriggered' = bridgeResultRejectedTriggered
  }

  // Active rogue same-origin `'ccdp'` tab attempting `PortKeeper.claim` with no
  // capability (`0`) or a wrong capability (`presentedTok != swKeeper.claimToken`,
  // `REQ-POPUP-CONT-01`, `SP-POPUP-06`, `worker.ts:116-188`): the worker MUST
  // return empty without mutating or deleting `swKeeper`, leaving the kept port
  // open and intact for the genuine replacement document.
  action rogueSameOriginClaimWithoutCapability(presentedTok: int): bool = all {
    swKeeper.present,
    swKeeper.ownerOrigin == "ccdp",
    swKeeper.claimToken > 0,
    ports.keys().contains(swKeeper.portId),
    presentedTok != swKeeper.claimToken,
    keeperClaimAudit.lastRejectedToken != swKeeper.claimToken,
    keeperClaimAudit' = {
      ...keeperClaimAudit,
      lastRejectedToken: swKeeper.claimToken,
      rejectedCount: keeperClaimAudit.rejectedCount + 1,
      justRejected: true,
      preKeeper: swKeeper,
      prePortOpen: ports.get(swKeeper.portId).popupOpen
    },
    // unchanged (entry & kept port remain completely intact)
    appOrigin' = appOrigin, appPhase' = appPhase, appOutcome' = appOutcome,
    appConnClosed' = appConnClosed, appSettleCount' = appSettleCount,
    appActivePort' = appActivePort, appPendingPort' = appPendingPort,
    appPendingGraceExpired' = appPendingGraceExpired,
    appRetiredPorts' = appRetiredPorts, appOpenerHandleAlive' = appOpenerHandleAlive,
    appPendingAuthNav' = appPendingAuthNav, appAuthDoneSeen' = appAuthDoneSeen,
    appProverFallbackSeen' = appProverFallbackSeen,
    appProvingObs' = appProvingObs,
    appProveSentCount' = appProveSentCount, nextAppSeq' = nextAppSeq,
    popupDoc' = popupDoc, popupOrigin' = popupOrigin, popupGen' = popupGen,
    popupIsolated' = popupIsolated,
    popupPort' = popupPort, popupPortStarted' = popupPortStarted,
    popupReturnKind' = popupReturnKind,
    popupAllowedAppOrigin' = popupAllowedAppOrigin,
    popupProverConsumedReturn' = popupProverConsumedReturn,
    popupProvingInFlight' = popupProvingInFlight,
    popupEnded' = popupEnded, popupOps' = popupOps,
    popupKeeperChecked' = popupKeeperChecked, popupFallbackDone' = popupFallbackDone,
    popupPrefetchWorkerReady' = popupPrefetchWorkerReady,
    popupPrefetchSent' = popupPrefetchSent, popupStartedSent' = popupStartedSent,
    hsReq' = hsReq, nextPortId' = nextPortId, nextClaimToken' = nextClaimToken,
    popupClaimToken' = popupClaimToken, ports' = ports, swKeeper' = swKeeper,
    phaseHistory' = phaseHistory, proverGateOrigin' = proverGateOrigin,
    terminalDeliveryOrigin' = terminalDeliveryOrigin,
    appProveSentOrigins' = appProveSentOrigins,
    lastRetiredPreState' = noRetiredPreState,
    retiredDeliveryCount' = retiredDeliveryCount,
    popupSawProveRequest' = popupSawProveRequest,
    proverReturnAdmittedTriggered' = proverReturnAdmittedTriggered,
    proverProofPort' = proverProofPort,
    proverProofOps' = proverProofOps,
    credentialHandoffs' = credentialHandoffs, proverDeliveries' = proverDeliveries,
    outcomeHistory' = outcomeHistory, dupKeepTriggered' = dupKeepTriggered,
    keeperExpiredTriggered' = keeperExpiredTriggered,
    keeperPolicyMismatchTriggered' = keeperPolicyMismatchTriggered,
    fallbackUnavailableTriggered' = fallbackUnavailableTriggered,
    refusalTerminatedTriggered' = refusalTerminatedTriggered,
    lostAtNavTriggered' = lostAtNavTriggered,
    navRefusedTriggered' = navRefusedTriggered,
    windowLossDetectedTriggered' = windowLossDetectedTriggered,
    activeDupAbortedTriggered' = activeDupAbortedTriggered,
    postTerminalDupIgnoredTriggered' = postTerminalDupIgnoredTriggered,
    decoderClosedTriggered' = decoderClosedTriggered,
    bridgeResultRejectedTriggered' = bridgeResultRejectedTriggered
  }

  // Isolated Prover readiness emission (`prover.ts:118-130`) on BOTH DIP and
  // claimed-fallback paths (emitting retrospective `MsgProverFallback` first if fallback).
  action proverEmitStarted: bool = all {
    popupDoc == DocProverIsolated,
    popupIsolated,
    not(popupStartedSent),
    not(popupEnded),
    popupPort != -1,
    popupPortStarted,
    val ch = ports.get(popupPort)
    val notices = if (popupFallbackDone)
      [MsgProverFallback, MsgProverStarted]
    else
      [MsgProverStarted]
    all {
      ch.popupOpen,
      ch.handshakeAcked,
      popupStartedSent' = true,
      ports' = ports.put(popupPort, sendFromPopupList(ch, notices))
    },
    // unchanged
    appOrigin' = appOrigin, appPhase' = appPhase, appOutcome' = appOutcome,
    appConnClosed' = appConnClosed, appSettleCount' = appSettleCount,
    appActivePort' = appActivePort, appPendingPort' = appPendingPort,
    appPendingGraceExpired' = appPendingGraceExpired,
    appRetiredPorts' = appRetiredPorts, appOpenerHandleAlive' = appOpenerHandleAlive,
    appPendingAuthNav' = appPendingAuthNav, appAuthDoneSeen' = appAuthDoneSeen,
    appProverFallbackSeen' = appProverFallbackSeen,
    appProvingObs' = appProvingObs,
    appProveSentCount' = appProveSentCount, nextAppSeq' = nextAppSeq,
    popupDoc' = popupDoc, popupOrigin' = popupOrigin, popupGen' = popupGen,
    popupIsolated' = popupIsolated,
    popupPort' = popupPort, popupPortStarted' = popupPortStarted,
    popupReturnKind' = popupReturnKind,
    popupAllowedAppOrigin' = popupAllowedAppOrigin,
    popupProverConsumedReturn' = popupProverConsumedReturn,
    popupProvingInFlight' = popupProvingInFlight,
    popupEnded' = popupEnded, popupOps' = popupOps,
    popupKeeperChecked' = popupKeeperChecked, popupFallbackDone' = popupFallbackDone,
    popupPrefetchWorkerReady' = popupPrefetchWorkerReady,
    popupPrefetchSent' = popupPrefetchSent,
    hsReq' = hsReq, nextPortId' = nextPortId, swKeeper' = swKeeper,
    phaseHistory' = phaseHistory, proverGateOrigin' = proverGateOrigin,
    terminalDeliveryOrigin' = terminalDeliveryOrigin,
    appProveSentOrigins' = appProveSentOrigins,
    lastRetiredPreState' = noRetiredPreState,
    retiredDeliveryCount' = retiredDeliveryCount,
    popupSawProveRequest' = popupSawProveRequest,
    proverReturnAdmittedTriggered' = proverReturnAdmittedTriggered,
    proverProofPort' = proverProofPort,
    proverProofOps' = proverProofOps,
    credentialHandoffs' = credentialHandoffs, proverDeliveries' = proverDeliveries,
    outcomeHistory' = outcomeHistory, dupKeepTriggered' = dupKeepTriggered,
    keeperExpiredTriggered' = keeperExpiredTriggered,
    keeperPolicyMismatchTriggered' = keeperPolicyMismatchTriggered,
    fallbackUnavailableTriggered' = fallbackUnavailableTriggered,
    refusalTerminatedTriggered' = refusalTerminatedTriggered,
    lostAtNavTriggered' = lostAtNavTriggered,
    navRefusedTriggered' = navRefusedTriggered,
    windowLossDetectedTriggered' = windowLossDetectedTriggered,
    activeDupAbortedTriggered' = activeDupAbortedTriggered,
    postTerminalDupIgnoredTriggered' = postTerminalDupIgnoredTriggered,
    decoderClosedTriggered' = decoderClosedTriggered,
    bridgeResultRejectedTriggered' = bridgeResultRejectedTriggered,
    nextClaimToken' = nextClaimToken,
    popupClaimToken' = popupClaimToken,
    keeperClaimAudit' = clearJustRejected(keeperClaimAudit)
  }

  // Honest Prover technical failure before `prover.started` (`prover.ts:107-114, 130-132`)
  action proverFailBeforeStarted(closeAccepted: bool): bool = all {
    popupDoc == DocProverIsolated,
    popupIsolated,
    not(popupStartedSent),
    not(popupEnded),
    popupPort != -1,
    popupPortStarted,
    val ch = ports.get(popupPort)
    all {
      ch.popupOpen,
      ch.handshakeAcked,
      popupReturnKind' = RetNone,
      popupProverConsumedReturn' = true,
      popupEnded' = true,
      popupOps' = Map(),
      popupDoc' = if (closeAccepted) DocClosed else popupDoc,
      popupOrigin' = if (closeAccepted) "" else popupOrigin,
      popupGen' = if (closeAccepted) popupGen + 1 else popupGen,
      popupPort' = if (closeAccepted) -1 else popupPort,
      popupPortStarted' = if (closeAccepted) false else popupPortStarted,
      appOpenerHandleAlive' = if (closeAccepted) false else appOpenerHandleAlive,
      ports' = ports.put(popupPort, if (closeAccepted)
        { ...sendFromPopupList(ch, [MsgCeremonyFailed, CtrlDocumentDeparted]), popupOpen: false }
      else
        sendFromPopup(ch, MsgCeremonyFailed))
    },
    // unchanged
    appOrigin' = appOrigin, appPhase' = appPhase, appOutcome' = appOutcome,
    appConnClosed' = appConnClosed, appSettleCount' = appSettleCount,
    appActivePort' = appActivePort, appPendingPort' = appPendingPort,
    appPendingGraceExpired' = appPendingGraceExpired,
    appRetiredPorts' = appRetiredPorts,
    appPendingAuthNav' = appPendingAuthNav, appAuthDoneSeen' = appAuthDoneSeen,
    appProverFallbackSeen' = appProverFallbackSeen,
    appProvingObs' = appProvingObs,
    appProveSentCount' = appProveSentCount, nextAppSeq' = nextAppSeq,
    popupIsolated' = popupIsolated,
    popupAllowedAppOrigin' = popupAllowedAppOrigin,
    popupProvingInFlight' = popupProvingInFlight,
    popupKeeperChecked' = popupKeeperChecked, popupFallbackDone' = popupFallbackDone,
    popupPrefetchWorkerReady' = popupPrefetchWorkerReady,
    popupPrefetchSent' = popupPrefetchSent, popupStartedSent' = popupStartedSent,
    hsReq' = hsReq, nextPortId' = nextPortId, swKeeper' = swKeeper,
    phaseHistory' = phaseHistory, proverGateOrigin' = proverGateOrigin,
    terminalDeliveryOrigin' = terminalDeliveryOrigin,
    appProveSentOrigins' = appProveSentOrigins,
    lastRetiredPreState' = noRetiredPreState,
    retiredDeliveryCount' = retiredDeliveryCount,
    popupSawProveRequest' = popupSawProveRequest,
    proverReturnAdmittedTriggered' = proverReturnAdmittedTriggered,
    proverProofPort' = proverProofPort,
    proverProofOps' = proverProofOps,
    credentialHandoffs' = credentialHandoffs, proverDeliveries' = proverDeliveries,
    outcomeHistory' = outcomeHistory, dupKeepTriggered' = dupKeepTriggered,
    keeperExpiredTriggered' = keeperExpiredTriggered,
    keeperPolicyMismatchTriggered' = keeperPolicyMismatchTriggered,
    fallbackUnavailableTriggered' = fallbackUnavailableTriggered,
    refusalTerminatedTriggered' = refusalTerminatedTriggered,
    lostAtNavTriggered' = lostAtNavTriggered,
    navRefusedTriggered' = navRefusedTriggered,
    windowLossDetectedTriggered' = windowLossDetectedTriggered,
    activeDupAbortedTriggered' = activeDupAbortedTriggered,
    postTerminalDupIgnoredTriggered' = postTerminalDupIgnoredTriggered,
    decoderClosedTriggered' = decoderClosedTriggered,
    bridgeResultRejectedTriggered' = bridgeResultRejectedTriggered,
    nextClaimToken' = nextClaimToken,
    popupClaimToken' = popupClaimToken,
    keeperClaimAudit' = clearJustRejected(keeperClaimAudit)
  }

  // --- Unified Application Receive Dispatcher (`connection.ts:301-353`,
  //     `ceremony.ts:226-272`, `sequence.ts:37-118`) -------------------------
  // Checks:
  //   1. Non-active / retired carriers -> completely inert (audited on ALL fields
  //      including `appConnClosed` and `appPendingPort`!).
  //   2. Transport-layer frames (`CtrlDocumentDeparted`, `MsgMalformed`) ->
  //      validated BEFORE ceremony settlement (`connection.ts:328-353, 553-556`)!
  //   3. Post-settlement valid CCDP messages -> ignored cleanly without closing transport.
  //   4. Unsettled valid CCDP messages -> `sequence.ts:37-118` + `REQ-CCDP-05`
  //      (sequencing violations fail ONLY the ceremony, keeping transport open!).
  action appReceive: bool = {
    nondet pid = oneOf(ports.keys())
    val ch = ports.get(pid)
    all {
      appOrigin == "app",
      ch.popupToApp.length() > 0,
      ch.popupToApp[0] != CtrlAck and ch.popupToApp[0] != CtrlRefuse,
      val msg = ch.popupToApp[0]
      val rest = ch.popupToApp.slice(1, ch.popupToApp.length())
      val isActive = (pid == appActivePort and not(appConnClosed))
      val isRetired = pid.in(appRetiredPorts)
      val didSettleNow = (appOutcome == OutcomeNone)
      val closedRetiredSet = appRetiredPorts
        .union(Set(pid))
        .union(if (appPendingPort != -1) Set(appPendingPort) else Set())
      val activeCcdpRx = match msg {
        | MsgPrefetchDone =>
            if (appPhase == PhasePrefetch and ch.popupOrigin == "ccdp")
              {
                phase: PhaseAuth, outcome: OutcomeNone, closeConn: false,
                active: appActivePort, pending: appPendingPort, graceExp: appPendingGraceExpired,
                retired: appRetiredPorts, settle: appSettleCount, authNav: true,
                authSeen: appAuthDoneSeen, fbSeen: appProverFallbackSeen, obs: appProvingObs,
                prove: appProveSentCount, sendProve: false,
                gateOrig: proverGateOrigin, termOrig: terminalDeliveryOrigin,
                appendPhase: true, appendOutcome: false, closeAppPort: false, closePendingPort: false,
                decClosed: decoderClosedTriggered, brRej: bridgeResultRejectedTriggered
              }
            else
              {
                phase: PhaseTerminal, outcome: OutcomeFailed, closeConn: false,
                active: appActivePort, pending: appPendingPort, graceExp: appPendingGraceExpired,
                retired: appRetiredPorts, settle: appSettleCount + 1, authNav: false,
                authSeen: appAuthDoneSeen, fbSeen: appProverFallbackSeen, obs: appProvingObs,
                prove: appProveSentCount, sendProve: false,
                gateOrig: proverGateOrigin, termOrig: terminalDeliveryOrigin,
                appendPhase: true, appendOutcome: true, closeAppPort: false, closePendingPort: false,
                decClosed: decoderClosedTriggered, brRej: bridgeResultRejectedTriggered
              }
        | MsgAuthDone =>
            if (appPhase == PhaseAuth and ch.popupOrigin == "bridge" and not(appAuthDoneSeen))
              {
                phase: PhaseAuth, outcome: OutcomeNone, closeConn: false,
                active: -1, pending: appPendingPort, graceExp: appPendingGraceExpired,
                retired: appRetiredPorts.union(Set(pid)), settle: appSettleCount, authNav: false,
                authSeen: true, fbSeen: appProverFallbackSeen, obs: appProvingObs,
                prove: appProveSentCount, sendProve: false,
                gateOrig: proverGateOrigin, termOrig: terminalDeliveryOrigin,
                appendPhase: true, appendOutcome: false, closeAppPort: true, closePendingPort: false,
                decClosed: decoderClosedTriggered, brRej: bridgeResultRejectedTriggered
              }
            else
              {
                phase: PhaseTerminal, outcome: OutcomeFailed, closeConn: false,
                active: appActivePort, pending: appPendingPort, graceExp: appPendingGraceExpired,
                retired: appRetiredPorts, settle: appSettleCount + 1, authNav: false,
                authSeen: appAuthDoneSeen, fbSeen: appProverFallbackSeen, obs: appProvingObs,
                prove: appProveSentCount, sendProve: false,
                gateOrig: proverGateOrigin, termOrig: terminalDeliveryOrigin,
                appendPhase: true, appendOutcome: true, closeAppPort: false, closePendingPort: false,
                decClosed: decoderClosedTriggered, brRej: bridgeResultRejectedTriggered
              }
        | MsgProverFallback =>
            if (appPhase == PhaseAuth and ch.popupOrigin == "ccdp" and not(appProverFallbackSeen))
              {
                phase: PhaseAuth, outcome: OutcomeNone, closeConn: false,
                active: appActivePort, pending: appPendingPort, graceExp: appPendingGraceExpired,
                retired: appRetiredPorts, settle: appSettleCount, authNav: false,
                authSeen: appAuthDoneSeen, fbSeen: true, obs: appProvingObs,
                prove: appProveSentCount, sendProve: false,
                gateOrig: proverGateOrigin, termOrig: terminalDeliveryOrigin,
                appendPhase: true, appendOutcome: false, closeAppPort: false, closePendingPort: false,
                decClosed: decoderClosedTriggered, brRej: bridgeResultRejectedTriggered
              }
            else
              {
                phase: PhaseTerminal, outcome: OutcomeFailed, closeConn: false,
                active: appActivePort, pending: appPendingPort, graceExp: appPendingGraceExpired,
                retired: appRetiredPorts, settle: appSettleCount + 1, authNav: false,
                authSeen: appAuthDoneSeen, fbSeen: appProverFallbackSeen, obs: appProvingObs,
                prove: appProveSentCount, sendProve: false,
                gateOrig: proverGateOrigin, termOrig: terminalDeliveryOrigin,
                appendPhase: true, appendOutcome: true, closeAppPort: false, closePendingPort: false,
                decClosed: decoderClosedTriggered, brRej: bridgeResultRejectedTriggered
              }
        | MsgProverStarted =>
            if (appPhase == PhaseAuth and ch.popupOrigin == "ccdp" and appProveSentCount == 0)
              {
                phase: PhaseProving, outcome: OutcomeNone, closeConn: false,
                active: appActivePort, pending: appPendingPort, graceExp: appPendingGraceExpired,
                retired: appRetiredPorts, settle: appSettleCount, authNav: false,
                authSeen: appAuthDoneSeen, fbSeen: appProverFallbackSeen, obs: Map(),
                prove: appProveSentCount + 1, sendProve: true,
                gateOrig: ch.popupOrigin, termOrig: terminalDeliveryOrigin,
                appendPhase: true, appendOutcome: false, closeAppPort: false, closePendingPort: false,
                decClosed: decoderClosedTriggered, brRej: bridgeResultRejectedTriggered
              }
            else
              {
                phase: PhaseTerminal, outcome: OutcomeFailed, closeConn: false,
                active: appActivePort, pending: appPendingPort, graceExp: appPendingGraceExpired,
                retired: appRetiredPorts, settle: appSettleCount + 1, authNav: false,
                authSeen: appAuthDoneSeen, fbSeen: appProverFallbackSeen, obs: appProvingObs,
                prove: appProveSentCount, sendProve: false,
                gateOrig: proverGateOrigin, termOrig: terminalDeliveryOrigin,
                appendPhase: true, appendOutcome: true, closeAppPort: false, closePendingPort: false,
                decClosed: decoderClosedTriggered, brRej: bridgeResultRejectedTriggered
              }
        | MsgProvingEvent(ev) =>
            if (
              appPhase == PhaseProving and
              ch.popupOrigin == "ccdp" and
              (ev.op == "notary" or ev.op == "zk") and
              (
                (ev.stage == "started" and not(appProvingObs.keys().contains(ev.op))) or
                (ev.stage == "finished" and opHasState(appProvingObs, ev.op, "started"))
              )
            )
              {
                phase: PhaseProving, outcome: OutcomeNone, closeConn: false,
                active: appActivePort, pending: appPendingPort, graceExp: appPendingGraceExpired,
                retired: appRetiredPorts, settle: appSettleCount, authNav: false,
                authSeen: appAuthDoneSeen, fbSeen: appProverFallbackSeen, obs: appProvingObs.put(ev.op, ev.stage),
                prove: appProveSentCount, sendProve: false,
                gateOrig: proverGateOrigin, termOrig: terminalDeliveryOrigin,
                appendPhase: true, appendOutcome: false, closeAppPort: false, closePendingPort: false,
                decClosed: decoderClosedTriggered, brRej: bridgeResultRejectedTriggered
              }
            else
              {
                phase: PhaseTerminal, outcome: OutcomeFailed, closeConn: false,
                active: appActivePort, pending: appPendingPort, graceExp: appPendingGraceExpired,
                retired: appRetiredPorts, settle: appSettleCount + 1, authNav: false,
                authSeen: appAuthDoneSeen, fbSeen: appProverFallbackSeen, obs: appProvingObs,
                prove: appProveSentCount, sendProve: false,
                gateOrig: proverGateOrigin, termOrig: terminalDeliveryOrigin,
                appendPhase: true, appendOutcome: true, closeAppPort: false, closePendingPort: false,
                decClosed: decoderClosedTriggered, brRej: bridgeResultRejectedTriggered
              }
        | MsgIdentityProof =>
            if (appPhase == PhaseProving and ch.popupOrigin == "ccdp")
              {
                phase: PhaseTerminal, outcome: OutcomeProof, closeConn: false,
                active: appActivePort, pending: appPendingPort, graceExp: appPendingGraceExpired,
                retired: appRetiredPorts, settle: appSettleCount + 1, authNav: false,
                authSeen: appAuthDoneSeen, fbSeen: appProverFallbackSeen, obs: appProvingObs,
                prove: appProveSentCount, sendProve: false,
                gateOrig: proverGateOrigin, termOrig: ch.popupOrigin,
                appendPhase: true, appendOutcome: true, closeAppPort: false, closePendingPort: false,
                decClosed: decoderClosedTriggered, brRej: bridgeResultRejectedTriggered
              }
            else
              {
                phase: PhaseTerminal, outcome: OutcomeFailed, closeConn: false,
                active: appActivePort, pending: appPendingPort, graceExp: appPendingGraceExpired,
                retired: appRetiredPorts, settle: appSettleCount + 1, authNav: false,
                authSeen: appAuthDoneSeen, fbSeen: appProverFallbackSeen, obs: appProvingObs,
                prove: appProveSentCount, sendProve: false,
                gateOrig: proverGateOrigin, termOrig: terminalDeliveryOrigin,
                appendPhase: true, appendOutcome: true, closeAppPort: false, closePendingPort: false,
                decClosed: decoderClosedTriggered,
                brRej: bridgeResultRejectedTriggered or (appPhase == PhaseProving and ch.popupOrigin == "bridge")
              }
        | MsgUserDenied =>
            if (appPhase == PhaseProving and ch.popupOrigin == "ccdp" and appProvingObs.keys().size() == 0)
              {
                phase: PhaseTerminal, outcome: OutcomeDenied, closeConn: false,
                active: appActivePort, pending: appPendingPort, graceExp: appPendingGraceExpired,
                retired: appRetiredPorts, settle: appSettleCount + 1, authNav: false,
                authSeen: appAuthDoneSeen, fbSeen: appProverFallbackSeen, obs: appProvingObs,
                prove: appProveSentCount, sendProve: false,
                gateOrig: proverGateOrigin, termOrig: ch.popupOrigin,
                appendPhase: true, appendOutcome: true, closeAppPort: false, closePendingPort: false,
                decClosed: decoderClosedTriggered, brRej: bridgeResultRejectedTriggered
              }
            else
              {
                phase: PhaseTerminal, outcome: OutcomeFailed, closeConn: false,
                active: appActivePort, pending: appPendingPort, graceExp: appPendingGraceExpired,
                retired: appRetiredPorts, settle: appSettleCount + 1, authNav: false,
                authSeen: appAuthDoneSeen, fbSeen: appProverFallbackSeen, obs: appProvingObs,
                prove: appProveSentCount, sendProve: false,
                gateOrig: proverGateOrigin, termOrig: terminalDeliveryOrigin,
                appendPhase: true, appendOutcome: true, closeAppPort: false, closePendingPort: false,
                decClosed: decoderClosedTriggered,
                brRej: bridgeResultRejectedTriggered or (appPhase == PhaseProving and ch.popupOrigin == "bridge")
              }
        | MsgCeremonyFailed =>
            {
              phase: PhaseTerminal, outcome: OutcomeFailed, closeConn: false,
              active: appActivePort, pending: appPendingPort, graceExp: appPendingGraceExpired,
              retired: appRetiredPorts, settle: appSettleCount + 1, authNav: false,
              authSeen: appAuthDoneSeen, fbSeen: appProverFallbackSeen, obs: appProvingObs,
              prove: appProveSentCount, sendProve: false,
              gateOrig: proverGateOrigin, termOrig: if (ch.popupOrigin == "ccdp") ch.popupOrigin else terminalDeliveryOrigin,
              appendPhase: true, appendOutcome: true, closeAppPort: false, closePendingPort: false,
              decClosed: decoderClosedTriggered, brRej: bridgeResultRejectedTriggered
            }
        | _ =>
            // Any other unexpected non-CCDP frame fails transport decoder (`connection.ts:341-353`)
            {
              phase: PhaseTerminal, outcome: OutcomeFailed, closeConn: true,
              active: -1, pending: -1, graceExp: false,
              retired: closedRetiredSet, settle: appSettleCount + 1, authNav: false,
              authSeen: appAuthDoneSeen, fbSeen: appProverFallbackSeen, obs: appProvingObs,
              prove: appProveSentCount, sendProve: false,
              gateOrig: proverGateOrigin, termOrig: terminalDeliveryOrigin,
              appendPhase: true, appendOutcome: true, closeAppPort: true, closePendingPort: true,
              decClosed: true, brRej: bridgeResultRejectedTriggered
            }
      }
      val rx =
        if (not(isActive))
          {
            phase: appPhase, outcome: appOutcome, closeConn: appConnClosed,
            active: appActivePort, pending: appPendingPort, graceExp: appPendingGraceExpired,
            retired: appRetiredPorts, settle: appSettleCount, authNav: appPendingAuthNav,
            authSeen: appAuthDoneSeen, fbSeen: appProverFallbackSeen, obs: appProvingObs,
            prove: appProveSentCount, sendProve: false,
            gateOrig: proverGateOrigin, termOrig: terminalDeliveryOrigin,
            appendPhase: false, appendOutcome: false, closeAppPort: false, closePendingPort: false,
            decClosed: decoderClosedTriggered, brRej: bridgeResultRejectedTriggered
          }
        else if (msg == CtrlDocumentDeparted)
          // Transport departure runs BEFORE ceremony settlement check (`connection.ts:555-558`)!
          {
            phase: if (didSettleNow) PhaseTerminal else appPhase,
            outcome: if (didSettleNow) OutcomeFailed else appOutcome,
            closeConn: true,
            active: -1, pending: -1, graceExp: false,
            retired: closedRetiredSet,
            settle: if (didSettleNow) appSettleCount + 1 else appSettleCount,
            authNav: false,
            authSeen: appAuthDoneSeen, fbSeen: appProverFallbackSeen, obs: appProvingObs,
            prove: appProveSentCount, sendProve: false,
            gateOrig: proverGateOrigin, termOrig: terminalDeliveryOrigin,
            appendPhase: didSettleNow, appendOutcome: didSettleNow,
            closeAppPort: true, closePendingPort: true,
            decClosed: decoderClosedTriggered, brRej: bridgeResultRejectedTriggered
          }
        else if (msg == MsgMalformed)
          // Transport decoder validation runs BEFORE ceremony settlement check (`connection.ts:328-353`)!
          {
            phase: if (didSettleNow) PhaseTerminal else appPhase,
            outcome: if (didSettleNow) OutcomeFailed else appOutcome,
            closeConn: true,
            active: -1, pending: -1, graceExp: false,
            retired: closedRetiredSet,
            settle: if (didSettleNow) appSettleCount + 1 else appSettleCount,
            authNav: false,
            authSeen: appAuthDoneSeen, fbSeen: appProverFallbackSeen, obs: appProvingObs,
            prove: appProveSentCount, sendProve: false,
            gateOrig: proverGateOrigin, termOrig: terminalDeliveryOrigin,
            appendPhase: didSettleNow, appendOutcome: didSettleNow,
            closeAppPort: true, closePendingPort: true,
            decClosed: true, brRej: bridgeResultRejectedTriggered
          }
        else if (not(didSettleNow))
          // Already settled: valid non-control CCDP traffic is ignored without closing transport!
          {
            phase: appPhase, outcome: appOutcome, closeConn: appConnClosed,
            active: appActivePort, pending: appPendingPort, graceExp: appPendingGraceExpired,
            retired: appRetiredPorts, settle: appSettleCount, authNav: appPendingAuthNav,
            authSeen: appAuthDoneSeen, fbSeen: appProverFallbackSeen, obs: appProvingObs,
            prove: appProveSentCount, sendProve: false,
            gateOrig: proverGateOrigin, termOrig: terminalDeliveryOrigin,
            appendPhase: false, appendOutcome: false, closeAppPort: false, closePendingPort: false,
            decClosed: decoderClosedTriggered, brRej: bridgeResultRejectedTriggered
          }
        else
          activeCcdpRx
      val seq = nextAppSeq
      val basePorts = if (rx.closePendingPort) closePortAppSide(ports, appPendingPort) else ports
      val chWithOut = if (rx.sendProve)
        { ...sendFromApp(ch, MsgProveIdentity(seq)), appSentSeq: ch.appSentSeq.append(seq) }
      else
        ch
      // Close detached closing port on retired departure (`connection.ts:186-196, 655-658`);
      // active/pending port openness is audited against actual committed state in `inv_retired_carriers_inert`!
      val closeThisPort = rx.closeAppPort or ((not(isActive) or isRetired) and msg == CtrlDocumentDeparted)
      val portsAfter = basePorts.put(pid, {
        ...chWithOut,
        appOpen: if (closeThisPort) false else chWithOut.appOpen,
        popupToApp: rest,
        appReceivedMsgs: chWithOut.appReceivedMsgs.append(msg)
      })
      val retiredPreSnap = {
        present: true,
        portId: pid,
        origin: appOrigin,
        phase: appPhase,
        outcome: appOutcome,
        connClosed: appConnClosed,
        settle: appSettleCount,
        active: appActivePort,
        pending: appPendingPort,
        graceExp: appPendingGraceExpired,
        retired: appRetiredPorts,
        openerAlive: appOpenerHandleAlive,
        pendingAuthNav: appPendingAuthNav,
        authDone: appAuthDoneSeen,
        fallback: appProverFallbackSeen,
        provingObs: appProvingObs,
        prove: appProveSentCount,
        nextSeq: nextAppSeq,
        activePortOpen: portAppOpen(ports, appActivePort),
        pendingPortOpen: portAppOpen(ports, appPendingPort)
      }
      all {
        appPhase' = rx.phase,
        appOutcome' = rx.outcome,
        appConnClosed' = rx.closeConn,
        appActivePort' = rx.active,
        appPendingPort' = rx.pending,
        appPendingGraceExpired' = rx.graceExp,
        appRetiredPorts' = rx.retired,
        appSettleCount' = rx.settle,
        appPendingAuthNav' = rx.authNav,
        appAuthDoneSeen' = rx.authSeen,
        appProverFallbackSeen' = rx.fbSeen,
        appProvingObs' = rx.obs,
        appProveSentCount' = rx.prove,
        nextAppSeq' = if (rx.sendProve) seq + 1 else nextAppSeq,
        ports' = portsAfter,
        phaseHistory' = if (rx.appendPhase) phaseHistory.append(rx.phase) else phaseHistory,
        proverGateOrigin' = rx.gateOrig,
        terminalDeliveryOrigin' = rx.termOrig,
        appProveSentOrigins' = if (rx.sendProve) appProveSentOrigins.append(ch.popupOrigin) else appProveSentOrigins,
        lastRetiredPreState' = if (not(isActive) or isRetired) retiredPreSnap else noRetiredPreState,
        retiredDeliveryCount' = if (not(isActive) or isRetired) retiredDeliveryCount + 1 else retiredDeliveryCount,
        outcomeHistory' = if (rx.appendOutcome) outcomeHistory.append(rx.outcome) else outcomeHistory,
        decoderClosedTriggered' = rx.decClosed,
        bridgeResultRejectedTriggered' = rx.brRej,
        nextClaimToken' = nextClaimToken,
        popupClaimToken' = popupClaimToken,
        keeperClaimAudit' = clearJustRejected(keeperClaimAudit),
        // unchanged
        appOrigin' = appOrigin, appOpenerHandleAlive' = appOpenerHandleAlive,
        popupDoc' = popupDoc, popupOrigin' = popupOrigin, popupGen' = popupGen,
        popupIsolated' = popupIsolated,
        popupPort' = popupPort, popupPortStarted' = popupPortStarted,
        popupReturnKind' = popupReturnKind,
        popupAllowedAppOrigin' = popupAllowedAppOrigin,
        popupProverConsumedReturn' = popupProverConsumedReturn,
        popupProvingInFlight' = popupProvingInFlight,
        popupEnded' = popupEnded, popupOps' = popupOps,
        popupKeeperChecked' = popupKeeperChecked, popupFallbackDone' = popupFallbackDone,
        popupPrefetchWorkerReady' = popupPrefetchWorkerReady,
        popupPrefetchSent' = popupPrefetchSent, popupStartedSent' = popupStartedSent,
        popupSawProveRequest' = popupSawProveRequest,
        proverReturnAdmittedTriggered' = proverReturnAdmittedTriggered,
        proverProofPort' = proverProofPort,
        proverProofOps' = proverProofOps,
        hsReq' = hsReq, nextPortId' = nextPortId, swKeeper' = swKeeper,
        credentialHandoffs' = credentialHandoffs, proverDeliveries' = proverDeliveries,
        dupKeepTriggered' = dupKeepTriggered,
        keeperExpiredTriggered' = keeperExpiredTriggered,
        keeperPolicyMismatchTriggered' = keeperPolicyMismatchTriggered,
        fallbackUnavailableTriggered' = fallbackUnavailableTriggered,
        refusalTerminatedTriggered' = refusalTerminatedTriggered,
        lostAtNavTriggered' = lostAtNavTriggered,
        navRefusedTriggered' = navRefusedTriggered,
        windowLossDetectedTriggered' = windowLossDetectedTriggered,
        activeDupAbortedTriggered' = activeDupAbortedTriggered,
        postTerminalDupIgnoredTriggered' = postTerminalDupIgnoredTriggered
      }
    }
  }

  // --- Standalone `@libid/popup` Generic Started-Port FIFO Actions (NOT CCDP) ---

  action transportEnqueueAuxMessage: bool = all {
    popupDoc == DocTransportGeneric,
    appOrigin == "app",
    not(appConnClosed),
    appActivePort != -1,
    nextAppSeq <= 6,
    val ch = ports.get(appActivePort)
    val seq = nextAppSeq
    all {
      ch.appOpen,
      nextAppSeq' = seq + 1,
      ports' = ports.put(appActivePort, {
        ...sendFromApp(ch, MsgAppAux(seq)),
        appSentSeq: ch.appSentSeq.append(seq)
      })
    },
    // unchanged
    appOrigin' = appOrigin, appPhase' = appPhase, appOutcome' = appOutcome,
    appConnClosed' = appConnClosed, appSettleCount' = appSettleCount,
    appActivePort' = appActivePort, appPendingPort' = appPendingPort,
    appPendingGraceExpired' = appPendingGraceExpired,
    appRetiredPorts' = appRetiredPorts, appOpenerHandleAlive' = appOpenerHandleAlive,
    appPendingAuthNav' = appPendingAuthNav, appAuthDoneSeen' = appAuthDoneSeen,
    appProverFallbackSeen' = appProverFallbackSeen,
    appProvingObs' = appProvingObs,
    appProveSentCount' = appProveSentCount,
    popupDoc' = popupDoc, popupOrigin' = popupOrigin, popupGen' = popupGen,
    popupIsolated' = popupIsolated,
    popupPort' = popupPort, popupPortStarted' = popupPortStarted,
    popupReturnKind' = popupReturnKind,
    popupAllowedAppOrigin' = popupAllowedAppOrigin,
    popupProverConsumedReturn' = popupProverConsumedReturn,
    popupProvingInFlight' = popupProvingInFlight,
    popupEnded' = popupEnded, popupOps' = popupOps,
    popupKeeperChecked' = popupKeeperChecked, popupFallbackDone' = popupFallbackDone,
    popupPrefetchWorkerReady' = popupPrefetchWorkerReady,
    popupPrefetchSent' = popupPrefetchSent, popupStartedSent' = popupStartedSent,
    hsReq' = hsReq, nextPortId' = nextPortId, swKeeper' = swKeeper,
    phaseHistory' = phaseHistory, proverGateOrigin' = proverGateOrigin,
    terminalDeliveryOrigin' = terminalDeliveryOrigin,
    appProveSentOrigins' = appProveSentOrigins,
    lastRetiredPreState' = noRetiredPreState,
    retiredDeliveryCount' = retiredDeliveryCount,
    popupSawProveRequest' = popupSawProveRequest,
    proverReturnAdmittedTriggered' = proverReturnAdmittedTriggered,
    proverProofPort' = proverProofPort,
    proverProofOps' = proverProofOps,
    credentialHandoffs' = credentialHandoffs, proverDeliveries' = proverDeliveries,
    outcomeHistory' = outcomeHistory, dupKeepTriggered' = dupKeepTriggered,
    keeperExpiredTriggered' = keeperExpiredTriggered,
    keeperPolicyMismatchTriggered' = keeperPolicyMismatchTriggered,
    fallbackUnavailableTriggered' = fallbackUnavailableTriggered,
    refusalTerminatedTriggered' = refusalTerminatedTriggered,
    lostAtNavTriggered' = lostAtNavTriggered,
    navRefusedTriggered' = navRefusedTriggered,
    windowLossDetectedTriggered' = windowLossDetectedTriggered,
    activeDupAbortedTriggered' = activeDupAbortedTriggered,
    postTerminalDupIgnoredTriggered' = postTerminalDupIgnoredTriggered,
    decoderClosedTriggered' = decoderClosedTriggered,
    bridgeResultRejectedTriggered' = bridgeResultRejectedTriggered,
    nextClaimToken' = nextClaimToken,
    popupClaimToken' = popupClaimToken,
    keeperClaimAudit' = clearJustRejected(keeperClaimAudit)
  }

  action transportStartedPortKeep(splitAt: int): bool = all {
    popupDoc == DocTransportGeneric,
    popupPort != -1,
    popupPortStarted,
    not(swKeeper.present),
    splitAt >= 0,
    val ch = ports.get(popupPort)
    val len = ch.appToPopup.length()
    val k = if (splitAt <= len) splitAt else len
    val tok = nextClaimToken
    all {
      ch.popupOpen,
      swKeeper' = {
        present: true,
        ownerOrigin: "ccdp",
        portId: popupPort,
        peerOrigin: ch.appOrigin,
        claimToken: tok,
        backlog: ch.appToPopup.slice(0, k)
      },
      nextClaimToken' = nextClaimToken + 1,
      popupClaimToken' = tok,
      keeperClaimAudit' = clearJustRejected(keeperClaimAudit),
      ports' = ports.put(popupPort, {
        ...ch,
        appToPopup: ch.appToPopup.slice(k, len)
      }),
      popupGen' = popupGen + 1,
      popupPort' = -1,
      popupPortStarted' = false,
      popupKeeperChecked' = false
    },
    // unchanged
    appOrigin' = appOrigin, appPhase' = appPhase, appOutcome' = appOutcome,
    appConnClosed' = appConnClosed, appSettleCount' = appSettleCount,
    appActivePort' = appActivePort, appPendingPort' = appPendingPort,
    appPendingGraceExpired' = appPendingGraceExpired,
    appRetiredPorts' = appRetiredPorts, appOpenerHandleAlive' = appOpenerHandleAlive,
    appPendingAuthNav' = appPendingAuthNav, appAuthDoneSeen' = appAuthDoneSeen,
    appProverFallbackSeen' = appProverFallbackSeen,
    appProvingObs' = appProvingObs,
    appProveSentCount' = appProveSentCount, nextAppSeq' = nextAppSeq,
    popupDoc' = popupDoc, popupOrigin' = popupOrigin, popupIsolated' = popupIsolated,
    popupReturnKind' = popupReturnKind,
    popupAllowedAppOrigin' = popupAllowedAppOrigin,
    popupProverConsumedReturn' = popupProverConsumedReturn,
    popupProvingInFlight' = popupProvingInFlight,
    popupEnded' = popupEnded, popupOps' = popupOps,
    popupFallbackDone' = popupFallbackDone,
    popupPrefetchWorkerReady' = popupPrefetchWorkerReady,
    popupPrefetchSent' = popupPrefetchSent, popupStartedSent' = popupStartedSent,
    hsReq' = hsReq, nextPortId' = nextPortId,
    phaseHistory' = phaseHistory, proverGateOrigin' = proverGateOrigin,
    terminalDeliveryOrigin' = terminalDeliveryOrigin,
    appProveSentOrigins' = appProveSentOrigins,
    lastRetiredPreState' = noRetiredPreState,
    retiredDeliveryCount' = retiredDeliveryCount,
    popupSawProveRequest' = popupSawProveRequest,
    proverReturnAdmittedTriggered' = proverReturnAdmittedTriggered,
    proverProofPort' = proverProofPort,
    proverProofOps' = proverProofOps,
    credentialHandoffs' = credentialHandoffs, proverDeliveries' = proverDeliveries,
    outcomeHistory' = outcomeHistory, dupKeepTriggered' = dupKeepTriggered,
    keeperExpiredTriggered' = keeperExpiredTriggered,
    keeperPolicyMismatchTriggered' = keeperPolicyMismatchTriggered,
    fallbackUnavailableTriggered' = fallbackUnavailableTriggered,
    refusalTerminatedTriggered' = refusalTerminatedTriggered,
    lostAtNavTriggered' = lostAtNavTriggered,
    navRefusedTriggered' = navRefusedTriggered,
    windowLossDetectedTriggered' = windowLossDetectedTriggered,
    activeDupAbortedTriggered' = activeDupAbortedTriggered,
    postTerminalDupIgnoredTriggered' = postTerminalDupIgnoredTriggered,
    decoderClosedTriggered' = decoderClosedTriggered,
    bridgeResultRejectedTriggered' = bridgeResultRejectedTriggered
  }

  action transportClaimFromKeeper: bool = all {
    popupDoc == DocTransportGeneric,
    popupPort == -1,
    popupClaimToken > 0,
    swKeeper.present,
    swKeeper.ownerOrigin == "ccdp",
    swKeeper.claimToken == popupClaimToken,
    val pid = swKeeper.portId
    val ch = ports.get(pid)
    all {
      ch.popupOpen,
      swKeeper' = emptyKeeper,
      popupKeeperChecked' = true,
      popupClaimToken' = 0,
      nextClaimToken' = nextClaimToken,
      keeperClaimAudit' = {
        ...clearJustRejected(keeperClaimAudit),
        claims: keeperClaimAudit.claims.append({
          keptToken: swKeeper.claimToken,
          presentedToken: popupClaimToken,
          isReplacementDoc: true
        })
      },
      popupPort' = pid,
      popupPortStarted' = true,
      ports' = ports.put(pid, {
        ...ch,
        appToPopup: swKeeper.backlog.concat(ch.appToPopup)
      })
    },
    // unchanged
    appOrigin' = appOrigin, appPhase' = appPhase, appOutcome' = appOutcome,
    appConnClosed' = appConnClosed, appSettleCount' = appSettleCount,
    appActivePort' = appActivePort, appPendingPort' = appPendingPort,
    appPendingGraceExpired' = appPendingGraceExpired,
    appRetiredPorts' = appRetiredPorts, appOpenerHandleAlive' = appOpenerHandleAlive,
    appPendingAuthNav' = appPendingAuthNav, appAuthDoneSeen' = appAuthDoneSeen,
    appProverFallbackSeen' = appProverFallbackSeen,
    appProvingObs' = appProvingObs,
    appProveSentCount' = appProveSentCount, nextAppSeq' = nextAppSeq,
    popupDoc' = popupDoc, popupOrigin' = popupOrigin, popupGen' = popupGen,
    popupIsolated' = popupIsolated,
    popupReturnKind' = popupReturnKind,
    popupAllowedAppOrigin' = popupAllowedAppOrigin,
    popupProverConsumedReturn' = popupProverConsumedReturn,
    popupProvingInFlight' = popupProvingInFlight,
    popupEnded' = popupEnded, popupOps' = popupOps,
    popupFallbackDone' = popupFallbackDone,
    popupPrefetchWorkerReady' = popupPrefetchWorkerReady,
    popupPrefetchSent' = popupPrefetchSent, popupStartedSent' = popupStartedSent,
    hsReq' = hsReq, nextPortId' = nextPortId,
    phaseHistory' = phaseHistory, proverGateOrigin' = proverGateOrigin,
    terminalDeliveryOrigin' = terminalDeliveryOrigin,
    appProveSentOrigins' = appProveSentOrigins,
    lastRetiredPreState' = noRetiredPreState,
    retiredDeliveryCount' = retiredDeliveryCount,
    popupSawProveRequest' = popupSawProveRequest,
    proverReturnAdmittedTriggered' = proverReturnAdmittedTriggered,
    proverProofPort' = proverProofPort,
    proverProofOps' = proverProofOps,
    credentialHandoffs' = credentialHandoffs, proverDeliveries' = proverDeliveries,
    outcomeHistory' = outcomeHistory, dupKeepTriggered' = dupKeepTriggered,
    keeperExpiredTriggered' = keeperExpiredTriggered,
    keeperPolicyMismatchTriggered' = keeperPolicyMismatchTriggered,
    fallbackUnavailableTriggered' = fallbackUnavailableTriggered,
    refusalTerminatedTriggered' = refusalTerminatedTriggered,
    lostAtNavTriggered' = lostAtNavTriggered,
    navRefusedTriggered' = navRefusedTriggered,
    windowLossDetectedTriggered' = windowLossDetectedTriggered,
    activeDupAbortedTriggered' = activeDupAbortedTriggered,
    postTerminalDupIgnoredTriggered' = postTerminalDupIgnoredTriggered,
    decoderClosedTriggered' = decoderClosedTriggered,
    bridgeResultRejectedTriggered' = bridgeResultRejectedTriggered
  }

  action transportDeliverAux: bool = all {
    popupDoc == DocTransportGeneric,
    popupPort != -1,
    popupPortStarted,
    val ch = ports.get(popupPort)
    all {
      ch.popupOpen,
      ch.appToPopup.length() > 0,
      val msg = ch.appToPopup[0]
      val rest = ch.appToPopup.slice(1, ch.appToPopup.length())
      match msg {
        | MsgAppAux(s) =>
            ports' = ports.put(popupPort, {
              ...ch,
              appToPopup: rest,
              proverReceivedSeq: ch.proverReceivedSeq.append(s),
              popupReceivedMsgs: ch.popupReceivedMsgs.append(msg)
            })
        | _ => all { false, ports' = ports }
      }
    },
    // unchanged
    appOrigin' = appOrigin, appPhase' = appPhase, appOutcome' = appOutcome,
    appConnClosed' = appConnClosed, appSettleCount' = appSettleCount,
    appActivePort' = appActivePort, appPendingPort' = appPendingPort,
    appPendingGraceExpired' = appPendingGraceExpired,
    appRetiredPorts' = appRetiredPorts, appOpenerHandleAlive' = appOpenerHandleAlive,
    appPendingAuthNav' = appPendingAuthNav, appAuthDoneSeen' = appAuthDoneSeen,
    appProverFallbackSeen' = appProverFallbackSeen,
    appProvingObs' = appProvingObs,
    appProveSentCount' = appProveSentCount, nextAppSeq' = nextAppSeq,
    popupDoc' = popupDoc, popupOrigin' = popupOrigin, popupGen' = popupGen,
    popupIsolated' = popupIsolated,
    popupPort' = popupPort, popupPortStarted' = popupPortStarted,
    popupReturnKind' = popupReturnKind,
    popupAllowedAppOrigin' = popupAllowedAppOrigin,
    popupProverConsumedReturn' = popupProverConsumedReturn,
    popupProvingInFlight' = popupProvingInFlight,
    popupEnded' = popupEnded, popupOps' = popupOps,
    popupKeeperChecked' = popupKeeperChecked, popupFallbackDone' = popupFallbackDone,
    popupPrefetchWorkerReady' = popupPrefetchWorkerReady,
    popupPrefetchSent' = popupPrefetchSent, popupStartedSent' = popupStartedSent,
    hsReq' = hsReq, nextPortId' = nextPortId, swKeeper' = swKeeper,
    phaseHistory' = phaseHistory, proverGateOrigin' = proverGateOrigin,
    terminalDeliveryOrigin' = terminalDeliveryOrigin,
    appProveSentOrigins' = appProveSentOrigins,
    lastRetiredPreState' = noRetiredPreState,
    retiredDeliveryCount' = retiredDeliveryCount,
    popupSawProveRequest' = popupSawProveRequest,
    proverReturnAdmittedTriggered' = proverReturnAdmittedTriggered,
    proverProofPort' = proverProofPort,
    proverProofOps' = proverProofOps,
    credentialHandoffs' = credentialHandoffs, proverDeliveries' = proverDeliveries,
    outcomeHistory' = outcomeHistory, dupKeepTriggered' = dupKeepTriggered,
    keeperExpiredTriggered' = keeperExpiredTriggered,
    keeperPolicyMismatchTriggered' = keeperPolicyMismatchTriggered,
    fallbackUnavailableTriggered' = fallbackUnavailableTriggered,
    refusalTerminatedTriggered' = refusalTerminatedTriggered,
    lostAtNavTriggered' = lostAtNavTriggered,
    navRefusedTriggered' = navRefusedTriggered,
    windowLossDetectedTriggered' = windowLossDetectedTriggered,
    activeDupAbortedTriggered' = activeDupAbortedTriggered,
    postTerminalDupIgnoredTriggered' = postTerminalDupIgnoredTriggered,
    decoderClosedTriggered' = decoderClosedTriggered,
    bridgeResultRejectedTriggered' = bridgeResultRejectedTriggered,
    nextClaimToken' = nextClaimToken,
    popupClaimToken' = popupClaimToken,
    keeperClaimAudit' = clearJustRejected(keeperClaimAudit)
  }

  // --- Phase 4: Prover One-Shot Return Admission, Duplicate Handling & Proving ---

  // Misbehaving/premature/duplicate `MsgProveIdentity` injection from the
  // Application side (`prover.test.ts:461-487`), preserving FIFO `appSentSeq`
  // while testing Prover robustness on BOTH unstarted/unisolated ports (queued
  // in the native MessagePort buffer before isolation, proving the receiver's
  // isolation/start guard is load-bearing!), ports held in `swKeeper`
  // (`prover.ts:109-116`), before-ready isolated ports, active-duplicate, and
  // post-denial duplicate requests!
  action adversarialSendProveIdentity: bool = all {
    appOrigin == "app",
    not(appConnClosed),
    appActivePort != -1,
    (isProverDoc(popupDoc) and popupPort == appActivePort) or
    (swKeeper.present and swKeeper.portId == appActivePort),
    nextAppSeq <= 6,
    val ch = ports.get(appActivePort)
    val seq = nextAppSeq
    all {
      ch.appOpen,
      ch.popupOrigin == "ccdp",
      nextAppSeq' = seq + 1,
      ports' = ports.put(appActivePort, {
        ...sendFromApp(ch, MsgAdvProveIdentity(seq)),
        appSentSeq: ch.appSentSeq.append(seq)
      })
    },
    // unchanged
    appOrigin' = appOrigin, appPhase' = appPhase, appOutcome' = appOutcome,
    appConnClosed' = appConnClosed, appSettleCount' = appSettleCount,
    appActivePort' = appActivePort, appPendingPort' = appPendingPort,
    appPendingGraceExpired' = appPendingGraceExpired,
    appRetiredPorts' = appRetiredPorts, appOpenerHandleAlive' = appOpenerHandleAlive,
    appPendingAuthNav' = appPendingAuthNav, appAuthDoneSeen' = appAuthDoneSeen,
    appProverFallbackSeen' = appProverFallbackSeen,
    appProvingObs' = appProvingObs,
    appProveSentCount' = appProveSentCount,
    popupDoc' = popupDoc, popupOrigin' = popupOrigin, popupGen' = popupGen,
    popupIsolated' = popupIsolated,
    popupPort' = popupPort, popupPortStarted' = popupPortStarted,
    popupReturnKind' = popupReturnKind,
    popupAllowedAppOrigin' = popupAllowedAppOrigin,
    popupProverConsumedReturn' = popupProverConsumedReturn,
    popupProvingInFlight' = popupProvingInFlight,
    popupEnded' = popupEnded, popupOps' = popupOps,
    popupKeeperChecked' = popupKeeperChecked, popupFallbackDone' = popupFallbackDone,
    popupPrefetchWorkerReady' = popupPrefetchWorkerReady,
    popupPrefetchSent' = popupPrefetchSent, popupStartedSent' = popupStartedSent,
    hsReq' = hsReq, nextPortId' = nextPortId, swKeeper' = swKeeper,
    phaseHistory' = phaseHistory, proverGateOrigin' = proverGateOrigin,
    terminalDeliveryOrigin' = terminalDeliveryOrigin,
    appProveSentOrigins' = appProveSentOrigins,
    lastRetiredPreState' = noRetiredPreState,
    retiredDeliveryCount' = retiredDeliveryCount,
    popupSawProveRequest' = popupSawProveRequest,
    proverReturnAdmittedTriggered' = proverReturnAdmittedTriggered,
    proverProofPort' = proverProofPort,
    proverProofOps' = proverProofOps,
    credentialHandoffs' = credentialHandoffs, proverDeliveries' = proverDeliveries,
    outcomeHistory' = outcomeHistory, dupKeepTriggered' = dupKeepTriggered,
    keeperExpiredTriggered' = keeperExpiredTriggered,
    keeperPolicyMismatchTriggered' = keeperPolicyMismatchTriggered,
    fallbackUnavailableTriggered' = fallbackUnavailableTriggered,
    refusalTerminatedTriggered' = refusalTerminatedTriggered,
    lostAtNavTriggered' = lostAtNavTriggered,
    navRefusedTriggered' = navRefusedTriggered,
    windowLossDetectedTriggered' = windowLossDetectedTriggered,
    activeDupAbortedTriggered' = activeDupAbortedTriggered,
    postTerminalDupIgnoredTriggered' = postTerminalDupIgnoredTriggered,
    decoderClosedTriggered' = decoderClosedTriggered,
    bridgeResultRejectedTriggered' = bridgeResultRejectedTriggered,
    nextClaimToken' = nextClaimToken,
    popupClaimToken' = popupClaimToken,
    keeperClaimAudit' = clearJustRejected(keeperClaimAudit)
  }

  // `proverReceiveMsg(closeAccepted: bool)` (`prover.ts:136-173, 212-268`,
  // `prover.test.ts:461-487`, `REQ-CCDP-08A`):
  //   - `closeAccepted == true` : terminal `UserDenied`/`CeremonyFailed` closes
  //     the popup window and emits `CtrlDocumentDeparted` on `pagehide`.
  //   - `closeAccepted == false`: browser refused `window.close()`; popup stays
  //     open without `CtrlDocumentDeparted` (so post-terminal duplicates can arrive!).
  action proverReceiveMsg(closeAccepted: bool): bool = all {
    isProverDoc(popupDoc),
    popupPort != -1,
    popupPortStarted,
    val ch = ports.get(popupPort)
    all {
      ch.popupOpen,
      ch.appToPopup.length() > 0,
      val msg = ch.appToPopup[0]
      val rest = ch.appToPopup.slice(1, ch.appToPopup.length())
      val rec = {
        isolated: popupIsolated,
        doc: popupDoc,
        portId: popupPort,
        appOrigin: ch.appOrigin
      }
      if (isProveIdentityMsg(msg))
        val s = proveIdentitySeq(msg)
        if (popupEnded) all {
              // Post-terminal ProveIdentity (`prover.ts:137`, `prover.test.ts:488-496`):
              // silently ignored with ZERO additional `MsgCeremonyFailed`; only marks
              // `postTerminalDupIgnoredTriggered` when an earlier `MsgProveIdentity`
              // was genuinely seen (`popupSawProveRequest`)!
              proverDeliveries' = proverDeliveries.append(rec),
              popupReturnKind' = popupReturnKind,
              popupProverConsumedReturn' = popupProverConsumedReturn,
              popupProvingInFlight' = popupProvingInFlight,
              popupEnded' = popupEnded,
              popupOps' = popupOps,
              popupSawProveRequest' = true,
              proverReturnAdmittedTriggered' = proverReturnAdmittedTriggered,
              popupDoc' = popupDoc, popupOrigin' = popupOrigin, popupGen' = popupGen,
              popupPort' = popupPort, popupPortStarted' = popupPortStarted,
              appOpenerHandleAlive' = appOpenerHandleAlive,
              activeDupAbortedTriggered' = activeDupAbortedTriggered,
              postTerminalDupIgnoredTriggered' = (postTerminalDupIgnoredTriggered or popupSawProveRequest),
              ports' = ports.put(popupPort, {
                ...ch,
                appToPopup: rest,
                proverReceivedSeq: ch.proverReceivedSeq.append(s),
                popupReceivedMsgs: ch.popupReceivedMsgs.append(msg)
              })
            } else if (not(popupStartedSent)) all {
              // Premature before-ready request (`prover.ts:139`, `prover.test.ts:470-476`):
              // fails run immediately, drops return, never emits `prover.started`!
              proverDeliveries' = proverDeliveries.append(rec),
              popupReturnKind' = RetNone,
              popupProverConsumedReturn' = true,
              popupProvingInFlight' = false,
              popupEnded' = true,
              popupOps' = Map(),
              popupSawProveRequest' = true,
              proverReturnAdmittedTriggered' = proverReturnAdmittedTriggered,
              activeDupAbortedTriggered' = activeDupAbortedTriggered,
              postTerminalDupIgnoredTriggered' = postTerminalDupIgnoredTriggered,
              popupDoc' = if (closeAccepted) DocClosed else popupDoc,
              popupOrigin' = if (closeAccepted) "" else popupOrigin,
              popupGen' = if (closeAccepted) popupGen + 1 else popupGen,
              popupPort' = if (closeAccepted) -1 else popupPort,
              popupPortStarted' = if (closeAccepted) false else popupPortStarted,
              appOpenerHandleAlive' = if (closeAccepted) false else appOpenerHandleAlive,
              ports' = ports.put(popupPort, {
                ...(if (closeAccepted)
                  sendFromPopupList(ch, [MsgCeremonyFailed, CtrlDocumentDeparted])
                else
                  sendFromPopup(ch, MsgCeremonyFailed)),
                appToPopup: rest,
                popupOpen: if (closeAccepted) false else ch.popupOpen,
                proverReceivedSeq: ch.proverReceivedSeq.append(s),
                popupReceivedMsgs: ch.popupReceivedMsgs.append(msg)
              })
            } else if (popupProvingInFlight) all {
              // Active duplicate during in-flight proving (`prover.ts:139`, `prover.test.ts:477-487`):
              // aborts proof work, clears ops, sends one `MsgCeremonyFailed`, marks `popupEnded`!
              proverDeliveries' = proverDeliveries.append(rec),
              popupReturnKind' = RetNone,
              popupProverConsumedReturn' = true,
              popupProvingInFlight' = false,
              popupEnded' = true,
              popupOps' = Map(),
              popupSawProveRequest' = true,
              proverReturnAdmittedTriggered' = proverReturnAdmittedTriggered,
              activeDupAbortedTriggered' = true,
              postTerminalDupIgnoredTriggered' = postTerminalDupIgnoredTriggered,
              popupDoc' = if (closeAccepted) DocClosed else popupDoc,
              popupOrigin' = if (closeAccepted) "" else popupOrigin,
              popupGen' = if (closeAccepted) popupGen + 1 else popupGen,
              popupPort' = if (closeAccepted) -1 else popupPort,
              popupPortStarted' = if (closeAccepted) false else popupPortStarted,
              appOpenerHandleAlive' = if (closeAccepted) false else appOpenerHandleAlive,
              ports' = ports.put(popupPort, {
                ...(if (closeAccepted)
                  sendFromPopupList(ch, [MsgCeremonyFailed, CtrlDocumentDeparted])
                else
                  sendFromPopup(ch, MsgCeremonyFailed)),
                appToPopup: rest,
                popupOpen: if (closeAccepted) false else ch.popupOpen,
                proverReceivedSeq: ch.proverReceivedSeq.append(s),
                popupReceivedMsgs: ch.popupReceivedMsgs.append(msg)
              })
            } else if (not(popupProverConsumedReturn) and popupReturnKind == RetAccepted) all {
              // Accepted OAuth return -> begin asynchronous proving (`popupOps` empty)
              proverDeliveries' = proverDeliveries.append(rec),
              popupReturnKind' = RetNone,
              popupProverConsumedReturn' = true,
              popupProvingInFlight' = true,
              popupEnded' = false,
              popupOps' = Map(),
              popupSawProveRequest' = true,
              proverReturnAdmittedTriggered' = true,
              activeDupAbortedTriggered' = activeDupAbortedTriggered,
              postTerminalDupIgnoredTriggered' = postTerminalDupIgnoredTriggered,
              popupDoc' = popupDoc, popupOrigin' = popupOrigin, popupGen' = popupGen,
              popupPort' = popupPort, popupPortStarted' = popupPortStarted,
              appOpenerHandleAlive' = appOpenerHandleAlive,
              ports' = ports.put(popupPort, {
                ...ch,
                appToPopup: rest,
                proverReceivedSeq: ch.proverReceivedSeq.append(s),
                popupReceivedMsgs: ch.popupReceivedMsgs.append(msg)
              })
            } else if (not(popupProverConsumedReturn) and popupReturnKind == RetDenied) all {
              // REQ-CCDP-08A (`prover.ts:212-215`): UserDenied + `closeWindow()`
              proverDeliveries' = proverDeliveries.append(rec),
              popupReturnKind' = RetNone,
              popupProverConsumedReturn' = true,
              popupProvingInFlight' = false,
              popupEnded' = true,
              popupOps' = Map(),
              popupSawProveRequest' = true,
              proverReturnAdmittedTriggered' = proverReturnAdmittedTriggered,
              activeDupAbortedTriggered' = activeDupAbortedTriggered,
              postTerminalDupIgnoredTriggered' = postTerminalDupIgnoredTriggered,
              popupDoc' = if (closeAccepted) DocClosed else popupDoc,
              popupOrigin' = if (closeAccepted) "" else popupOrigin,
              popupGen' = if (closeAccepted) popupGen + 1 else popupGen,
              popupPort' = if (closeAccepted) -1 else popupPort,
              popupPortStarted' = if (closeAccepted) false else popupPortStarted,
              appOpenerHandleAlive' = if (closeAccepted) false else appOpenerHandleAlive,
              ports' = ports.put(popupPort, {
                ...(if (closeAccepted)
                  sendFromPopupList(ch, [MsgUserDenied, CtrlDocumentDeparted])
                else
                  sendFromPopup(ch, MsgUserDenied)),
                appToPopup: rest,
                popupOpen: if (closeAccepted) false else ch.popupOpen,
                proverReceivedSeq: ch.proverReceivedSeq.append(s),
                popupReceivedMsgs: ch.popupReceivedMsgs.append(msg)
              })
            } else all {
              // Invalid/missing return -> REQ-CCDP-08A CeremonyFailed + `closeWindow()`
              proverDeliveries' = proverDeliveries.append(rec),
              popupReturnKind' = RetNone,
              popupProverConsumedReturn' = true,
              popupProvingInFlight' = false,
              popupEnded' = true,
              popupOps' = Map(),
              popupSawProveRequest' = true,
              proverReturnAdmittedTriggered' = proverReturnAdmittedTriggered,
              activeDupAbortedTriggered' = activeDupAbortedTriggered,
              postTerminalDupIgnoredTriggered' = postTerminalDupIgnoredTriggered,
              popupDoc' = if (closeAccepted) DocClosed else popupDoc,
              popupOrigin' = if (closeAccepted) "" else popupOrigin,
              popupGen' = if (closeAccepted) popupGen + 1 else popupGen,
              popupPort' = if (closeAccepted) -1 else popupPort,
              popupPortStarted' = if (closeAccepted) false else popupPortStarted,
              appOpenerHandleAlive' = if (closeAccepted) false else appOpenerHandleAlive,
              ports' = ports.put(popupPort, {
                ...(if (closeAccepted)
                  sendFromPopupList(ch, [MsgCeremonyFailed, CtrlDocumentDeparted])
                else
                  sendFromPopup(ch, MsgCeremonyFailed)),
                appToPopup: rest,
                popupOpen: if (closeAccepted) false else ch.popupOpen,
                proverReceivedSeq: ch.proverReceivedSeq.append(s),
                popupReceivedMsgs: ch.popupReceivedMsgs.append(msg)
              })
            }
      else match msg {
        | CtrlClosePopup => all {
            proverDeliveries' = proverDeliveries,
            popupReturnKind' = RetNone,
            popupProverConsumedReturn' = popupProverConsumedReturn,
            popupProvingInFlight' = false,
            popupEnded' = true,
            popupOps' = Map(),
            popupSawProveRequest' = popupSawProveRequest,
            proverReturnAdmittedTriggered' = proverReturnAdmittedTriggered,
            activeDupAbortedTriggered' = activeDupAbortedTriggered,
            postTerminalDupIgnoredTriggered' = postTerminalDupIgnoredTriggered,
            appOpenerHandleAlive' = false,
            ports' = ports.put(popupPort, {
              ...sendFromPopup(ch, CtrlDocumentDeparted),
              appToPopup: rest,
              popupOpen: false,
              popupReceivedMsgs: ch.popupReceivedMsgs.append(msg)
            }),
            popupDoc' = DocClosed, popupOrigin' = "", popupGen' = popupGen + 1,
            popupPort' = -1, popupPortStarted' = false
          }
        | _ => all {
            proverDeliveries' = proverDeliveries,
            popupReturnKind' = popupReturnKind,
            popupProverConsumedReturn' = popupProverConsumedReturn,
            popupProvingInFlight' = popupProvingInFlight,
            popupEnded' = popupEnded,
            popupOps' = popupOps,
            popupSawProveRequest' = popupSawProveRequest,
            proverReturnAdmittedTriggered' = proverReturnAdmittedTriggered,
            activeDupAbortedTriggered' = activeDupAbortedTriggered,
            postTerminalDupIgnoredTriggered' = postTerminalDupIgnoredTriggered,
            appOpenerHandleAlive' = appOpenerHandleAlive,
            ports' = ports.put(popupPort, {
              ...ch,
              appToPopup: rest,
              popupReceivedMsgs: ch.popupReceivedMsgs.append(msg)
            }),
            popupDoc' = popupDoc, popupOrigin' = popupOrigin, popupGen' = popupGen,
            popupPort' = popupPort, popupPortStarted' = popupPortStarted
          }
      }
    },
    // unchanged
    appOrigin' = appOrigin, appPhase' = appPhase, appOutcome' = appOutcome,
    appConnClosed' = appConnClosed, appSettleCount' = appSettleCount,
    appActivePort' = appActivePort, appPendingPort' = appPendingPort,
    appPendingGraceExpired' = appPendingGraceExpired,
    appRetiredPorts' = appRetiredPorts,
    appPendingAuthNav' = appPendingAuthNav, appAuthDoneSeen' = appAuthDoneSeen,
    appProverFallbackSeen' = appProverFallbackSeen,
    appProvingObs' = appProvingObs,
    appProveSentCount' = appProveSentCount, nextAppSeq' = nextAppSeq,
    popupIsolated' = popupIsolated,
    popupAllowedAppOrigin' = popupAllowedAppOrigin,
    popupKeeperChecked' = popupKeeperChecked, popupFallbackDone' = popupFallbackDone,
    popupPrefetchWorkerReady' = popupPrefetchWorkerReady,
    popupPrefetchSent' = popupPrefetchSent, popupStartedSent' = popupStartedSent,
    hsReq' = hsReq, nextPortId' = nextPortId, swKeeper' = swKeeper,
    phaseHistory' = phaseHistory, proverGateOrigin' = proverGateOrigin,
    terminalDeliveryOrigin' = terminalDeliveryOrigin,
    appProveSentOrigins' = appProveSentOrigins,
    lastRetiredPreState' = noRetiredPreState,
    retiredDeliveryCount' = retiredDeliveryCount,
    proverProofPort' = proverProofPort,
    proverProofOps' = proverProofOps,
    credentialHandoffs' = credentialHandoffs, outcomeHistory' = outcomeHistory,
    dupKeepTriggered' = dupKeepTriggered,
    keeperExpiredTriggered' = keeperExpiredTriggered,
    keeperPolicyMismatchTriggered' = keeperPolicyMismatchTriggered,
    fallbackUnavailableTriggered' = fallbackUnavailableTriggered,
    refusalTerminatedTriggered' = refusalTerminatedTriggered,
    lostAtNavTriggered' = lostAtNavTriggered,
    navRefusedTriggered' = navRefusedTriggered,
    windowLossDetectedTriggered' = windowLossDetectedTriggered,
    decoderClosedTriggered' = decoderClosedTriggered,
    bridgeResultRejectedTriggered' = bridgeResultRejectedTriggered,
    nextClaimToken' = nextClaimToken,
    popupClaimToken' = popupClaimToken,
    keeperClaimAudit' = clearJustRejected(keeperClaimAudit)
  }

  // Honest Prover tracks its own required operations (`"notary"` and `"zk"`,
  // `specs/ccdp.md:609-615, 630-640, 875-884`), allowing overlap between distinct
  // operations while enforcing started -> finished per operation!
  action proverEmitOperationEvent(op: str, ph: str): bool = all {
    popupDoc == DocProverIsolated,
    popupProvingInFlight,
    not(popupEnded),
    popupPort != -1,
    op == "notary" or op == "zk",
    (ph == "started" and not(popupOps.keys().contains(op))) or
    (ph == "finished" and opHasState(popupOps, op, "started")),
    val ch = ports.get(popupPort)
    all {
      ch.popupOpen,
      ch.popupToApp.length() < 6,
      popupOps' = popupOps.put(op, ph),
      ports' = ports.put(popupPort, sendFromPopup(ch, MsgProvingEvent({ op: op, stage: ph })))
    },
    // unchanged
    appOrigin' = appOrigin, appPhase' = appPhase, appOutcome' = appOutcome,
    appConnClosed' = appConnClosed, appSettleCount' = appSettleCount,
    appActivePort' = appActivePort, appPendingPort' = appPendingPort,
    appPendingGraceExpired' = appPendingGraceExpired,
    appRetiredPorts' = appRetiredPorts, appOpenerHandleAlive' = appOpenerHandleAlive,
    appPendingAuthNav' = appPendingAuthNav, appAuthDoneSeen' = appAuthDoneSeen,
    appProverFallbackSeen' = appProverFallbackSeen,
    appProvingObs' = appProvingObs,
    appProveSentCount' = appProveSentCount, nextAppSeq' = nextAppSeq,
    popupDoc' = popupDoc, popupOrigin' = popupOrigin, popupGen' = popupGen,
    popupIsolated' = popupIsolated,
    popupPort' = popupPort, popupPortStarted' = popupPortStarted,
    popupReturnKind' = popupReturnKind,
    popupAllowedAppOrigin' = popupAllowedAppOrigin,
    popupProverConsumedReturn' = popupProverConsumedReturn,
    popupProvingInFlight' = popupProvingInFlight, popupEnded' = popupEnded,
    popupKeeperChecked' = popupKeeperChecked, popupFallbackDone' = popupFallbackDone,
    popupPrefetchWorkerReady' = popupPrefetchWorkerReady,
    popupPrefetchSent' = popupPrefetchSent, popupStartedSent' = popupStartedSent,
    hsReq' = hsReq, nextPortId' = nextPortId, swKeeper' = swKeeper,
    phaseHistory' = phaseHistory, proverGateOrigin' = proverGateOrigin,
    terminalDeliveryOrigin' = terminalDeliveryOrigin,
    appProveSentOrigins' = appProveSentOrigins,
    lastRetiredPreState' = noRetiredPreState,
    retiredDeliveryCount' = retiredDeliveryCount,
    popupSawProveRequest' = popupSawProveRequest,
    proverReturnAdmittedTriggered' = proverReturnAdmittedTriggered,
    proverProofPort' = proverProofPort,
    proverProofOps' = proverProofOps,
    credentialHandoffs' = credentialHandoffs, proverDeliveries' = proverDeliveries,
    outcomeHistory' = outcomeHistory, dupKeepTriggered' = dupKeepTriggered,
    keeperExpiredTriggered' = keeperExpiredTriggered,
    keeperPolicyMismatchTriggered' = keeperPolicyMismatchTriggered,
    fallbackUnavailableTriggered' = fallbackUnavailableTriggered,
    refusalTerminatedTriggered' = refusalTerminatedTriggered,
    lostAtNavTriggered' = lostAtNavTriggered,
    navRefusedTriggered' = navRefusedTriggered,
    windowLossDetectedTriggered' = windowLossDetectedTriggered,
    activeDupAbortedTriggered' = activeDupAbortedTriggered,
    postTerminalDupIgnoredTriggered' = postTerminalDupIgnoredTriggered,
    decoderClosedTriggered' = decoderClosedTriggered,
    bridgeResultRejectedTriggered' = bridgeResultRejectedTriggered,
    nextClaimToken' = nextClaimToken,
    popupClaimToken' = popupClaimToken,
    keeperClaimAudit' = clearJustRejected(keeperClaimAudit)
  }

  // Adversarial / buggy CCDP Prover injects out-of-sequence message (e.g.,
  // late `MsgUserDenied` after proof work started, testing `sequence.ts:68-73`)!
  action proverInjectsUnexpectedMsg(m: PortMsg): bool = all {
    popupDoc == DocProverIsolated,
    popupProvingInFlight,
    popupPort != -1,
    val ch = ports.get(popupPort)
    all {
      ch.popupOpen,
      ch.popupToApp.length() < 4,
      ports' = ports.put(popupPort, sendFromPopup(ch, m))
    },
    // unchanged
    appOrigin' = appOrigin, appPhase' = appPhase, appOutcome' = appOutcome,
    appConnClosed' = appConnClosed, appSettleCount' = appSettleCount,
    appActivePort' = appActivePort, appPendingPort' = appPendingPort,
    appPendingGraceExpired' = appPendingGraceExpired,
    appRetiredPorts' = appRetiredPorts, appOpenerHandleAlive' = appOpenerHandleAlive,
    appPendingAuthNav' = appPendingAuthNav, appAuthDoneSeen' = appAuthDoneSeen,
    appProverFallbackSeen' = appProverFallbackSeen,
    appProvingObs' = appProvingObs,
    appProveSentCount' = appProveSentCount, nextAppSeq' = nextAppSeq,
    popupDoc' = popupDoc, popupOrigin' = popupOrigin, popupGen' = popupGen,
    popupIsolated' = popupIsolated,
    popupPort' = popupPort, popupPortStarted' = popupPortStarted,
    popupReturnKind' = popupReturnKind,
    popupAllowedAppOrigin' = popupAllowedAppOrigin,
    popupProverConsumedReturn' = popupProverConsumedReturn,
    popupProvingInFlight' = popupProvingInFlight,
    popupEnded' = popupEnded, popupOps' = popupOps,
    popupKeeperChecked' = popupKeeperChecked, popupFallbackDone' = popupFallbackDone,
    popupPrefetchWorkerReady' = popupPrefetchWorkerReady,
    popupPrefetchSent' = popupPrefetchSent, popupStartedSent' = popupStartedSent,
    hsReq' = hsReq, nextPortId' = nextPortId, swKeeper' = swKeeper,
    phaseHistory' = phaseHistory, proverGateOrigin' = proverGateOrigin,
    terminalDeliveryOrigin' = terminalDeliveryOrigin,
    appProveSentOrigins' = appProveSentOrigins,
    lastRetiredPreState' = noRetiredPreState,
    retiredDeliveryCount' = retiredDeliveryCount,
    popupSawProveRequest' = popupSawProveRequest,
    proverReturnAdmittedTriggered' = proverReturnAdmittedTriggered,
    proverProofPort' = proverProofPort,
    proverProofOps' = proverProofOps,
    credentialHandoffs' = credentialHandoffs, proverDeliveries' = proverDeliveries,
    outcomeHistory' = outcomeHistory, dupKeepTriggered' = dupKeepTriggered,
    keeperExpiredTriggered' = keeperExpiredTriggered,
    keeperPolicyMismatchTriggered' = keeperPolicyMismatchTriggered,
    fallbackUnavailableTriggered' = fallbackUnavailableTriggered,
    refusalTerminatedTriggered' = refusalTerminatedTriggered,
    lostAtNavTriggered' = lostAtNavTriggered,
    navRefusedTriggered' = navRefusedTriggered,
    windowLossDetectedTriggered' = windowLossDetectedTriggered,
    activeDupAbortedTriggered' = activeDupAbortedTriggered,
    postTerminalDupIgnoredTriggered' = postTerminalDupIgnoredTriggered,
    decoderClosedTriggered' = decoderClosedTriggered,
    bridgeResultRejectedTriggered' = bridgeResultRejectedTriggered,
    nextClaimToken' = nextClaimToken,
    popupClaimToken' = popupClaimToken,
    keeperClaimAudit' = clearJustRejected(keeperClaimAudit)
  }

  // Honest Prover completes proving:
  //   - `succeeded == true`  (`REQ-CCDP-08B`, `TEST-CCDP-08B`, `specs/ccdp.md:609-640, 875-884, 1085-1088`,
  //     `prover.ts:226-231`): requires BOTH `"notary"` and `"zk"` operations `"finished"`
  //     (notarized profile); sends `MsgIdentityProof`, then calls `connection.close()`
  //     retiring the Prover endpoint and emitting `CtrlDocumentDeparted` EVEN WHEN the
  //     browser refuses `window.close()` (`closeAccepted == false` keeps the delivered
  //     popup window open while the Prover endpoint itself is retired!).
  //   - `succeeded == false` (`REQ-CCDP-08A`, `prover.ts:249-261`):
  //     sends `MsgCeremonyFailed` and requests `window.close()` (`closeAccepted == true`
  //     emits `CtrlDocumentDeparted` & closes popup; `closeAccepted == false` keeps
  //     popup open and endpoint alive when browser refuses closure).
  action proverFinishProving(succeeded: bool, closeAccepted: bool): bool = all {
    popupDoc == DocProverIsolated,
    popupProvingInFlight,
    not(popupEnded),
    popupPort != -1,
    succeeded implies (opHasState(popupOps, "notary", "finished") and opHasState(popupOps, "zk", "finished")),
    val ch = ports.get(popupPort)
    all {
      ch.popupOpen,
      popupProvingInFlight' = false,
      popupEnded' = true,
      if (succeeded) all {
        ports' = ports.put(popupPort, {
          ...sendFromPopupList(ch, [MsgIdentityProof, CtrlDocumentDeparted]),
          popupOpen: false
        }),
        popupDoc' = if (closeAccepted) DocClosed else popupDoc,
        popupOrigin' = if (closeAccepted) "" else popupOrigin,
        popupGen' = if (closeAccepted) popupGen + 1 else popupGen,
        popupPort' = -1,
        popupPortStarted' = false,
        proverProofPort' = popupPort,
        proverProofOps' = popupOps,
        appOpenerHandleAlive' = if (closeAccepted) false else appOpenerHandleAlive
      } else if (closeAccepted) all {
        ports' = ports.put(popupPort, {
          ...sendFromPopupList(ch, [MsgCeremonyFailed, CtrlDocumentDeparted]),
          popupOpen: false
        }),
        popupDoc' = DocClosed,
        popupOrigin' = "",
        popupGen' = popupGen + 1,
        popupPort' = -1,
        popupPortStarted' = false,
        proverProofPort' = proverProofPort,
        proverProofOps' = proverProofOps,
        appOpenerHandleAlive' = false
      } else all {
        // Browser refused closure under REQ-CCDP-08A
        ports' = ports.put(popupPort, sendFromPopup(ch, MsgCeremonyFailed)),
        popupDoc' = popupDoc,
        popupOrigin' = popupOrigin,
        popupGen' = popupGen,
        popupPort' = popupPort,
        popupPortStarted' = popupPortStarted,
        proverProofPort' = proverProofPort,
        proverProofOps' = proverProofOps,
        appOpenerHandleAlive' = appOpenerHandleAlive
      }
    },
    // unchanged
    appOrigin' = appOrigin, appPhase' = appPhase, appOutcome' = appOutcome,
    appConnClosed' = appConnClosed, appSettleCount' = appSettleCount,
    appActivePort' = appActivePort, appPendingPort' = appPendingPort,
    appPendingGraceExpired' = appPendingGraceExpired,
    appRetiredPorts' = appRetiredPorts,
    appPendingAuthNav' = appPendingAuthNav, appAuthDoneSeen' = appAuthDoneSeen,
    appProverFallbackSeen' = appProverFallbackSeen,
    appProvingObs' = appProvingObs,
    appProveSentCount' = appProveSentCount, nextAppSeq' = nextAppSeq,
    popupIsolated' = popupIsolated, popupReturnKind' = popupReturnKind,
    popupAllowedAppOrigin' = popupAllowedAppOrigin,
    popupProverConsumedReturn' = popupProverConsumedReturn,
    popupOps' = popupOps,
    popupKeeperChecked' = popupKeeperChecked, popupFallbackDone' = popupFallbackDone,
    popupPrefetchWorkerReady' = popupPrefetchWorkerReady,
    popupPrefetchSent' = popupPrefetchSent, popupStartedSent' = popupStartedSent,
    hsReq' = hsReq, nextPortId' = nextPortId, swKeeper' = swKeeper,
    phaseHistory' = phaseHistory, proverGateOrigin' = proverGateOrigin,
    terminalDeliveryOrigin' = terminalDeliveryOrigin,
    appProveSentOrigins' = appProveSentOrigins,
    lastRetiredPreState' = noRetiredPreState,
    retiredDeliveryCount' = retiredDeliveryCount,
    popupSawProveRequest' = popupSawProveRequest,
    proverReturnAdmittedTriggered' = proverReturnAdmittedTriggered,
    credentialHandoffs' = credentialHandoffs, proverDeliveries' = proverDeliveries,
    outcomeHistory' = outcomeHistory, dupKeepTriggered' = dupKeepTriggered,
    keeperExpiredTriggered' = keeperExpiredTriggered,
    keeperPolicyMismatchTriggered' = keeperPolicyMismatchTriggered,
    fallbackUnavailableTriggered' = fallbackUnavailableTriggered,
    refusalTerminatedTriggered' = refusalTerminatedTriggered,
    lostAtNavTriggered' = lostAtNavTriggered,
    navRefusedTriggered' = navRefusedTriggered,
    windowLossDetectedTriggered' = windowLossDetectedTriggered,
    activeDupAbortedTriggered' = activeDupAbortedTriggered,
    postTerminalDupIgnoredTriggered' = postTerminalDupIgnoredTriggered,
    decoderClosedTriggered' = decoderClosedTriggered,
    bridgeResultRejectedTriggered' = bridgeResultRejectedTriggered,
    nextClaimToken' = nextClaimToken,
    popupClaimToken' = popupClaimToken,
    keeperClaimAudit' = clearJustRejected(keeperClaimAudit)
  }

  // --- Adversarial & Asynchronous Race Actions ------------------------------

  action openerNavigatesToEvilOrigin: bool = all {
    appOrigin == "app",
    appOutcome == OutcomeNone,
    popupDoc != DocClosed,
    appOrigin' = "evil_app",
    // unchanged
    appPhase' = appPhase, appOutcome' = appOutcome,
    appConnClosed' = appConnClosed, appSettleCount' = appSettleCount,
    appActivePort' = appActivePort, appPendingPort' = appPendingPort,
    appPendingGraceExpired' = appPendingGraceExpired,
    appRetiredPorts' = appRetiredPorts, appOpenerHandleAlive' = appOpenerHandleAlive,
    appPendingAuthNav' = appPendingAuthNav, appAuthDoneSeen' = appAuthDoneSeen,
    appProverFallbackSeen' = appProverFallbackSeen,
    appProvingObs' = appProvingObs,
    appProveSentCount' = appProveSentCount, nextAppSeq' = nextAppSeq,
    popupDoc' = popupDoc, popupOrigin' = popupOrigin, popupGen' = popupGen,
    popupIsolated' = popupIsolated,
    popupPort' = popupPort, popupPortStarted' = popupPortStarted,
    popupReturnKind' = popupReturnKind,
    popupAllowedAppOrigin' = popupAllowedAppOrigin,
    popupProverConsumedReturn' = popupProverConsumedReturn,
    popupProvingInFlight' = popupProvingInFlight,
    popupEnded' = popupEnded, popupOps' = popupOps,
    popupKeeperChecked' = popupKeeperChecked, popupFallbackDone' = popupFallbackDone,
    popupPrefetchWorkerReady' = popupPrefetchWorkerReady,
    popupPrefetchSent' = popupPrefetchSent, popupStartedSent' = popupStartedSent,
    hsReq' = hsReq, nextPortId' = nextPortId, ports' = ports, swKeeper' = swKeeper,
    phaseHistory' = phaseHistory, proverGateOrigin' = proverGateOrigin,
    terminalDeliveryOrigin' = terminalDeliveryOrigin,
    appProveSentOrigins' = appProveSentOrigins,
    lastRetiredPreState' = noRetiredPreState,
    retiredDeliveryCount' = retiredDeliveryCount,
    popupSawProveRequest' = popupSawProveRequest,
    proverReturnAdmittedTriggered' = proverReturnAdmittedTriggered,
    proverProofPort' = proverProofPort,
    proverProofOps' = proverProofOps,
    credentialHandoffs' = credentialHandoffs, proverDeliveries' = proverDeliveries,
    outcomeHistory' = outcomeHistory, dupKeepTriggered' = dupKeepTriggered,
    keeperExpiredTriggered' = keeperExpiredTriggered,
    keeperPolicyMismatchTriggered' = keeperPolicyMismatchTriggered,
    fallbackUnavailableTriggered' = fallbackUnavailableTriggered,
    refusalTerminatedTriggered' = refusalTerminatedTriggered,
    lostAtNavTriggered' = lostAtNavTriggered,
    navRefusedTriggered' = navRefusedTriggered,
    windowLossDetectedTriggered' = windowLossDetectedTriggered,
    activeDupAbortedTriggered' = activeDupAbortedTriggered,
    postTerminalDupIgnoredTriggered' = postTerminalDupIgnoredTriggered,
    decoderClosedTriggered' = decoderClosedTriggered,
    bridgeResultRejectedTriggered' = bridgeResultRejectedTriggered,
    nextClaimToken' = nextClaimToken,
    popupClaimToken' = popupClaimToken,
    keeperClaimAudit' = clearJustRejected(keeperClaimAudit)
  }

  // Adversarial Bridge re-entry during `PhaseProving` (modeling the lost-`pagehide`
  // edge case where the departing Prover's `CtrlDocumentDeparted` did not close the
  // connection before Bridge re-entered): closes the departing Prover's port end,
  // clears Prover's private return/op state, and allows Bridge to authenticate via
  // the real 3-step handshake and try delivering forged `MsgIdentityProof` or
  // `MsgUserDenied` during `PhaseProving` (`ceremony.test.ts:993-1003`)!
  action popupNavigatesToBridgeDuringProving: bool = all {
    appPhase == PhaseProving,
    appOutcome == OutcomeNone,
    not(appConnClosed),
    appOpenerHandleAlive,
    popupDoc == DocProverIsolated,
    popupDoc' = DocCallback,
    popupClaimToken' = 0,
    nextClaimToken' = nextClaimToken,
    keeperClaimAudit' = clearJustRejected(keeperClaimAudit),
    popupOrigin' = "bridge",
    popupGen' = popupGen + 1,
    popupIsolated' = false,
    popupPort' = -1,
    popupPortStarted' = false,
    popupReturnKind' = RetNone,
    popupProverConsumedReturn' = true,
    popupProvingInFlight' = false,
    popupEnded' = false,
    popupOps' = Map(),
    popupStartedSent' = false,
    popupSawProveRequest' = false,
    ports' = if (popupPort != -1 and ports.keys().contains(popupPort))
      val pch = ports.get(popupPort)
      ports.put(popupPort, { ...pch, popupOpen: false })
    else
      ports,
    // unchanged
    appOrigin' = appOrigin, appPhase' = appPhase, appOutcome' = appOutcome,
    appConnClosed' = appConnClosed, appSettleCount' = appSettleCount,
    appActivePort' = appActivePort, appPendingPort' = appPendingPort,
    appPendingGraceExpired' = appPendingGraceExpired,
    appRetiredPorts' = appRetiredPorts, appOpenerHandleAlive' = appOpenerHandleAlive,
    appPendingAuthNav' = appPendingAuthNav, appAuthDoneSeen' = appAuthDoneSeen,
    appProverFallbackSeen' = appProverFallbackSeen,
    appProvingObs' = appProvingObs,
    appProveSentCount' = appProveSentCount, nextAppSeq' = nextAppSeq,
    popupAllowedAppOrigin' = popupAllowedAppOrigin,
    popupKeeperChecked' = popupKeeperChecked, popupFallbackDone' = popupFallbackDone,
    popupPrefetchWorkerReady' = popupPrefetchWorkerReady,
    popupPrefetchSent' = popupPrefetchSent,
    hsReq' = hsReq, nextPortId' = nextPortId, swKeeper' = swKeeper,
    phaseHistory' = phaseHistory, proverGateOrigin' = proverGateOrigin,
    terminalDeliveryOrigin' = terminalDeliveryOrigin,
    appProveSentOrigins' = appProveSentOrigins,
    lastRetiredPreState' = noRetiredPreState,
    retiredDeliveryCount' = retiredDeliveryCount,
    proverReturnAdmittedTriggered' = proverReturnAdmittedTriggered,
    proverProofPort' = proverProofPort,
    proverProofOps' = proverProofOps,
    credentialHandoffs' = credentialHandoffs, proverDeliveries' = proverDeliveries,
    outcomeHistory' = outcomeHistory, dupKeepTriggered' = dupKeepTriggered,
    keeperExpiredTriggered' = keeperExpiredTriggered,
    keeperPolicyMismatchTriggered' = keeperPolicyMismatchTriggered,
    fallbackUnavailableTriggered' = fallbackUnavailableTriggered,
    refusalTerminatedTriggered' = refusalTerminatedTriggered,
    lostAtNavTriggered' = lostAtNavTriggered,
    navRefusedTriggered' = navRefusedTriggered,
    windowLossDetectedTriggered' = windowLossDetectedTriggered,
    activeDupAbortedTriggered' = activeDupAbortedTriggered,
    postTerminalDupIgnoredTriggered' = postTerminalDupIgnoredTriggered,
    decoderClosedTriggered' = decoderClosedTriggered,
    bridgeResultRejectedTriggered' = bridgeResultRejectedTriggered
  }

  action bridgeForgesMessage(forgedMsg: PortMsg): bool = all {
    popupDoc == DocCallback,
    popupPort != -1,
    val ch = ports.get(popupPort)
    all {
      ch.popupOpen,
      ch.handshakeAcked,
      ch.popupToApp.length() < 3,
      ports' = ports.put(popupPort, sendFromPopup(ch, forgedMsg))
    },
    // unchanged
    appOrigin' = appOrigin, appPhase' = appPhase, appOutcome' = appOutcome,
    appConnClosed' = appConnClosed, appSettleCount' = appSettleCount,
    appActivePort' = appActivePort, appPendingPort' = appPendingPort,
    appPendingGraceExpired' = appPendingGraceExpired,
    appRetiredPorts' = appRetiredPorts, appOpenerHandleAlive' = appOpenerHandleAlive,
    appPendingAuthNav' = appPendingAuthNav, appAuthDoneSeen' = appAuthDoneSeen,
    appProverFallbackSeen' = appProverFallbackSeen,
    appProvingObs' = appProvingObs,
    appProveSentCount' = appProveSentCount, nextAppSeq' = nextAppSeq,
    popupDoc' = popupDoc, popupOrigin' = popupOrigin, popupGen' = popupGen,
    popupIsolated' = popupIsolated,
    popupPort' = popupPort, popupPortStarted' = popupPortStarted,
    popupReturnKind' = popupReturnKind,
    popupAllowedAppOrigin' = popupAllowedAppOrigin,
    popupProverConsumedReturn' = popupProverConsumedReturn,
    popupProvingInFlight' = popupProvingInFlight,
    popupEnded' = popupEnded, popupOps' = popupOps,
    popupKeeperChecked' = popupKeeperChecked, popupFallbackDone' = popupFallbackDone,
    popupPrefetchWorkerReady' = popupPrefetchWorkerReady,
    popupPrefetchSent' = popupPrefetchSent, popupStartedSent' = popupStartedSent,
    hsReq' = hsReq, nextPortId' = nextPortId, swKeeper' = swKeeper,
    phaseHistory' = phaseHistory, proverGateOrigin' = proverGateOrigin,
    terminalDeliveryOrigin' = terminalDeliveryOrigin,
    appProveSentOrigins' = appProveSentOrigins,
    lastRetiredPreState' = noRetiredPreState,
    retiredDeliveryCount' = retiredDeliveryCount,
    popupSawProveRequest' = popupSawProveRequest,
    proverReturnAdmittedTriggered' = proverReturnAdmittedTriggered,
    proverProofPort' = proverProofPort,
    proverProofOps' = proverProofOps,
    credentialHandoffs' = credentialHandoffs, proverDeliveries' = proverDeliveries,
    outcomeHistory' = outcomeHistory, dupKeepTriggered' = dupKeepTriggered,
    keeperExpiredTriggered' = keeperExpiredTriggered,
    keeperPolicyMismatchTriggered' = keeperPolicyMismatchTriggered,
    fallbackUnavailableTriggered' = fallbackUnavailableTriggered,
    refusalTerminatedTriggered' = refusalTerminatedTriggered,
    lostAtNavTriggered' = lostAtNavTriggered,
    navRefusedTriggered' = navRefusedTriggered,
    windowLossDetectedTriggered' = windowLossDetectedTriggered,
    activeDupAbortedTriggered' = activeDupAbortedTriggered,
    postTerminalDupIgnoredTriggered' = postTerminalDupIgnoredTriggered,
    decoderClosedTriggered' = decoderClosedTriggered,
    bridgeResultRejectedTriggered' = bridgeResultRejectedTriggered,
    nextClaimToken' = nextClaimToken,
    popupClaimToken' = popupClaimToken,
    keeperClaimAudit' = clearJustRejected(keeperClaimAudit)
  }

  // Malformed / wrong-direction frame on an open active carrier currently owned by
  // the loaded popup document (`popupPort == appActivePort`, ensuring neither a
  // departed document nor the Service Worker `PortKeeper` at `worker.ts:4-6` emits
  // frames; exercised BOTH before AND after ceremony settlement per `connection.ts:328-353`)!
  action popupSendMalformedMsg: bool = all {
    not(appConnClosed),
    appActivePort != -1,
    popupPort == appActivePort,
    ports.keys().contains(appActivePort),
    val ch = ports.get(appActivePort)
    all {
      ch.popupOpen,
      ch.handshakeAcked,
      ch.popupToApp.length() < 3,
      ports' = ports.put(appActivePort, sendFromPopup(ch, MsgMalformed))
    },
    // unchanged
    appOrigin' = appOrigin, appPhase' = appPhase, appOutcome' = appOutcome,
    appConnClosed' = appConnClosed, appSettleCount' = appSettleCount,
    appActivePort' = appActivePort, appPendingPort' = appPendingPort,
    appPendingGraceExpired' = appPendingGraceExpired,
    appRetiredPorts' = appRetiredPorts, appOpenerHandleAlive' = appOpenerHandleAlive,
    appPendingAuthNav' = appPendingAuthNav, appAuthDoneSeen' = appAuthDoneSeen,
    appProverFallbackSeen' = appProverFallbackSeen,
    appProvingObs' = appProvingObs,
    appProveSentCount' = appProveSentCount, nextAppSeq' = nextAppSeq,
    popupDoc' = popupDoc, popupOrigin' = popupOrigin, popupGen' = popupGen,
    popupIsolated' = popupIsolated,
    popupPort' = popupPort, popupPortStarted' = popupPortStarted,
    popupReturnKind' = popupReturnKind,
    popupAllowedAppOrigin' = popupAllowedAppOrigin,
    popupProverConsumedReturn' = popupProverConsumedReturn,
    popupProvingInFlight' = popupProvingInFlight,
    popupEnded' = popupEnded, popupOps' = popupOps,
    popupKeeperChecked' = popupKeeperChecked, popupFallbackDone' = popupFallbackDone,
    popupPrefetchWorkerReady' = popupPrefetchWorkerReady,
    popupPrefetchSent' = popupPrefetchSent, popupStartedSent' = popupStartedSent,
    hsReq' = hsReq, nextPortId' = nextPortId, swKeeper' = swKeeper,
    phaseHistory' = phaseHistory, proverGateOrigin' = proverGateOrigin,
    terminalDeliveryOrigin' = terminalDeliveryOrigin,
    appProveSentOrigins' = appProveSentOrigins,
    lastRetiredPreState' = noRetiredPreState,
    retiredDeliveryCount' = retiredDeliveryCount,
    popupSawProveRequest' = popupSawProveRequest,
    proverReturnAdmittedTriggered' = proverReturnAdmittedTriggered,
    proverProofPort' = proverProofPort,
    proverProofOps' = proverProofOps,
    credentialHandoffs' = credentialHandoffs, proverDeliveries' = proverDeliveries,
    outcomeHistory' = outcomeHistory, dupKeepTriggered' = dupKeepTriggered,
    keeperExpiredTriggered' = keeperExpiredTriggered,
    keeperPolicyMismatchTriggered' = keeperPolicyMismatchTriggered,
    fallbackUnavailableTriggered' = fallbackUnavailableTriggered,
    refusalTerminatedTriggered' = refusalTerminatedTriggered,
    lostAtNavTriggered' = lostAtNavTriggered,
    navRefusedTriggered' = navRefusedTriggered,
    windowLossDetectedTriggered' = windowLossDetectedTriggered,
    activeDupAbortedTriggered' = activeDupAbortedTriggered,
    postTerminalDupIgnoredTriggered' = postTerminalDupIgnoredTriggered,
    decoderClosedTriggered' = decoderClosedTriggered,
    bridgeResultRejectedTriggered' = bridgeResultRejectedTriggered,
    nextClaimToken' = nextClaimToken,
    popupClaimToken' = popupClaimToken,
    keeperClaimAudit' = clearJustRejected(keeperClaimAudit)
  }

  action retiredCarrierEmitsLateMessage(lateMsg: PortMsg): bool = {
    nondet pid = oneOf(appRetiredPorts)
    val ch = ports.get(pid)
    all {
      ch.popupToApp.length() < 2,
      ports' = ports.put(pid, sendFromPopup(ch, lateMsg)),
      // unchanged
      appOrigin' = appOrigin, appPhase' = appPhase, appOutcome' = appOutcome,
      appConnClosed' = appConnClosed, appSettleCount' = appSettleCount,
      appActivePort' = appActivePort, appPendingPort' = appPendingPort,
      appPendingGraceExpired' = appPendingGraceExpired,
      appRetiredPorts' = appRetiredPorts, appOpenerHandleAlive' = appOpenerHandleAlive,
      appPendingAuthNav' = appPendingAuthNav, appAuthDoneSeen' = appAuthDoneSeen,
      appProverFallbackSeen' = appProverFallbackSeen,
      appProvingObs' = appProvingObs,
      appProveSentCount' = appProveSentCount, nextAppSeq' = nextAppSeq,
      popupDoc' = popupDoc, popupOrigin' = popupOrigin, popupGen' = popupGen,
      popupIsolated' = popupIsolated,
      popupPort' = popupPort, popupPortStarted' = popupPortStarted,
      popupReturnKind' = popupReturnKind,
      popupAllowedAppOrigin' = popupAllowedAppOrigin,
      popupProverConsumedReturn' = popupProverConsumedReturn,
      popupProvingInFlight' = popupProvingInFlight,
      popupEnded' = popupEnded, popupOps' = popupOps,
      popupKeeperChecked' = popupKeeperChecked, popupFallbackDone' = popupFallbackDone,
      popupPrefetchWorkerReady' = popupPrefetchWorkerReady,
      popupPrefetchSent' = popupPrefetchSent, popupStartedSent' = popupStartedSent,
      hsReq' = hsReq, nextPortId' = nextPortId, swKeeper' = swKeeper,
      phaseHistory' = phaseHistory, proverGateOrigin' = proverGateOrigin,
      terminalDeliveryOrigin' = terminalDeliveryOrigin,
      appProveSentOrigins' = appProveSentOrigins,
      lastRetiredPreState' = noRetiredPreState,
    retiredDeliveryCount' = retiredDeliveryCount,
    popupSawProveRequest' = popupSawProveRequest,
    proverReturnAdmittedTriggered' = proverReturnAdmittedTriggered,
    proverProofPort' = proverProofPort,
    proverProofOps' = proverProofOps,
      credentialHandoffs' = credentialHandoffs, proverDeliveries' = proverDeliveries,
      outcomeHistory' = outcomeHistory, dupKeepTriggered' = dupKeepTriggered,
      keeperExpiredTriggered' = keeperExpiredTriggered,
      keeperPolicyMismatchTriggered' = keeperPolicyMismatchTriggered,
      fallbackUnavailableTriggered' = fallbackUnavailableTriggered,
      refusalTerminatedTriggered' = refusalTerminatedTriggered,
      lostAtNavTriggered' = lostAtNavTriggered,
      navRefusedTriggered' = navRefusedTriggered,
      windowLossDetectedTriggered' = windowLossDetectedTriggered,
      activeDupAbortedTriggered' = activeDupAbortedTriggered,
      postTerminalDupIgnoredTriggered' = postTerminalDupIgnoredTriggered,
      decoderClosedTriggered' = decoderClosedTriggered,
      bridgeResultRejectedTriggered' = bridgeResultRejectedTriggered,
      nextClaimToken' = nextClaimToken,
      popupClaimToken' = popupClaimToken,
      keeperClaimAudit' = clearJustRejected(keeperClaimAudit)
    }
  }

  // Application cancels locally (`ceremony.ts:301-310`, `connection.ts:651-667`)
  action appLocalCancel: bool = all {
    appOrigin == "app",
    appOutcome == OutcomeNone,
    val closedPending = closePortAppSide(ports, appPendingPort)
    val retiredSet = appRetiredPorts
      .union(if (appActivePort != -1) Set(appActivePort) else Set())
      .union(if (appPendingPort != -1) Set(appPendingPort) else Set())
    all {
      appPhase' = PhaseTerminal,
      appOutcome' = OutcomeFailed,
      appConnClosed' = true,
      appSettleCount' = appSettleCount + 1,
      appActivePort' = -1,
      appPendingPort' = -1,
      appPendingGraceExpired' = false,
      appRetiredPorts' = retiredSet,
      appPendingAuthNav' = false,
      phaseHistory' = phaseHistory.append(PhaseTerminal),
      outcomeHistory' = outcomeHistory.append(OutcomeFailed),
      nextClaimToken' = nextClaimToken,
      keeperClaimAudit' = clearJustRejected(keeperClaimAudit),
      if (appOpenerHandleAlive) all {
        popupDoc' = DocClosed,
        popupOrigin' = "",
        popupGen' = popupGen + 1,
        popupPort' = -1,
        popupPortStarted' = false,
        popupClaimToken' = 0,
        popupReturnKind' = RetNone,
        popupProvingInFlight' = false,
        popupEnded' = true,
        popupOps' = Map(),
        appOpenerHandleAlive' = false,
        ports' = if (appActivePort != -1 and closedPending.keys().contains(appActivePort))
          val ch = closedPending.get(appActivePort)
          closedPending.put(appActivePort, { ...ch, appOpen: false, popupOpen: false })
        else
          closedPending
      } else all {
        popupDoc' = popupDoc,
        popupOrigin' = popupOrigin,
        popupGen' = popupGen,
        popupPort' = popupPort,
        popupPortStarted' = popupPortStarted,
        popupClaimToken' = popupClaimToken,
        popupReturnKind' = popupReturnKind,
        popupProvingInFlight' = popupProvingInFlight,
        popupEnded' = popupEnded,
        popupOps' = popupOps,
        appOpenerHandleAlive' = appOpenerHandleAlive,
        // Detached active port stays `appOpen: true` while `CtrlClosePopup` is in
        // flight (`connection.ts:186-196, 655-658`, `connection.test.ts:1442-1464`)
        // until departure closes it cleanly!
        ports' = if (appActivePort != -1 and closedPending.keys().contains(appActivePort))
          val ch = closedPending.get(appActivePort)
          closedPending.put(appActivePort, sendFromApp(ch, CtrlClosePopup))
        else
          closedPending
      }
    },
    // unchanged
    appOrigin' = appOrigin,
    appAuthDoneSeen' = appAuthDoneSeen,
    appProverFallbackSeen' = appProverFallbackSeen,
    appProvingObs' = appProvingObs,
    appProveSentCount' = appProveSentCount, nextAppSeq' = nextAppSeq,
    popupIsolated' = popupIsolated,
    popupAllowedAppOrigin' = popupAllowedAppOrigin,
    popupProverConsumedReturn' = popupProverConsumedReturn,
    popupKeeperChecked' = popupKeeperChecked, popupFallbackDone' = popupFallbackDone,
    popupPrefetchWorkerReady' = popupPrefetchWorkerReady,
    popupPrefetchSent' = popupPrefetchSent, popupStartedSent' = popupStartedSent,
    hsReq' = hsReq, nextPortId' = nextPortId, swKeeper' = swKeeper,
    proverGateOrigin' = proverGateOrigin,
    terminalDeliveryOrigin' = terminalDeliveryOrigin,
    appProveSentOrigins' = appProveSentOrigins,
    lastRetiredPreState' = noRetiredPreState,
    retiredDeliveryCount' = retiredDeliveryCount,
    popupSawProveRequest' = popupSawProveRequest,
    proverReturnAdmittedTriggered' = proverReturnAdmittedTriggered,
    proverProofPort' = proverProofPort,
    proverProofOps' = proverProofOps,
    credentialHandoffs' = credentialHandoffs, proverDeliveries' = proverDeliveries,
    dupKeepTriggered' = dupKeepTriggered,
    keeperExpiredTriggered' = keeperExpiredTriggered,
    keeperPolicyMismatchTriggered' = keeperPolicyMismatchTriggered,
    fallbackUnavailableTriggered' = fallbackUnavailableTriggered,
    refusalTerminatedTriggered' = refusalTerminatedTriggered,
    lostAtNavTriggered' = lostAtNavTriggered,
    navRefusedTriggered' = navRefusedTriggered,
    windowLossDetectedTriggered' = windowLossDetectedTriggered,
    activeDupAbortedTriggered' = activeDupAbortedTriggered,
    postTerminalDupIgnoredTriggered' = postTerminalDupIgnoredTriggered,
    decoderClosedTriggered' = decoderClosedTriggered,
    bridgeResultRejectedTriggered' = bridgeResultRejectedTriggered
  }

  // User closes popup abruptly (`onPageHide` -> `connection.ts:748-751`, `prover.ts:95-100`)
  action popupUserClose: bool = all {
    popupDoc != DocClosed,
    popupDoc' = DocClosed,
    popupOrigin' = "",
    popupGen' = popupGen + 1,
    popupPort' = -1,
    popupPortStarted' = false,
    popupClaimToken' = 0,
    nextClaimToken' = nextClaimToken,
    keeperClaimAudit' = clearJustRejected(keeperClaimAudit),
    popupReturnKind' = RetNone,
    popupProvingInFlight' = false,
    popupEnded' = true,
    popupOps' = Map(),
    appOpenerHandleAlive' = false,
    ports' = if (popupPort != -1 and ports.keys().contains(popupPort))
      val ch = ports.get(popupPort)
      ports.put(popupPort, {
        ...sendFromPopup(ch, CtrlDocumentDeparted),
        popupOpen: false
      })
    else
      ports,
    // unchanged
    appOrigin' = appOrigin, appPhase' = appPhase, appOutcome' = appOutcome,
    appConnClosed' = appConnClosed, appSettleCount' = appSettleCount,
    appActivePort' = appActivePort, appPendingPort' = appPendingPort,
    appPendingGraceExpired' = appPendingGraceExpired,
    appRetiredPorts' = appRetiredPorts,
    appPendingAuthNav' = appPendingAuthNav, appAuthDoneSeen' = appAuthDoneSeen,
    appProverFallbackSeen' = appProverFallbackSeen,
    appProvingObs' = appProvingObs,
    appProveSentCount' = appProveSentCount, nextAppSeq' = nextAppSeq,
    popupIsolated' = popupIsolated,
    popupAllowedAppOrigin' = popupAllowedAppOrigin,
    popupProverConsumedReturn' = popupProverConsumedReturn,
    popupKeeperChecked' = popupKeeperChecked, popupFallbackDone' = popupFallbackDone,
    popupPrefetchWorkerReady' = popupPrefetchWorkerReady,
    popupPrefetchSent' = popupPrefetchSent, popupStartedSent' = popupStartedSent,
    hsReq' = hsReq, nextPortId' = nextPortId, swKeeper' = swKeeper,
    phaseHistory' = phaseHistory, proverGateOrigin' = proverGateOrigin,
    terminalDeliveryOrigin' = terminalDeliveryOrigin,
    appProveSentOrigins' = appProveSentOrigins,
    lastRetiredPreState' = noRetiredPreState,
    retiredDeliveryCount' = retiredDeliveryCount,
    popupSawProveRequest' = popupSawProveRequest,
    proverReturnAdmittedTriggered' = proverReturnAdmittedTriggered,
    proverProofPort' = proverProofPort,
    proverProofOps' = proverProofOps,
    credentialHandoffs' = credentialHandoffs, proverDeliveries' = proverDeliveries,
    outcomeHistory' = outcomeHistory, dupKeepTriggered' = dupKeepTriggered,
    keeperExpiredTriggered' = keeperExpiredTriggered,
    keeperPolicyMismatchTriggered' = keeperPolicyMismatchTriggered,
    fallbackUnavailableTriggered' = fallbackUnavailableTriggered,
    refusalTerminatedTriggered' = refusalTerminatedTriggered,
    lostAtNavTriggered' = lostAtNavTriggered,
    navRefusedTriggered' = navRefusedTriggered,
    windowLossDetectedTriggered' = windowLossDetectedTriggered,
    activeDupAbortedTriggered' = activeDupAbortedTriggered,
    postTerminalDupIgnoredTriggered' = postTerminalDupIgnoredTriggered,
    decoderClosedTriggered' = decoderClosedTriggered,
    bridgeResultRejectedTriggered' = bridgeResultRejectedTriggered
  }

  // --- Next-State Relations (Pure CCDP — generic started-port FIFO separated!) ---

  action step = any {
    popupSendHandshakeReq,
    openerSendHandshakePort,
    popupVerifyAndEchoPort,
    popupRefuseHonestPending,
    appCompleteHandshake,
    prefetchRegisterAndDispatch,
    prefetchFinish,
    prefetchFailBeforeConnect(true),
    prefetchFailBeforeConnect(false),
    prefetchFail(true),
    prefetchFail(false),
    appNavigateAwayToOAuth(false),
    appNavigateAwayToOAuth(true),
    oauthSeversOpenerHandle,
    appPendingHandshakeGraceExpire,
    appPendingHandshakeTimeout,
    appDetectWindowLost,
    oauthRedirectToCallback(RetAccepted),
    oauthRedirectToCallback(RetDenied),
    oauthRedirectToCallback(RetInvalid),
    callbackFailNoOpener,
    callbackFailHandshakeTimeout,
    openerCauseClose(true),
    openerCauseClose(false),
    callbackSendCeremonyFailed(true),
    callbackSendCeremonyFailed(false),
    callbackHandoffToProver(true),
    callbackHandoffToProver(false),
    proverCheckKeeperEmpty,
    proverFailFallbackUnavailable(true),
    proverFailFallbackUnavailable(false),
    proverUnisolatedKeepFail(true),
    proverUnisolatedKeepFail(false),
    proverUnisolatedKeepAndLeave,
    competingDuplicateKeep,
    swKeeperExpire,
    proverReloadWithDifferentPolicy,
    proverFallbackLoad(true),
    proverFallbackLoad(false),
    rogueSameOriginClaimWithoutCapability(0),
    rogueSameOriginClaimWithoutCapability(999),
    proverIsolatedClaimFromKeeper,
    proverEmitStarted,
    proverFailBeforeStarted(true),
    proverFailBeforeStarted(false),
    appReceive,
    adversarialSendProveIdentity,
    proverReceiveMsg(true),
    proverReceiveMsg(false),
    proverEmitOperationEvent("notary", "started"),
    proverEmitOperationEvent("notary", "finished"),
    proverEmitOperationEvent("zk", "started"),
    proverEmitOperationEvent("zk", "finished"),
    proverInjectsUnexpectedMsg(MsgUserDenied),
    proverFinishProving(true, true),
    proverFinishProving(true, false),
    proverFinishProving(false, true),
    proverFinishProving(false, false),
    openerNavigatesToEvilOrigin,
    popupNavigatesToBridgeDuringProving,
    bridgeForgesMessage(MsgProverStarted),
    bridgeForgesMessage(MsgIdentityProof),
    bridgeForgesMessage(MsgUserDenied),
    bridgeForgesMessage(MsgPrefetchDone),
    popupSendMalformedMsg,
    retiredCarrierEmitsLateMessage(MsgIdentityProof),
    retiredCarrierEmitsLateMessage(CtrlDocumentDeparted),
    appLocalCancel,
    popupUserClose
  }

  // Deep-state exploration step for `initAtProver` / `initAtProverReady`: defers
  // early aborts (`appLocalCancel`, `popupUserClose`, `popupSendMalformedMsg`
  // until `PhaseProving`, and `proverFailFallbackUnavailable` until handle loss;
  // live-opener timeout is enabled unconditionally in `step` and tested in Test 42)
  // while exploring Phase 3/4 fallback, PortKeeper keep-fail/dup/expiry/
  // policy-mismatch/fallback-unavailable, refusal, live timeout, TOCTOU,
  // before-ready failures, Bridge re-entry, and proving!
  action stepDeep = any {
    popupSendHandshakeReq,
    openerSendHandshakePort,
    popupVerifyAndEchoPort,
    popupRefuseHonestPending,
    appCompleteHandshake,
    appPendingHandshakeGraceExpire,
    appPendingHandshakeTimeout,
    appDetectWindowLost,
    openerCauseClose(true),
    openerCauseClose(false),
    proverCheckKeeperEmpty,
    all { not(appOpenerHandleAlive), proverFailFallbackUnavailable(true) },
    all { not(appOpenerHandleAlive), proverFailFallbackUnavailable(false) },
    proverUnisolatedKeepFail(true),
    proverUnisolatedKeepFail(false),
    proverUnisolatedKeepAndLeave,
    competingDuplicateKeep,
    swKeeperExpire,
    proverReloadWithDifferentPolicy,
    proverFallbackLoad(true),
    proverFallbackLoad(false),
    rogueSameOriginClaimWithoutCapability(0),
    rogueSameOriginClaimWithoutCapability(999),
    proverIsolatedClaimFromKeeper,
    proverEmitStarted,
    proverFailBeforeStarted(true),
    proverFailBeforeStarted(false),
    appReceive,
    adversarialSendProveIdentity,
    proverReceiveMsg(true),
    proverReceiveMsg(false),
    proverEmitOperationEvent("notary", "started"),
    proverEmitOperationEvent("notary", "finished"),
    proverEmitOperationEvent("zk", "started"),
    proverEmitOperationEvent("zk", "finished"),
    proverInjectsUnexpectedMsg(MsgUserDenied),
    proverFinishProving(true, true),
    proverFinishProving(true, false),
    proverFinishProving(false, true),
    proverFinishProving(false, false),
    openerNavigatesToEvilOrigin,
    popupNavigatesToBridgeDuringProving,
    bridgeForgesMessage(MsgIdentityProof),
    bridgeForgesMessage(MsgUserDenied),
    retiredCarrierEmitsLateMessage(MsgIdentityProof),
    retiredCarrierEmitsLateMessage(CtrlDocumentDeparted),
    all { appPhase == PhaseProving, popupSendMalformedMsg },
    all { appPhase == PhaseProving, appLocalCancel },
    all { appPhase == PhaseProving, popupUserClose }
  }

  // Standalone `@libid/popup` started-port FIFO step relation (`initTransportFifo`):
  // exercises ALL backlog split positions `0..6` (matching `nextAppSeq <= 6`),
  // sends while the port is held in `swKeeper`, repeated keep/claim cycles, and
  // zero-loss ordered delivery!
  action stepTransportFifo = any {
    transportEnqueueAuxMessage,
    transportStartedPortKeep(0),
    transportStartedPortKeep(1),
    transportStartedPortKeep(2),
    transportStartedPortKeep(3),
    transportStartedPortKeep(4),
    transportStartedPortKeep(5),
    transportStartedPortKeep(6),
    rogueSameOriginClaimWithoutCapability(0),
    rogueSameOriginClaimWithoutCapability(999),
    transportClaimFromKeeper,
    transportDeliverAux
  }

  // --- Safety Invariants (Direct State & History Predicates, Zero Dead Flags) ---

  // 1. REQ-CCDP-08 (and Application-ceremony single settlement under REQ-POPUP-FAIL-02)
  val inv_single_terminal_settlement =
    appSettleCount <= 1 and
    outcomeHistory.length() == appSettleCount and
    (appSettleCount == 0 implies appOutcome == OutcomeNone) and
    (appSettleCount == 1 implies (
      appOutcome != OutcomeNone and
      appPhase == PhaseTerminal and
      outcomeHistory == [appOutcome]
    ))

  // 2. REQ-DIST-03 / REQ-POPUP-CONT-07: Prover NEVER delivers to handler while unisolated
  val inv_no_delivery_before_isolation =
    proverDeliveries.indices().forall(i =>
      proverDeliveries[i].isolated and proverDeliveries[i].doc == DocProverIsolated
    )

  // 3. SP-CCDP-01 / REQ-CCDP-04: Credentials only handed to CCDP pinning "app",
  //    Prover never delivers on an "evil_app" port, and every installed Prover
  //    carrier matches the live `popupAllowedAppOrigin` policy!
  val inv_credential_origin_isolation =
    credentialHandoffs.indices().forall(i =>
      credentialHandoffs[i].destOrigin == "ccdp" and
      credentialHandoffs[i].allowedOrigin == "app"
    ) and
    proverDeliveries.indices().forall(i =>
      proverDeliveries[i].appOrigin == "app"
    ) and
    ((isProverDoc(popupDoc) and popupPort != -1) implies (
      ports.get(popupPort).appOrigin == "app" and
      ports.get(popupPort).appOrigin == popupAllowedAppOrigin
    ))

  // 4. REQ-CCDP-05..08: Legal step-by-step monotonic phase progression bound to live `appPhase`
  val inv_ccdp_phase_monotonicity =
    phaseHistory.length() > 0 and
    phaseHistory[0] == PhasePrefetch and
    phaseHistory[phaseHistory.length() - 1] == appPhase and
    phaseHistory.indices().forall(i =>
      i == 0 or legalPhaseStep(phaseHistory[i - 1], phaseHistory[i])
    )

  // 5. REQ-CCDP-05: Honest Application sends ProveIdentity at most once, strictly to CCDP origin,
  //    reconciled directly against committed `appSentMsgs` histories across all ports!
  val inv_prove_identity_at_most_once =
    val actualProveCount =
      ports.keys().fold(0, (acc, pid) => acc + countProveIdentity(ports.get(pid).appSentMsgs))
    actualProveCount <= 1 and
    appProveSentCount == actualProveCount and
    appProveSentOrigins.length() == appProveSentCount and
    appProveSentOrigins.indices().forall(i => appProveSentOrigins[i] == "ccdp") and
    ports.keys().forall(pid =>
      countProveIdentity(ports.get(pid).appSentMsgs) > 0 implies ports.get(pid).popupOrigin == "ccdp"
    )

  // 6. REQ-POPUP-DELIVER-01..06 / REQ-POPUP-CONT-06: Exact bidirectional FIFO
  //    prefix order on every port (App -> Popup across ALL frames including
  //    `CtrlClosePopup` via `popupReceivedMsgs` prefix of `appSentMsgs`, plus
  //    numeric `proverReceivedSeq` prefix of `appSentSeq`; AND Popup -> App via
  //    `appReceivedMsgs` prefix of `popupSentMsgs`), PLUS exact zero-loss message
  //    conservation (`delivered ++ kept_backlog ++ native_queue == sent`) on
  //    standalone preserved carriers (`DocTransportGeneric`)!
  val inv_fifo_delivery_order =
    ports.keys().forall(pid =>
      val ch = ports.get(pid)
      isPrefixOf(ch.proverReceivedSeq, ch.appSentSeq) and
      isPrefixOfMsg(ch.popupReceivedMsgs, ch.appSentMsgs) and
      isPrefixOfMsg(ch.appReceivedMsgs, ch.popupSentMsgs) and
      (popupDoc == DocTransportGeneric implies (
        val inFlight = if (swKeeper.present and swKeeper.portId == pid)
          swKeeper.backlog.concat(ch.appToPopup)
        else
          ch.appToPopup
        ch.proverReceivedSeq.concat(auxSeqs(inFlight)) == ch.appSentSeq
      ))
    )

  // 7. REQ-POPUP-CONTROL-08 / REQ-POPUP-LIFE-04: Non-tautological retired-carrier
  //    inertness comparing the captured pre-state (`lastRetiredPreState`) directly
  //    against the ACTUAL COMMITTED POST-STATE across ALL 16 Application state
  //    variables + live active/pending port openness (18 total committed properties)!
  val inv_retired_carriers_inert =
    not(appActivePort.in(appRetiredPorts)) and
    (appActivePort != -1 implies portAppOpen(ports, appActivePort)) and
    (appPendingPort != -1 implies portAppOpen(ports, appPendingPort)) and
    (appConnClosed implies (appActivePort == -1 and appPendingPort == -1)) and
    (lastRetiredPreState.present implies (
      appOrigin == lastRetiredPreState.origin and
      appPhase == lastRetiredPreState.phase and
      appOutcome == lastRetiredPreState.outcome and
      appConnClosed == lastRetiredPreState.connClosed and
      appSettleCount == lastRetiredPreState.settle and
      appActivePort == lastRetiredPreState.active and
      appPendingPort == lastRetiredPreState.pending and
      appPendingGraceExpired == lastRetiredPreState.graceExp and
      appRetiredPorts == lastRetiredPreState.retired and
      appOpenerHandleAlive == lastRetiredPreState.openerAlive and
      appPendingAuthNav == lastRetiredPreState.pendingAuthNav and
      appAuthDoneSeen == lastRetiredPreState.authDone and
      appProverFallbackSeen == lastRetiredPreState.fallback and
      appProvingObs == lastRetiredPreState.provingObs and
      appProveSentCount == lastRetiredPreState.prove and
      nextAppSeq == lastRetiredPreState.nextSeq and
      portAppOpen(ports, appActivePort) == lastRetiredPreState.activePortOpen and
      portAppOpen(ports, appPendingPort) == lastRetiredPreState.pendingPortOpen
    ))

  // 8. SP-POPUP-01 / REQ-CCDP-04 / sequence.ts:68-73 (split-origin deployment):
  //    Bridge can NEVER forge Prover gate, Proof, or UserDenied (even when re-entering
  //    during `PhaseProving`), and UserDenied NEVER succeeds after proving work began!
  val inv_no_bridge_forging_prover =
    ((appPhase == PhaseProving or appProveSentCount > 0) implies proverGateOrigin == "ccdp") and
    ((appOutcome == OutcomeProof or appOutcome == OutcomeDenied) implies terminalDeliveryOrigin == "ccdp") and
    (appOutcome == OutcomeDenied implies appProvingObs.keys().size() == 0)

  // 9. REQ-CCDP-06 / REQ-CCDP-08B / TEST-CCDP-08B (`specs/ccdp.md:875-884, 906-910, 1085-1088`):
  //    (a) `OutcomeProof` requires BOTH required notarized buckets (`"notary"` & `"zk"`)
  //        to have been observed `"finished"` on the CCDP channel.
  //    (b) Once Prover emits `MsgIdentityProof` on `proverProofPort`, BOTH required
  //        Prover operations (`"notary"` & `"zk"`) must be `"finished"` in `proverProofOps`
  //        (preserved across later `popupUserClose`)
  //        AND that Prover endpoint is retired (`not(popupOpen)` and `popupPort != proverProofPort`),
  //        even when the browser refuses `window.close()`!
  val inv_proof_completion_and_retirement =
    (appOutcome == OutcomeProof implies (
      opHasState(appProvingObs, "notary", "finished") and
      opHasState(appProvingObs, "zk", "finished")
    )) and
    (proverProofPort != -1 implies (
      opHasState(proverProofOps, "notary", "finished") and
      opHasState(proverProofOps, "zk", "finished") and
      ports.keys().contains(proverProofPort) and
      not(ports.get(proverProofPort).popupOpen) and
      popupPort != proverProofPort
    ))

  // 10. REQ-POPUP-CONT-01 / SP-POPUP-06 (`specs/popup-transport.md`):
  //     Every kept carrier binds a fresh positive per-hop capability; only the
  //     same-origin replacement document carries that capability; every claim
  //     presents the exact matching capability; and any rogue same-origin claim
  //     without the capability fails without mutating/evicting `swKeeper` or
  //     closing the kept port.
  val inv_keeper_claim_capability =
    (swKeeper.present implies (
      swKeeper.claimToken > 0 and
      swKeeper.claimToken < nextClaimToken
    )) and
    (popupClaimToken > 0 implies (
      popupClaimToken < nextClaimToken and
      (popupDoc == DocProverFallbackPending or
       popupDoc == DocProverIsolated or
       popupDoc == DocTransportGeneric) and
      (swKeeper.present implies popupClaimToken == swKeeper.claimToken)
    )) and
    keeperClaimAudit.claims.indices().forall(i =>
      val rec = keeperClaimAudit.claims[i]
      rec.keptToken > 0 and
      rec.presentedToken == rec.keptToken and
      rec.isReplacementDoc
    ) and
    (keeperClaimAudit.justRejected implies (
      swKeeper.present and
      swKeeper == keeperClaimAudit.preKeeper and
      ports.keys().contains(swKeeper.portId) and
      ports.get(swKeeper.portId).popupOpen == keeperClaimAudit.prePortOpen and
      popupPort != swKeeper.portId
    ))

  val inv_all = and(
    inv_single_terminal_settlement,
    inv_no_delivery_before_isolation,
    inv_credential_origin_isolation,
    inv_ccdp_phase_monotonicity,
    inv_prove_identity_at_most_once,
    inv_fifo_delivery_order,
    inv_retired_carriers_inert,
    inv_no_bridge_forging_prover,
    inv_proof_completion_and_retirement,
    inv_keeper_claim_capability
  )

  // --- Scripted Regression & Reachability Tests (55 total) ------------------

  // Test 1: Happy DIP path with worker dispatch, direct navigateAway, ignored
  // Prefetch departure, overlapping notary+zk ops, and REQ-CCDP-08B Proof + close
  run happyDipProofTest =
    init
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(prefetchRegisterAndDispatch)
      .then(prefetchFinish)
      .then(appReceive) // MsgPrefetchDone -> sets appPendingAuthNav
      .then(appNavigateAwayToOAuth(false)) // retires port 1, moves directly to DocAuth
      .then(retiredCarrierEmitsLateMessage(CtrlDocumentDeparted)) // Prefetch pagehide on retired port 1
      .then(appReceive) // silently ignored
      .then(oauthRedirectToCallback(RetAccepted))
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(callbackHandoffToProver(true))
      .then(appReceive) // MsgAuthDone -> expectDocument() retires Bridge port 2
      .then(proverCheckKeeperEmpty)
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(proverEmitStarted)
      .then(appReceive) // MsgProverStarted -> sends MsgProveIdentity(1)
      .then(proverReceiveMsg(true)) // admits RetAccepted -> popupProvingInFlight = true
      .then(proverEmitOperationEvent("notary", "started"))
      .then(proverEmitOperationEvent("zk", "started"))
      .then(appReceive) // notary started
      .then(appReceive) // overlapping zk started (`sequence.ts:96-117`)
      .then(proverEmitOperationEvent("notary", "finished"))
      .then(proverEmitOperationEvent("zk", "finished"))
      .then(appReceive) // notary finished
      .then(appReceive) // zk finished
      .then(proverFinishProving(true, true)) // REQ-CCDP-08B Proof + CtrlDocumentDeparted
      .then(appReceive) // MsgIdentityProof -> OutcomeProof BEFORE departure!
      .expect(appOutcome == OutcomeProof and not(appConnClosed))
      .then(appReceive) // CtrlDocumentDeparted -> closes transport, preserves OutcomeProof
      .expect(appOutcome == OutcomeProof and appSettleCount == 1 and appConnClosed and not(ports.get(3).popupOpen) and inv_all)

  // Test 2: Unisolated Prover -> Async PortKeeper -> COOP Fallback -> required ops -> Proof
  run isolationFallbackProofTest =
    init
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(prefetchRegisterAndDispatch).then(prefetchFinish).then(appReceive).then(appNavigateAwayToOAuth(false))
      .then(oauthRedirectToCallback(RetAccepted))
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(callbackHandoffToProver(false))
      .then(appReceive)
      .then(proverCheckKeeperEmpty)
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(proverUnisolatedKeepAndLeave)
      .then(proverFallbackLoad(true))
      .then(proverIsolatedClaimFromKeeper)
      .then(proverEmitStarted)
      .then(appReceive) // MsgProverFallback
      .then(appReceive) // MsgProverStarted
      .then(proverReceiveMsg(true))
      .then(proverEmitOperationEvent("notary", "started")).then(proverEmitOperationEvent("notary", "finished"))
      .then(proverEmitOperationEvent("zk", "started")).then(proverEmitOperationEvent("zk", "finished"))
      .then(appReceive).then(appReceive).then(appReceive).then(appReceive)
      .then(proverFinishProving(true, true))
      .then(appReceive) // MsgIdentityProof BEFORE departure!
      .expect(appOutcome == OutcomeProof and not(appConnClosed))
      .then(appReceive) // CtrlDocumentDeparted
      .expect(appOutcome == OutcomeProof and not(appOpenerHandleAlive) and appConnClosed and not(ports.get(3).popupOpen) and inv_all)

  // Test 3: Unisolated `/prover/fallback` discards carrier with ONLY CtrlDocumentDeparted
  run unisolatedFallbackRefusesDeliveryTest =
    init
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(prefetchRegisterAndDispatch).then(prefetchFinish).then(appReceive).then(appNavigateAwayToOAuth(false))
      .then(oauthRedirectToCallback(RetAccepted))
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(callbackHandoffToProver(false))
      .then(appReceive)
      .then(proverCheckKeeperEmpty)
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(proverUnisolatedKeepAndLeave)
      .then(proverFallbackLoad(false)) // STILL unisolated -> CtrlDocumentDeparted ONLY
      .then(appReceive) // CtrlDocumentDeparted -> OutcomeFailed + appConnClosed
      .expect(popupDoc == DocClosed and popupReturnKind == RetNone and popupEnded and proverDeliveries.length() == 0 and appOutcome == OutcomeFailed and appConnClosed and inv_all)

  // Test 4: Opener-navigation TOCTOU actively triggers Prover refusal (`REQ-CCDP-04`)
  run openerToctouActivelyRefusedTest =
    init
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(prefetchRegisterAndDispatch).then(prefetchFinish).then(appReceive).then(appNavigateAwayToOAuth(false))
      .then(oauthRedirectToCallback(RetAccepted))
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(callbackHandoffToProver(true))
      .then(appReceive)
      .then(openerNavigatesToEvilOrigin)
      .then(proverCheckKeeperEmpty)
      .then(popupSendHandshakeReq)
      .then(openerSendHandshakePort)
      .then(popupVerifyAndEchoPort)
      .expect(popupDoc == DocClosed and popupPort == -1 and popupEnded and popupReturnKind == RetNone and proverDeliveries.length() == 0 and inv_all)

  // Test 5: Bridge forging MsgProverStarted in PhaseAuth fails ceremony, keeps transport open
  run bridgeForgingProverGateRejectedTest =
    init
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(prefetchRegisterAndDispatch).then(prefetchFinish).then(appReceive).then(appNavigateAwayToOAuth(false))
      .then(oauthRedirectToCallback(RetAccepted))
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(bridgeForgesMessage(MsgProverStarted))
      .then(appReceive) // rejects forged gate -> OutcomeFailed, transport stays open
      .expect(appOutcome == OutcomeFailed and not(appConnClosed) and appProveSentCount == 0)
      .then(bridgeForgesMessage(MsgIdentityProof))
      .then(appReceive) // inert after settlement
      .expect(appOutcome == OutcomeFailed and appSettleCount == 1 and not(appConnClosed) and inv_all)

  // Test 6: Bridge re-entering during PhaseProving and sending MsgIdentityProof is REJECTED (`ceremony.test.ts:993-1003`)
  run bridgeForgesProofInProvingRejectedTest =
    init
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(prefetchRegisterAndDispatch).then(prefetchFinish).then(appReceive).then(appNavigateAwayToOAuth(false))
      .then(oauthRedirectToCallback(RetAccepted))
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(callbackHandoffToProver(true)).then(appReceive)
      .then(proverCheckKeeperEmpty)
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(proverEmitStarted)
      .then(appReceive) // PhaseProving!
      .then(popupNavigatesToBridgeDuringProving)
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(bridgeForgesMessage(MsgIdentityProof))
      .then(appReceive) // MUST reject Bridge result during PhaseProving!
      .expect(bridgeResultRejectedTriggered and appOutcome == OutcomeFailed and not(appConnClosed) and inv_all)

  // Test 7: Bridge re-entering during PhaseProving and sending MsgUserDenied is REJECTED (`ceremony.test.ts:993-1003`)
  run bridgeForgesDenialInProvingRejectedTest =
    init
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(prefetchRegisterAndDispatch).then(prefetchFinish).then(appReceive).then(appNavigateAwayToOAuth(false))
      .then(oauthRedirectToCallback(RetAccepted))
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(callbackHandoffToProver(true)).then(appReceive)
      .then(proverCheckKeeperEmpty)
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(proverEmitStarted)
      .then(appReceive) // PhaseProving!
      .then(popupNavigatesToBridgeDuringProving)
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(bridgeForgesMessage(MsgUserDenied))
      .then(appReceive) // MUST reject Bridge denial during PhaseProving!
      .expect(bridgeResultRejectedTriggered and appOutcome == OutcomeFailed and not(appConnClosed) and inv_all)

  // Test 8: Standalone `@libid/popup` generic started-port FIFO & zero-loss conservation:
  // pre-keep backlog `[1, 2]` ++ pre-keep native `[3]` ++ in-keeper send `[4]` while
  // `swKeeper.present` (cf. `connection.test.ts:1253-1271`, which sends right after
  // navigation initiation) = `[1, 2, 3, 4]`!
  run transportFifoStartedPortKeepTest =
    initTransportFifo
      .then(transportEnqueueAuxMessage) // seq 1 (drained into backlog)
      .then(transportEnqueueAuxMessage) // seq 2 (drained into backlog)
      .then(transportEnqueueAuxMessage) // seq 3 (stays in native MessagePort queue)
      .then(transportStartedPortKeep(2))
      .expect(swKeeper.present and swKeeper.backlog.length() == 2)
      .then(transportEnqueueAuxMessage) // seq 4 (sent while PortKeeper holds port!)
      .then(transportClaimFromKeeper)
      .then(transportDeliverAux) // 1
      .then(transportDeliverAux) // 2
      .then(transportDeliverAux) // 3
      .then(transportDeliverAux) // 4
      .expect(ports.get(1).proverReceivedSeq == [1, 2, 3, 4] and inv_all)

  // Test 9: Duplicate-keep teardown (`worker.ts:125-134`) departs BOTH ports
  run duplicateKeepTeardownTest =
    init
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(prefetchRegisterAndDispatch).then(prefetchFinish).then(appReceive).then(appNavigateAwayToOAuth(false))
      .then(oauthRedirectToCallback(RetAccepted))
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(callbackHandoffToProver(false)).then(appReceive)
      .then(proverCheckKeeperEmpty)
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(proverUnisolatedKeepAndLeave)
      .then(competingDuplicateKeep)
      .then(appReceive).then(appReceive)
      .expect(dupKeepTriggered and not(swKeeper.present) and appOutcome == OutcomeFailed and appConnClosed and inv_all)

  // Test 10: Honest-side CtrlRefuse terminates connection cleanly (`port.ts:122-128`, `connection.ts:434-437`)
  run honestHandshakeRefusalTerminatesTest =
    init
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(prefetchRegisterAndDispatch).then(prefetchFinish).then(appReceive).then(appNavigateAwayToOAuth(false))
      .then(oauthRedirectToCallback(RetAccepted))
      .then(popupSendHandshakeReq).then(openerSendHandshakePort)
      .then(popupRefuseHonestPending)
      .then(appCompleteHandshake)
      .expect(refusalTerminatedTriggered and popupEnded and popupReturnKind == RetNone and appConnClosed and appOutcome == OutcomeFailed and inv_all)

  // Test 11: PortKeeper origin-revalidation mismatch terminates endpoint (`connection.ts:308-313`)
  run keeperPolicyMismatchTerminatesTest =
    init
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(prefetchRegisterAndDispatch).then(prefetchFinish).then(appReceive).then(appNavigateAwayToOAuth(false))
      .then(oauthRedirectToCallback(RetAccepted))
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(callbackHandoffToProver(false)).then(appReceive)
      .then(proverCheckKeeperEmpty)
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(proverUnisolatedKeepAndLeave)
      .then(proverFallbackLoad(true))
      .then(proverReloadWithDifferentPolicy)
      .then(proverIsolatedClaimFromKeeper)
      .then(appReceive)
      .expect(keeperPolicyMismatchTriggered and popupDoc == DocClosed and popupEnded and popupReturnKind == RetNone and appConnClosed and appOutcome == OutcomeFailed and inv_all)

  // Test 12: Keeper expiry -> replacement fails locally (`fallback-unavailable`, `connection.ts:788-801`)
  // without fabricating `CtrlDocumentDeparted`!
  run keeperExpiryFallbackUnavailableTest =
    init
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(prefetchRegisterAndDispatch).then(prefetchFinish).then(appReceive).then(appNavigateAwayToOAuth(false))
      .then(oauthRedirectToCallback(RetAccepted))
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(callbackHandoffToProver(false)).then(appReceive)
      .then(proverCheckKeeperEmpty)
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(proverUnisolatedKeepAndLeave)
      .then(swKeeperExpire)
      .then(proverFallbackLoad(true))
      .then(proverCheckKeeperEmpty)
      .then(proverFailFallbackUnavailable(true))
      .expect(fallbackUnavailableTriggered and not(proverReturnAdmittedTriggered) and popupDoc == DocClosed and popupReturnKind == RetNone and ports.get(3).popupToApp == [] and inv_all)

  // Test 13: Mid-handshake popup close -> pending grace expiry -> window-loss detection
  // (`specs/popup-transport.md:527-529`, `connection.test.ts:489-514`)
  run midHandshakePopupCloseLossTest =
    init
      .then(popupSendHandshakeReq)
      .then(openerSendHandshakePort)
      .then(popupUserClose)
      .expect(appPendingPort == 1 and not(appOpenerHandleAlive))
      .then(appPendingHandshakeGraceExpire)
      .then(appDetectWindowLost)
      .expect(windowLossDetectedTriggered and appConnClosed and appPendingPort == -1 and appOutcome == OutcomeFailed and inv_all)

  // Test 14: Direct-navigation browser refusal with usable handle closes connection (`connection.ts:634-643`)
  run directNavRefusalClosesConnectionTest =
    init
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(prefetchRegisterAndDispatch).then(prefetchFinish).then(appReceive)
      .then(appNavigateAwayToOAuth(true))
      .expect(navRefusedTriggered and appConnClosed and appActivePort == -1 and popupDoc == DocPrefetch and appOutcome == OutcomeFailed and inv_all)

  // Test 15: Stale departure on retired Bridge carrier during Prover's pending handshake
  // preserves `appPendingPort`, live port openness, and `not(appConnClosed)` (`REQ-POPUP-CONTROL-08`)!
  run staleDepartureDuringSuccessorHandshakeTest =
    init
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(prefetchRegisterAndDispatch).then(prefetchFinish).then(appReceive).then(appNavigateAwayToOAuth(false))
      .then(oauthRedirectToCallback(RetAccepted))
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(callbackHandoffToProver(true))
      .then(appReceive) // retires Bridge port 2
      .then(proverCheckKeeperEmpty)
      .then(popupSendHandshakeReq)
      .then(openerSendHandshakePort) // appPendingPort == 3 in flight!
      .then(retiredCarrierEmitsLateMessage(CtrlDocumentDeparted)) // stale departure on retired port 1 or 2!
      .then(appReceive) // MUST NOT close connection or discard/close appPendingPort == 3!
      .expect(appPendingPort == 3 and ports.get(3).appOpen and not(appConnClosed) and appOutcome == OutcomeNone and retiredDeliveryCount == 1 and inv_all)
      .then(popupVerifyAndEchoPort)
      .then(appCompleteHandshake) // Prover carrier 3 establishes cleanly!
      .expect(appActivePort == 3 and appPendingPort == -1 and not(appConnClosed) and inv_all)

  // Test 16: Prover before-ready request fails run immediately (`prover.test.ts:470-476`)
  run proverBeforeReadyRequestRejectedTest =
    init
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(prefetchRegisterAndDispatch).then(prefetchFinish).then(appReceive).then(appNavigateAwayToOAuth(false))
      .then(oauthRedirectToCallback(RetAccepted))
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(callbackHandoffToProver(true)).then(appReceive)
      .then(proverCheckKeeperEmpty)
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      // Premature ProveIdentity arrives BEFORE proverEmitStarted!
      .then(adversarialSendProveIdentity)
      .then(proverReceiveMsg(true)) // REQ-CCDP-08A CeremonyFailed + CtrlDocumentDeparted
      .then(appReceive) // MsgCeremonyFailed -> OutcomeFailed BEFORE departure!
      .expect(appOutcome == OutcomeFailed and not(appConnClosed))
      .then(appReceive) // CtrlDocumentDeparted -> closes transport
      .expect(not(popupStartedSent) and popupEnded and appOutcome == OutcomeFailed and appConnClosed and inv_all)

  // Test 17: Active duplicate ProveIdentity during proving aborts proof work (`prover.test.ts:477-487`)
  run proverActiveDuplicateAbortsTest =
    init
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(prefetchRegisterAndDispatch).then(prefetchFinish).then(appReceive).then(appNavigateAwayToOAuth(false))
      .then(oauthRedirectToCallback(RetAccepted))
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(callbackHandoffToProver(true)).then(appReceive)
      .then(proverCheckKeeperEmpty)
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(proverEmitStarted)
      .then(appReceive) // sends ProveIdentity(1)
      .then(proverReceiveMsg(true)) // popupProvingInFlight = true
      .then(adversarialSendProveIdentity) // active duplicate ProveIdentity(2)!
      .then(proverReceiveMsg(true)) // aborts work, emits CeremonyFailed + CtrlDocumentDeparted!
      .then(appReceive) // MsgCeremonyFailed BEFORE departure!
      .expect(appOutcome == OutcomeFailed and not(appConnClosed))
      .then(appReceive) // CtrlDocumentDeparted
      .expect(activeDupAbortedTriggered and not(popupProvingInFlight) and popupEnded and appOutcome == OutcomeFailed and appConnClosed and inv_all)

  // Test 18: Post-denial duplicate ProveIdentity (when browser refused close) is silently ignored
  // with ZERO extra MsgCeremonyFailed (`prover.test.ts:488-496`, `REQ-CCDP-08A`!)
  run proverPostDenialDuplicateIgnoredTest =
    init
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(prefetchRegisterAndDispatch).then(prefetchFinish).then(appReceive).then(appNavigateAwayToOAuth(false))
      .then(oauthRedirectToCallback(RetDenied))
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(callbackHandoffToProver(true)).then(appReceive)
      .then(proverCheckKeeperEmpty)
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(proverEmitStarted)
      .then(appReceive) // sends ProveIdentity(1)
      .then(proverReceiveMsg(false)) // RetDenied + browser refused close -> MsgUserDenied only, popup stays open!
      .then(appReceive) // MsgUserDenied -> OutcomeDenied, transport stays open!
      .then(adversarialSendProveIdentity) // post-terminal duplicate ProveIdentity(2)!
      .then(proverReceiveMsg(false)) // MUST silently ignore -> ZERO extra messages!
      .expect(postTerminalDupIgnoredTriggered and popupSawProveRequest and not(proverReturnAdmittedTriggered) and appOutcome == OutcomeDenied and ports.get(3).popupToApp == [] and inv_all)

  // Test 19: REQ-CCDP-08A normal denial close path (UserDenied -> CtrlDocumentDeparted -> transport closed)
  run denialNormalCloseAcceptedTest =
    init
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(prefetchRegisterAndDispatch).then(prefetchFinish).then(appReceive).then(appNavigateAwayToOAuth(false))
      .then(oauthRedirectToCallback(RetDenied))
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(callbackHandoffToProver(true)).then(appReceive)
      .then(proverCheckKeeperEmpty)
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(proverEmitStarted)
      .then(appReceive) // sends ProveIdentity(1)
      .then(proverReceiveMsg(true)) // REQ-CCDP-08A UserDenied + CtrlDocumentDeparted + DocClosed
      .then(appReceive) // MsgUserDenied -> OutcomeDenied BEFORE departure!
      .expect(appOutcome == OutcomeDenied and not(appConnClosed))
      .then(appReceive) // CtrlDocumentDeparted -> closes transport, preserves OutcomeDenied!
      .expect(popupDoc == DocClosed and appOutcome == OutcomeDenied and appSettleCount == 1 and appConnClosed and inv_all)

  // Test 20: Transport decoder validation closes connection on malformed frame BEFORE settlement
  run malformedBeforeSettlementTest =
    init
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(popupSendMalformedMsg)
      .then(appReceive)
      .expect(decoderClosedTriggered and appConnClosed and appOutcome == OutcomeFailed and appSettleCount == 1 and inv_all)

  // Test 21: Transport decoder validation closes connection on malformed frame AFTER settlement
  run postSettlementMalformedDecoderTest =
    init
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(prefetchRegisterAndDispatch).then(prefetchFinish).then(appReceive).then(appNavigateAwayToOAuth(false))
      .then(oauthRedirectToCallback(RetDenied))
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(callbackHandoffToProver(true)).then(appReceive)
      .then(proverCheckKeeperEmpty)
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(proverEmitStarted)
      .then(appReceive) // sends ProveIdentity(1)
      .then(proverReceiveMsg(false)) // browser refused close -> MsgUserDenied only
      .then(appReceive) // settles OutcomeDenied, transport still open!
      .then(popupSendMalformedMsg) // malformed frame arrives AFTER settlement!
      .then(appReceive) // transport decoder STILL closes connection while preserving OutcomeDenied!
      .expect(decoderClosedTriggered and appConnClosed and appOutcome == OutcomeDenied and appSettleCount == 1 and inv_all)

  // Test 22: Active CCDP late `MsgUserDenied` after proof work started is REJECTED (`sequence.ts:68-73`)
  run lateDenialAfterProofWorkRejectedTest =
    init
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(prefetchRegisterAndDispatch).then(prefetchFinish).then(appReceive).then(appNavigateAwayToOAuth(false))
      .then(oauthRedirectToCallback(RetAccepted))
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(callbackHandoffToProver(true)).then(appReceive)
      .then(proverCheckKeeperEmpty)
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(proverEmitStarted)
      .then(appReceive) // sends MsgProveIdentity(1)
      .then(proverReceiveMsg(true))
      .then(proverEmitOperationEvent("notary", "started"))
      .then(appReceive) // appProvingObs now nonempty!
      .then(proverInjectsUnexpectedMsg(MsgUserDenied)) // late denial over active CCDP!
      .then(appReceive) // MUST reject -> OutcomeFailed (NOT OutcomeDenied!)
      .expect(appOutcome == OutcomeFailed and not(appConnClosed) and inv_all)

  // Test 23: TEST-CCDP-08B (`specs/ccdp.md:1085-1088`, `prover.ts:226-231`):
  // Proof sent + browser refuses `window.close()` STILL retires the Prover endpoint
  // (`not(ports.get(3).popupOpen)` & `popupPort == -1`) and emits `MsgIdentityProof`
  // BEFORE `CtrlDocumentDeparted`, while the popup window stays open!
  run proofCloseRefusedRetiresEndpointTest =
    init
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(prefetchRegisterAndDispatch).then(prefetchFinish).then(appReceive).then(appNavigateAwayToOAuth(false))
      .then(oauthRedirectToCallback(RetAccepted))
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(callbackHandoffToProver(true)).then(appReceive)
      .then(proverCheckKeeperEmpty)
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(proverEmitStarted).then(appReceive)
      .then(proverReceiveMsg(true))
      .then(proverEmitOperationEvent("notary", "started")).then(proverEmitOperationEvent("notary", "finished"))
      .then(proverEmitOperationEvent("zk", "started")).then(proverEmitOperationEvent("zk", "finished"))
      .then(appReceive).then(appReceive).then(appReceive).then(appReceive)
      .then(proverFinishProving(true, false)) // close refused -> endpoint STILL retires!
      .then(appReceive) // MsgIdentityProof BEFORE departure!
      .expect(appOutcome == OutcomeProof and not(appConnClosed) and not(ports.get(3).popupOpen))
      .then(appReceive) // CtrlDocumentDeparted
      .expect(
        appOutcome == OutcomeProof and appSettleCount == 1 and appConnClosed and
        popupDoc == DocProverIsolated and popupPort == -1 and popupEnded and
        not(ports.get(3).popupOpen) and appOpenerHandleAlive and inv_all
      )

  // Test 24: Direct-control `navigateAway` with lost handle settles OutcomeFailed
  // while keeping logical transport open (`REQ-POPUP-LIFE-07`, `connection.ts:533-542`)
  run directNavLostHandleKeepsTransportOpenTest =
    init
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(prefetchRegisterAndDispatch).then(prefetchFinish).then(appReceive)
      .then(popupUserClose) // popup handle lost before navigateAway runs
      .then(appNavigateAwayToOAuth(false))
      .expect(lostAtNavTriggered and appOutcome == OutcomeFailed and appSettleCount == 1 and not(appConnClosed) and inv_all)

  // Test 25: Prefetch failure (`REQ-CCDP-08A`) with close accepted closes transport after failure message
  run prefetchFailCloseAcceptedTest =
    init
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(prefetchFail(true))
      .then(appReceive) // MsgCeremonyFailed BEFORE departure!
      .expect(appOutcome == OutcomeFailed and not(appConnClosed))
      .then(appReceive) // CtrlDocumentDeparted
      .expect(popupDoc == DocClosed and popupEnded and appOutcome == OutcomeFailed and appConnClosed and inv_all)

  // Test 26: Prefetch failure (`REQ-CCDP-08A`) when browser refuses closure leaves transport open
  run prefetchFailCloseRefusedTest =
    init
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(prefetchFail(false))
      .then(appReceive) // MsgCeremonyFailed only
      .expect(popupDoc == DocPrefetch and popupEnded and appOutcome == OutcomeFailed and not(appConnClosed) and inv_all)

  // Test 27: Prefetch pre-connect failure (`specs/ccdp.md:821-822`, `prefetch.ts:78-85`):
  // Prefetch sends handshake request, live opener stays silent -> closes popup -> Application detects window loss
  run prefetchFailBeforeConnectTest =
    init
      .then(popupSendHandshakeReq)
      .then(prefetchFailBeforeConnect(true))
      .then(appDetectWindowLost)
      .expect(popupDoc == DocClosed and popupEnded and not(appOpenerHandleAlive) and windowLossDetectedTriggered and appConnClosed and appOutcome == OutcomeFailed and inv_all)

  // Test 28: Proving failure (`REQ-CCDP-08A`) with close accepted closes transport after failure message
  run provingFailCloseAcceptedTest =
    init
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(prefetchRegisterAndDispatch).then(prefetchFinish).then(appReceive).then(appNavigateAwayToOAuth(false))
      .then(oauthRedirectToCallback(RetAccepted))
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(callbackHandoffToProver(true)).then(appReceive)
      .then(proverCheckKeeperEmpty)
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(proverEmitStarted).then(appReceive)
      .then(proverReceiveMsg(true))
      .then(proverFinishProving(false, true))
      .then(appReceive) // MsgCeremonyFailed BEFORE departure!
      .expect(appOutcome == OutcomeFailed and not(appConnClosed))
      .then(appReceive) // CtrlDocumentDeparted
      .expect(popupDoc == DocClosed and popupEnded and appOutcome == OutcomeFailed and appConnClosed and inv_all)

  // Test 29: Proving failure (`REQ-CCDP-08A`) when browser refuses closure leaves transport open
  run provingFailCloseRefusedTest =
    init
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(prefetchRegisterAndDispatch).then(prefetchFinish).then(appReceive).then(appNavigateAwayToOAuth(false))
      .then(oauthRedirectToCallback(RetAccepted))
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(callbackHandoffToProver(true)).then(appReceive)
      .then(proverCheckKeeperEmpty)
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(proverEmitStarted).then(appReceive)
      .then(proverReceiveMsg(true))
      .then(proverFinishProving(false, false))
      .then(appReceive) // MsgCeremonyFailed only
      .expect(popupDoc == DocProverIsolated and popupEnded and appOutcome == OutcomeFailed and not(appConnClosed) and inv_all)

  // Test 30: OAuth COOP severs opener handle -> Callback transitions to `DocOpenerCause`
  // without credential release -> opener-cause closes -> Application detects window loss
  // (`specs/ccdp.md:234-239, 1027-1031, 1071-1072`, `callback.ts:140-156`, `connection.ts:467-470`)
  run oauthCoopCallbackFailNoOpenerTest =
    init
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(prefetchRegisterAndDispatch).then(prefetchFinish).then(appReceive).then(appNavigateAwayToOAuth(false))
      .then(oauthSeversOpenerHandle)
      .then(oauthRedirectToCallback(RetAccepted))
      .then(callbackFailNoOpener)
      .expect(popupDoc == DocOpenerCause and popupReturnKind == RetNone and popupEnded and credentialHandoffs.length() == 0)
      .then(openerCauseClose(true))
      .then(appDetectWindowLost)
      .expect(
        popupDoc == DocClosed and popupReturnKind == RetNone and popupEnded and
        credentialHandoffs.length() == 0 and windowLossDetectedTriggered and
        appConnClosed and appOutcome == OutcomeFailed and inv_all
      )

  // Test 31: Application 30s pending-handshake lapse (`port.ts:119-134`) fires even when
  // `CtrlAck` is queued-but-unprocessed on `popupToApp`, retiring ONLY the pending port
  // while keeping the logical connection open (and document 1 cannot re-send!)
  run appPendingHandshakeTimeoutQueuedAckTest =
    init
      .then(popupSendHandshakeReq)
      .then(openerSendHandshakePort)
      .then(popupVerifyAndEchoPort) // CtrlAck queued in popupToApp, NOT yet processed by App!
      .then(appPendingHandshakeTimeout) // Application 30s timer lapses before receiving CtrlAck!
      .expect(
        appPendingPort == -1 and appRetiredPorts == Set(1) and
        not(ports.get(1).appOpen) and ports.get(1).popupOpen and
        not(appConnClosed) and appOutcome == OutcomeNone and inv_all
      )

  // Test 32: Live-opener handshake timeout on Callback (`specs/popup-transport.md:364-370`,
  // `callback.ts:140-156`, `callback.test.ts:277`, `openerCause.ts:8-10`): Callback sends
  // handshake request, live opener stays silent -> transitions to `DocOpenerCause` ->
  // closes window -> Application detects window loss and settles `OutcomeFailed`!
  run callbackLiveOpenerHandshakeTimeoutTest =
    init
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(prefetchRegisterAndDispatch).then(prefetchFinish).then(appReceive).then(appNavigateAwayToOAuth(false))
      .then(oauthRedirectToCallback(RetAccepted))
      .then(popupSendHandshakeReq) // Callback MUST send handshake request before timing out!
      .then(callbackFailHandshakeTimeout) // transitions to DocOpenerCause & clears return
      .expect(popupDoc == DocOpenerCause and popupReturnKind == RetNone and popupEnded and credentialHandoffs.length() == 0)
      .then(openerCauseClose(true)) // opener-cause closes popup, clearing appOpenerHandleAlive
      .then(appDetectWindowLost) // Application detects closure and settles cleanly!
      .expect(
        popupDoc == DocClosed and not(appOpenerHandleAlive) and windowLossDetectedTriggered and
        appConnClosed and appOutcome == OutcomeFailed and credentialHandoffs.length() == 0 and inv_all
      )

  // Test 33: Honest technical failure on Callback after connecting (`specs/ccdp.md:368, 893-896, 966-968`,
  // `callback.ts:127-145`, `callback.test.ts:232-239, 386-391`) — asserts MsgCeremonyFailed BEFORE departure!
  run callbackTechnicalFailureTest =
    init
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(prefetchRegisterAndDispatch).then(prefetchFinish).then(appReceive).then(appNavigateAwayToOAuth(false))
      .then(oauthRedirectToCallback(RetAccepted))
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(callbackSendCeremonyFailed(true))
      .then(appReceive) // MsgCeremonyFailed MUST settle BEFORE CtrlDocumentDeparted!
      .expect(appOutcome == OutcomeFailed and not(appConnClosed))
      .then(appReceive) // CtrlDocumentDeparted
      .expect(popupDoc == DocClosed and popupReturnKind == RetNone and popupEnded and credentialHandoffs.length() == 0 and appOutcome == OutcomeFailed and appConnClosed and inv_all)

  // Test 34: PortKeeper handoff failure BEFORE transfer (`REQ-POPUP-CONT-05`, `connection.ts:1023-1028`,
  // `connection.test.ts:2195-2211`): source emits `CtrlDocumentDeparted`, drops return, never navigates!
  run proverUnisolatedKeepFailBeforeTransferTest =
    init
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(prefetchRegisterAndDispatch).then(prefetchFinish).then(appReceive).then(appNavigateAwayToOAuth(false))
      .then(oauthRedirectToCallback(RetAccepted))
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(callbackHandoffToProver(false)).then(appReceive)
      .then(proverCheckKeeperEmpty)
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(proverUnisolatedKeepFail(true))
      .then(appReceive) // CtrlDocumentDeparted
      .expect(popupDoc == DocClosed and popupReturnKind == RetNone and popupEnded and not(swKeeper.present) and appOutcome == OutcomeFailed and appConnClosed and inv_all)

  // Test 35: PortKeeper handoff failure AFTER transfer (`REQ-POPUP-CONT-05`, `connection.ts:1043-1061`,
  // `keeper.ts:247-262, 312-329`): port already transferred so source sends NO `CtrlDocumentDeparted`;
  // never navigates to fallback, drops return, and closes popup!
  run proverUnisolatedKeepFailAfterTransferTest =
    init
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(prefetchRegisterAndDispatch).then(prefetchFinish).then(appReceive).then(appNavigateAwayToOAuth(false))
      .then(oauthRedirectToCallback(RetAccepted))
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(callbackHandoffToProver(false)).then(appReceive)
      .then(proverCheckKeeperEmpty)
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(proverUnisolatedKeepFail(false))
      .expect(popupDoc == DocClosed and popupReturnKind == RetNone and popupEnded and not(swKeeper.present) and ports.get(3).popupToApp == [] and not(appOpenerHandleAlive) and inv_all)

  // Test 36: Honest Prover technical failure before `prover.started` (`prover.ts:107-114, 130-132`)
  // — asserts MsgCeremonyFailed is processed BEFORE CtrlDocumentDeparted!
  run proverFailBeforeStartedTest =
    init
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(prefetchRegisterAndDispatch).then(prefetchFinish).then(appReceive).then(appNavigateAwayToOAuth(false))
      .then(oauthRedirectToCallback(RetAccepted))
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(callbackHandoffToProver(true)).then(appReceive)
      .then(proverCheckKeeperEmpty)
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(proverFailBeforeStarted(true))
      .then(appReceive) // MsgCeremonyFailed MUST settle BEFORE CtrlDocumentDeparted!
      .expect(appOutcome == OutcomeFailed and not(appConnClosed))
      .then(appReceive) // CtrlDocumentDeparted
      .expect(not(popupStartedSent) and not(proverReturnAdmittedTriggered) and popupDoc == DocClosed and popupReturnKind == RetNone and popupEnded and appOutcome == OutcomeFailed and appConnClosed and inv_all)

  // Test 37: Fallback before-ready window (`prover.ts:109-116`): ProveIdentity queued
  // while port is held in `swKeeper` arrives after claim BEFORE `proverEmitStarted` and is rejected!
  run fallbackBeforeReadyQueuedRequestRejectedTest =
    init
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(prefetchRegisterAndDispatch).then(prefetchFinish).then(appReceive).then(appNavigateAwayToOAuth(false))
      .then(oauthRedirectToCallback(RetAccepted))
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(callbackHandoffToProver(false)).then(appReceive)
      .then(proverCheckKeeperEmpty)
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(proverUnisolatedKeepAndLeave)
      .then(adversarialSendProveIdentity) // queued WHILE port is held in swKeeper!
      .then(proverFallbackLoad(true))
      .then(proverIsolatedClaimFromKeeper) // port started, proverEmitStarted NOT sent yet!
      .then(proverReceiveMsg(true)) // before-ready rejection -> CeremonyFailed + CtrlDocumentDeparted!
      .then(appReceive) // MsgCeremonyFailed BEFORE departure!
      .expect(appOutcome == OutcomeFailed and not(appConnClosed))
      .then(appReceive) // CtrlDocumentDeparted
      .expect(not(popupStartedSent) and popupEnded and appOutcome == OutcomeFailed and appConnClosed and inv_all)

  // Test 38: Application local cancellation with live handle closes popup immediately
  // (`ceremony.ts:301-310`, `connection.ts:651-667`)
  run appLocalCancelHandleAliveTest =
    init
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(appLocalCancel)
      .expect(popupDoc == DocClosed and popupEnded and not(appOpenerHandleAlive) and appConnClosed and appOutcome == OutcomeFailed and inv_all)

  // Test 39: Application local cancellation with severed handle retains the detached
  // closing port (`appOpen: true`, `connection.ts:186-196, 655-658`, `connection.test.ts:1442-1464`)
  // while `CtrlClosePopup` travels in FIFO order, closing it only on departure!
  run appLocalCancelHandleLostTest =
    init
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(prefetchRegisterAndDispatch).then(prefetchFinish).then(appReceive).then(appNavigateAwayToOAuth(false))
      .then(oauthRedirectToCallback(RetAccepted))
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(callbackHandoffToProver(false)).then(appReceive)
      .then(proverCheckKeeperEmpty)
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(proverUnisolatedKeepAndLeave)
      .then(proverFallbackLoad(true))
      .then(proverIsolatedClaimFromKeeper)
      .then(proverEmitStarted)
      .then(appLocalCancel)
      .expect(not(appOpenerHandleAlive) and appConnClosed and appOutcome == OutcomeFailed and ports.get(3).appOpen and ports.get(3).appToPopup == [CtrlClosePopup] and inv_all)
      .then(proverReceiveMsg(true)) // Prover consumes CtrlClosePopup in FIFO order, emits CtrlDocumentDeparted
      .then(appReceive) // MsgProverFallback (retired, ignored)
      .then(appReceive) // MsgProverStarted (retired, ignored)
      .then(appReceive) // CtrlDocumentDeparted -> detached port closes cleanly while preserving OutcomeFailed
      .expect(not(ports.get(3).appOpen) and popupDoc == DocClosed and appOutcome == OutcomeFailed and inv_all)

  // Test 40: Unisolated Prover (`not(popupPortStarted)`) receives queued `MsgProveIdentity`
  // in its native MessagePort buffer, delivers NOTHING while unisolated (`REQ-DIST-03`,
  // `REQ-POPUP-CONT-07`), preserves the queued message through `PortKeeper` handoff,
  // and rejects it before `proverEmitStarted` once `/prover/fallback` starts the port!
  run unisolatedProverQueuesNotDeliveredTest =
    init
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(prefetchRegisterAndDispatch).then(prefetchFinish).then(appReceive).then(appNavigateAwayToOAuth(false))
      .then(oauthRedirectToCallback(RetAccepted))
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(callbackHandoffToProver(false)).then(appReceive)
      .then(proverCheckKeeperEmpty)
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(adversarialSendProveIdentity) // queued on UNISOLATED, UNSTARTED Prover port!
      .expect(popupDoc == DocProverUnisolated and not(popupPortStarted) and proverDeliveries.length() == 0 and ports.get(3).appToPopup.length() == 1)
      .then(proverUnisolatedKeepAndLeave)
      .then(proverFallbackLoad(true))
      .then(proverIsolatedClaimFromKeeper)
      .then(proverReceiveMsg(true)) // before-ready rejection after isolation!
      .then(appReceive) // MsgCeremonyFailed BEFORE departure!
      .expect(appOutcome == OutcomeFailed and not(appConnClosed))
      .then(appReceive) // CtrlDocumentDeparted
      .expect(not(popupStartedSent) and popupEnded and appOutcome == OutcomeFailed and appConnClosed and inv_all)

  // Test 41: First `MsgProveIdentity` arriving AFTER a pre-ready technical failure (when
  // browser refused closure) is silently ignored WITHOUT falsely triggering `postTerminalDupIgnoredTriggered`!
  run firstRequestAfterPreReadyFailNotDuplicateTest =
    init
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(prefetchRegisterAndDispatch).then(prefetchFinish).then(appReceive).then(appNavigateAwayToOAuth(false))
      .then(oauthRedirectToCallback(RetAccepted))
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(callbackHandoffToProver(true)).then(appReceive)
      .then(proverCheckKeeperEmpty)
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(proverFailBeforeStarted(false)) // refused close -> popup stays open & ended
      .then(appReceive) // MsgCeremonyFailed
      .then(adversarialSendProveIdentity) // FIRST ProveIdentity ever seen by this Prover
      .then(proverReceiveMsg(false)) // silently ignored, NOT counted as duplicate!
      .expect(not(postTerminalDupIgnoredTriggered) and not(proverReturnAdmittedTriggered) and ports.get(3).popupToApp == [] and inv_all)

  // Test 42: Live-opener handshake timeout on Prover (`specs/popup-transport.md:364-370`,
  // `connection.ts:775-787`; silent-opener timeout at `connection.test.ts:2770-2779` and
  // `fallback-unavailable` at `:2327-2338`): Prover sends handshake request, live opener
  // stays silent -> fails locally, closes popup (`prover.ts:249-261`) -> Application detects loss!
  run proverLiveOpenerTimeoutFallbackUnavailableTest =
    init
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(prefetchRegisterAndDispatch).then(prefetchFinish).then(appReceive).then(appNavigateAwayToOAuth(false))
      .then(oauthRedirectToCallback(RetAccepted))
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(callbackHandoffToProver(true)).then(appReceive)
      .then(proverCheckKeeperEmpty)
      .then(popupSendHandshakeReq) // Prover MUST send handshake request before timing out!
      .then(proverFailFallbackUnavailable(true)) // closes window, clears appOpenerHandleAlive
      .then(appDetectWindowLost) // Application detects closure and settles cleanly!
      .expect(
        fallbackUnavailableTriggered and not(proverReturnAdmittedTriggered) and
        not(appOpenerHandleAlive) and windowLossDetectedTriggered and
        popupDoc == DocClosed and popupReturnKind == RetNone and popupEnded and
        appConnClosed and appOutcome == OutcomeFailed and proverDeliveries.length() == 0 and inv_all
      )

  // --- Tests 43..50: 100% ALL-Variable Reachability & Direct Initializer Checks! ---
  // Tests 43..48 verify EVERY SINGLE ONE of the 6 `initAtProver` (dip x rk) variants
  // AND EVERY SINGLE ONE of the 3 `initAtProverReady` (rk) variants against ALL 65
  // state variables via `FullSnapshot`; Tests 49..50 exercise `initAtProver` and
  // `initAtProverReady` directly through `loadSnapshot`!

  // Test 43: DIP=true, RetAccepted (`initAtProver` #1 + `initAtProverReady` #1)
  run seededDipAcceptedAndReadyTest =
    init
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(prefetchRegisterAndDispatch).then(prefetchFinish).then(appReceive).then(appNavigateAwayToOAuth(false))
      .then(oauthRedirectToCallback(RetAccepted))
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(callbackHandoffToProver(true)).then(appReceive)
      .expect(currentSnapshot == mkAtProverSnapshot(true, RetAccepted))
      .then(proverCheckKeeperEmpty)
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .expect(currentSnapshot == mkAtProverReadySnapshot(RetAccepted) and inv_all)

  // Test 44: DIP=true, RetDenied (`initAtProver` #2 + `initAtProverReady` #2)
  run seededDipDeniedAndReadyTest =
    init
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(prefetchRegisterAndDispatch).then(prefetchFinish).then(appReceive).then(appNavigateAwayToOAuth(false))
      .then(oauthRedirectToCallback(RetDenied))
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(callbackHandoffToProver(true)).then(appReceive)
      .expect(currentSnapshot == mkAtProverSnapshot(true, RetDenied))
      .then(proverCheckKeeperEmpty)
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .expect(currentSnapshot == mkAtProverReadySnapshot(RetDenied) and inv_all)

  // Test 45: DIP=true, RetInvalid (`initAtProver` #3 + `initAtProverReady` #3)
  run seededDipInvalidAndReadyTest =
    init
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(prefetchRegisterAndDispatch).then(prefetchFinish).then(appReceive).then(appNavigateAwayToOAuth(false))
      .then(oauthRedirectToCallback(RetInvalid))
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(callbackHandoffToProver(true)).then(appReceive)
      .expect(currentSnapshot == mkAtProverSnapshot(true, RetInvalid))
      .then(proverCheckKeeperEmpty)
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .expect(currentSnapshot == mkAtProverReadySnapshot(RetInvalid) and inv_all)

  // Test 46: DIP=false, RetAccepted (`initAtProver` #4)
  run seededUnisolatedAcceptedTest =
    init
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(prefetchRegisterAndDispatch).then(prefetchFinish).then(appReceive).then(appNavigateAwayToOAuth(false))
      .then(oauthRedirectToCallback(RetAccepted))
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(callbackHandoffToProver(false)).then(appReceive)
      .expect(currentSnapshot == mkAtProverSnapshot(false, RetAccepted) and inv_all)

  // Test 47: DIP=false, RetDenied (`initAtProver` #5)
  run seededUnisolatedDeniedTest =
    init
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(prefetchRegisterAndDispatch).then(prefetchFinish).then(appReceive).then(appNavigateAwayToOAuth(false))
      .then(oauthRedirectToCallback(RetDenied))
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(callbackHandoffToProver(false)).then(appReceive)
      .expect(currentSnapshot == mkAtProverSnapshot(false, RetDenied) and inv_all)

  // Test 48: DIP=false, RetInvalid (`initAtProver` #6)
  run seededUnisolatedInvalidTest =
    init
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(prefetchRegisterAndDispatch).then(prefetchFinish).then(appReceive).then(appNavigateAwayToOAuth(false))
      .then(oauthRedirectToCallback(RetInvalid))
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(callbackHandoffToProver(false)).then(appReceive)
      .expect(currentSnapshot == mkAtProverSnapshot(false, RetInvalid) and inv_all)

  // Test 49: Directly exercises `initAtProver` via `loadSnapshot` against `mkAtProverSnapshot`
  run initAtProverDirectInitializerTest =
    initAtProver
      .expect(currentSnapshot == mkAtProverSnapshot(popupIsolated, popupReturnKind) and inv_all)

  // Test 50: Directly exercises `initAtProverReady` via `loadSnapshot` against `mkAtProverReadySnapshot`
  run initAtProverReadyDirectInitializerTest =
    initAtProverReady
      .expect(currentSnapshot == mkAtProverReadySnapshot(popupReturnKind) and inv_all)

  // Test 51: Invalid OAuth return fails ceremony (`OutcomeFailed`, NOT `OutcomeDenied`)
  // without setting `proverReturnAdmittedTriggered` (`specs/ccdp.md:866-871`)!
  run invalidReturnFailsCeremonyTest =
    init
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(prefetchRegisterAndDispatch).then(prefetchFinish).then(appReceive).then(appNavigateAwayToOAuth(false))
      .then(oauthRedirectToCallback(RetInvalid))
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(callbackHandoffToProver(true)).then(appReceive)
      .then(proverCheckKeeperEmpty)
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(proverEmitStarted).then(appReceive)
      .then(proverReceiveMsg(true))
      .then(appReceive)
      .expect(
        popupSawProveRequest and not(proverReturnAdmittedTriggered) and
        popupDoc == DocClosed and popupReturnKind == RetNone and popupEnded and
        appOutcome == OutcomeFailed and appPhase == PhaseTerminal and inv_all
      )


  // Test 52: User closes a delivered Prover window after browser refused window.close()
  // (`REQ-CCDP-08B` + `popupUserClose`): `inv_proof_completion_and_retirement` remains
  // true because operation completion is preserved in `proverProofOps` across window close!
  run proofCloseRefusedThenUserCloseTest =
    init
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(prefetchRegisterAndDispatch).then(prefetchFinish).then(appReceive).then(appNavigateAwayToOAuth(false))
      .then(oauthRedirectToCallback(RetAccepted))
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(callbackHandoffToProver(true)).then(appReceive)
      .then(proverCheckKeeperEmpty)
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(proverEmitStarted).then(appReceive)
      .then(proverReceiveMsg(true))
      .then(proverEmitOperationEvent("notary", "started")).then(proverEmitOperationEvent("notary", "finished"))
      .then(proverEmitOperationEvent("zk", "started")).then(proverEmitOperationEvent("zk", "finished"))
      .then(appReceive).then(appReceive).then(appReceive).then(appReceive)
      .then(proverFinishProving(true, false))
      .then(appReceive)
      .then(appReceive)
      .then(popupUserClose)
      .expect(
        appOutcome == OutcomeProof and appConnClosed and popupDoc == DocClosed and
        popupOps == Map() and opHasState(proverProofOps, "notary", "finished") and
        opHasState(proverProofOps, "zk", "finished") and inv_all
      )

  // Test 53: After live-opener handshake timeout with refused window.close() (`popupEnded == true`),
  // an ended Prover endpoint MUST NOT accept or refuse a late pending handshake offer (`REQ-POPUP-LIFE-02`,
  // `port.ts:172-175, 209`).
  run endedPopupRejectsLateHandshakeOfferTest =
    init
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(prefetchRegisterAndDispatch).then(prefetchFinish).then(appReceive).then(appNavigateAwayToOAuth(false))
      .then(oauthRedirectToCallback(RetAccepted))
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(callbackHandoffToProver(true)).then(appReceive)
      .then(proverCheckKeeperEmpty)
      .then(popupSendHandshakeReq)
      .then(openerSendHandshakePort) // unacked port offer pending for popupGen
      .then(proverFailFallbackUnavailable(false)) // refused close -> popupEnded = true, DocProverIsolated stays open
      .expect(fallbackUnavailableTriggered and popupEnded and popupDoc == DocProverIsolated and popupPort == -1 and inv_all)
      .then(popupVerifyAndEchoPort)
      .fail()

  // Test 54: Post-#401 per-hop capability non-eviction (`REQ-POPUP-CONT-01`, `SP-POPUP-06`,
  // `worker.ts:116-198`): rogue same-origin tab attempting to claim without the capability
  // is rejected and leaves `swKeeper` intact so the genuine replacement still claims and
  // completes `OutcomeProof`.
  run rogueClaimWithoutCapabilityRejectedAndHonestClaimsTest =
    init
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(prefetchRegisterAndDispatch).then(prefetchFinish).then(appReceive).then(appNavigateAwayToOAuth(false))
      .then(oauthRedirectToCallback(RetAccepted))
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(callbackHandoffToProver(false))
      .then(appReceive)
      .then(proverCheckKeeperEmpty)
      .then(popupSendHandshakeReq).then(openerSendHandshakePort).then(popupVerifyAndEchoPort).then(appCompleteHandshake)
      .then(proverUnisolatedKeepAndLeave)
      .expect(swKeeper.present and swKeeper.claimToken == 1 and popupClaimToken == 1 and inv_all)
      .then(rogueSameOriginClaimWithoutCapability(0))
      .expect(swKeeper.present and swKeeper.claimToken == 1 and keeperClaimAudit.justRejected and keeperClaimAudit.rejectedCount == 1 and inv_all)
      .then(proverFallbackLoad(true))
      .then(proverIsolatedClaimFromKeeper)
      .expect(not(swKeeper.present) and popupClaimToken == 0 and keeperClaimAudit.claims.length() == 1 and inv_all)
      .then(proverEmitStarted)
      .then(appReceive) // MsgProverFallback
      .then(appReceive) // MsgProverStarted
      .then(proverReceiveMsg(true))
      .then(proverEmitOperationEvent("notary", "started")).then(proverEmitOperationEvent("notary", "finished"))
      .then(proverEmitOperationEvent("zk", "started")).then(proverEmitOperationEvent("zk", "finished"))
      .then(appReceive).then(appReceive).then(appReceive).then(appReceive)
      .then(proverFinishProving(true, true))
      .then(appReceive)
      .then(appReceive)
      .expect(appOutcome == OutcomeProof and appConnClosed and keeperClaimAudit.claims.length() == 1 and keeperClaimAudit.rejectedCount == 1 and inv_all)

  // Test 55: Standalone `@libid/popup` started-port FIFO with rogue wrong-capability
  // claim rejection (non-eviction) + fresh rotated capability on a second keep hop
  // (`REQ-POPUP-CONT-01`, `SP-POPUP-06`, `REQ-POPUP-CONT-06`).
  run transportFifoRogueClaimRejectedThenHonestClaimsTest =
    initTransportFifo
      .then(transportEnqueueAuxMessage) // seq 1
      .then(transportEnqueueAuxMessage) // seq 2
      .then(transportEnqueueAuxMessage) // seq 3
      .then(transportStartedPortKeep(2))
      .expect(swKeeper.present and swKeeper.claimToken == 1 and popupClaimToken == 1 and swKeeper.backlog.length() == 2 and inv_all)
      .then(rogueSameOriginClaimWithoutCapability(999))
      .expect(swKeeper.present and swKeeper.claimToken == 1 and swKeeper.backlog.length() == 2 and keeperClaimAudit.justRejected and inv_all)
      .then(transportEnqueueAuxMessage) // seq 4 while held
      .then(transportClaimFromKeeper)
      .expect(not(swKeeper.present) and popupClaimToken == 0 and keeperClaimAudit.claims.length() == 1 and inv_all)
      .then(transportDeliverAux).then(transportDeliverAux) // 1, 2
      .then(transportStartedPortKeep(1)) // second hop rotates to fresh claimToken == 2!
      .expect(swKeeper.present and swKeeper.claimToken == 2 and popupClaimToken == 2 and inv_all)
      .then(rogueSameOriginClaimWithoutCapability(1)) // stale spent token 1 MUST fail and leave entry held!
      .expect(swKeeper.present and swKeeper.claimToken == 2 and keeperClaimAudit.rejectedCount == 2 and inv_all)
      .then(transportClaimFromKeeper)
      .then(transportDeliverAux).then(transportDeliverAux) // 3, 4
      .expect(ports.get(1).proverReceivedSeq == [1, 2, 3, 4] and nextClaimToken == 3 and keeperClaimAudit.claims.length() == 2 and inv_all)

}

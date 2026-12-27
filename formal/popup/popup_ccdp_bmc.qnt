// Bounded-depth exhaustive TLC verification wrapper for `popup_ccdp.qnt`.
// Keeps `popup_ccdp`'s 65-variable state and 55 scripted tests untouched while
// letting `quint verify --backend=tlc` exhaustively check `inv_all` over every
// interleaving up to a fixed step depth across all four entry points.
//
// Each snapshot initializer uses its own dedicated assignment body because
// Quint's TLA+ converter (QNT409) rejects a shared helper action referenced by
// both the selected `--init` action and other module actions.

module popup_ccdp_bmc {
  import popup_ccdp.* from "./popup_ccdp"

  var bmcDepth: int

  action bmcInit = all { init, bmcDepth' = 0 }

  action bmcInitAtProver = {
    nondet dip = oneOf(Set(true, false))
    nondet rk = oneOf(Set(RetAccepted, RetDenied, RetInvalid))
    val s = mkAtProverSnapshot(dip, rk)
    all {
      appOrigin' = s.appOrigin, appPhase' = s.appPhase, appOutcome' = s.appOutcome,
      appConnClosed' = s.appConnClosed, appSettleCount' = s.appSettleCount,
      appActivePort' = s.appActivePort, appPendingPort' = s.appPendingPort,
      appPendingGraceExpired' = s.appPendingGraceExpired,
      appRetiredPorts' = s.appRetiredPorts, appOpenerHandleAlive' = s.appOpenerHandleAlive,
      appPendingAuthNav' = s.appPendingAuthNav, appAuthDoneSeen' = s.appAuthDoneSeen,
      appProverFallbackSeen' = s.appProverFallbackSeen, appProvingObs' = s.appProvingObs,
      appProveSentCount' = s.appProveSentCount, nextAppSeq' = s.nextAppSeq,
      popupDoc' = s.popupDoc, popupOrigin' = s.popupOrigin, popupGen' = s.popupGen,
      popupIsolated' = s.popupIsolated, popupPort' = s.popupPort,
      popupPortStarted' = s.popupPortStarted, popupReturnKind' = s.popupReturnKind,
      popupAllowedAppOrigin' = s.popupAllowedAppOrigin,
      popupProverConsumedReturn' = s.popupProverConsumedReturn,
      popupProvingInFlight' = s.popupProvingInFlight, popupEnded' = s.popupEnded,
      popupOps' = s.popupOps, popupKeeperChecked' = s.popupKeeperChecked,
      popupFallbackDone' = s.popupFallbackDone,
      popupPrefetchWorkerReady' = s.popupPrefetchWorkerReady,
      popupPrefetchSent' = s.popupPrefetchSent, popupStartedSent' = s.popupStartedSent,
      hsReq' = s.hsReq, nextPortId' = s.nextPortId,
      nextClaimToken' = s.nextClaimToken, popupClaimToken' = s.popupClaimToken,
      ports' = s.ports, swKeeper' = s.swKeeper, keeperClaimAudit' = s.keeperClaimAudit,
      phaseHistory' = s.phaseHistory, proverGateOrigin' = s.proverGateOrigin,
      terminalDeliveryOrigin' = s.terminalDeliveryOrigin,
      appProveSentOrigins' = s.appProveSentOrigins,
      lastRetiredPreState' = s.lastRetiredPreState,
      retiredDeliveryCount' = s.retiredDeliveryCount,
      popupSawProveRequest' = s.popupSawProveRequest,
      proverReturnAdmittedTriggered' = s.proverReturnAdmittedTriggered,
      proverProofPort' = s.proverProofPort, proverProofOps' = s.proverProofOps,
      credentialHandoffs' = s.credentialHandoffs, proverDeliveries' = s.proverDeliveries,
      outcomeHistory' = s.outcomeHistory, dupKeepTriggered' = s.dupKeepTriggered,
      keeperExpiredTriggered' = s.keeperExpiredTriggered,
      keeperPolicyMismatchTriggered' = s.keeperPolicyMismatchTriggered,
      fallbackUnavailableTriggered' = s.fallbackUnavailableTriggered,
      refusalTerminatedTriggered' = s.refusalTerminatedTriggered,
      lostAtNavTriggered' = s.lostAtNavTriggered, navRefusedTriggered' = s.navRefusedTriggered,
      windowLossDetectedTriggered' = s.windowLossDetectedTriggered,
      activeDupAbortedTriggered' = s.activeDupAbortedTriggered,
      postTerminalDupIgnoredTriggered' = s.postTerminalDupIgnoredTriggered,
      decoderClosedTriggered' = s.decoderClosedTriggered,
      bridgeResultRejectedTriggered' = s.bridgeResultRejectedTriggered,
      bmcDepth' = 0
    }
  }

  action bmcInitAtProverReady = {
    nondet rk = oneOf(Set(RetAccepted, RetDenied, RetInvalid))
    val s = mkAtProverReadySnapshot(rk)
    all {
      appOrigin' = s.appOrigin, appPhase' = s.appPhase, appOutcome' = s.appOutcome,
      appConnClosed' = s.appConnClosed, appSettleCount' = s.appSettleCount,
      appActivePort' = s.appActivePort, appPendingPort' = s.appPendingPort,
      appPendingGraceExpired' = s.appPendingGraceExpired,
      appRetiredPorts' = s.appRetiredPorts, appOpenerHandleAlive' = s.appOpenerHandleAlive,
      appPendingAuthNav' = s.appPendingAuthNav, appAuthDoneSeen' = s.appAuthDoneSeen,
      appProverFallbackSeen' = s.appProverFallbackSeen, appProvingObs' = s.appProvingObs,
      appProveSentCount' = s.appProveSentCount, nextAppSeq' = s.nextAppSeq,
      popupDoc' = s.popupDoc, popupOrigin' = s.popupOrigin, popupGen' = s.popupGen,
      popupIsolated' = s.popupIsolated, popupPort' = s.popupPort,
      popupPortStarted' = s.popupPortStarted, popupReturnKind' = s.popupReturnKind,
      popupAllowedAppOrigin' = s.popupAllowedAppOrigin,
      popupProverConsumedReturn' = s.popupProverConsumedReturn,
      popupProvingInFlight' = s.popupProvingInFlight, popupEnded' = s.popupEnded,
      popupOps' = s.popupOps, popupKeeperChecked' = s.popupKeeperChecked,
      popupFallbackDone' = s.popupFallbackDone,
      popupPrefetchWorkerReady' = s.popupPrefetchWorkerReady,
      popupPrefetchSent' = s.popupPrefetchSent, popupStartedSent' = s.popupStartedSent,
      hsReq' = s.hsReq, nextPortId' = s.nextPortId,
      nextClaimToken' = s.nextClaimToken, popupClaimToken' = s.popupClaimToken,
      ports' = s.ports, swKeeper' = s.swKeeper, keeperClaimAudit' = s.keeperClaimAudit,
      phaseHistory' = s.phaseHistory, proverGateOrigin' = s.proverGateOrigin,
      terminalDeliveryOrigin' = s.terminalDeliveryOrigin,
      appProveSentOrigins' = s.appProveSentOrigins,
      lastRetiredPreState' = s.lastRetiredPreState,
      retiredDeliveryCount' = s.retiredDeliveryCount,
      popupSawProveRequest' = s.popupSawProveRequest,
      proverReturnAdmittedTriggered' = s.proverReturnAdmittedTriggered,
      proverProofPort' = s.proverProofPort, proverProofOps' = s.proverProofOps,
      credentialHandoffs' = s.credentialHandoffs, proverDeliveries' = s.proverDeliveries,
      outcomeHistory' = s.outcomeHistory, dupKeepTriggered' = s.dupKeepTriggered,
      keeperExpiredTriggered' = s.keeperExpiredTriggered,
      keeperPolicyMismatchTriggered' = s.keeperPolicyMismatchTriggered,
      fallbackUnavailableTriggered' = s.fallbackUnavailableTriggered,
      refusalTerminatedTriggered' = s.refusalTerminatedTriggered,
      lostAtNavTriggered' = s.lostAtNavTriggered, navRefusedTriggered' = s.navRefusedTriggered,
      windowLossDetectedTriggered' = s.windowLossDetectedTriggered,
      activeDupAbortedTriggered' = s.activeDupAbortedTriggered,
      postTerminalDupIgnoredTriggered' = s.postTerminalDupIgnoredTriggered,
      decoderClosedTriggered' = s.decoderClosedTriggered,
      bridgeResultRejectedTriggered' = s.bridgeResultRejectedTriggered,
      bmcDepth' = 0
    }
  }

  action bmcInitTransportFifo = {
    val p1 = { ...emptyPort(1, 1, "app", "ccdp"), handshakeAcked: true }
    val s = {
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
    }
    all {
      appOrigin' = s.appOrigin, appPhase' = s.appPhase, appOutcome' = s.appOutcome,
      appConnClosed' = s.appConnClosed, appSettleCount' = s.appSettleCount,
      appActivePort' = s.appActivePort, appPendingPort' = s.appPendingPort,
      appPendingGraceExpired' = s.appPendingGraceExpired,
      appRetiredPorts' = s.appRetiredPorts, appOpenerHandleAlive' = s.appOpenerHandleAlive,
      appPendingAuthNav' = s.appPendingAuthNav, appAuthDoneSeen' = s.appAuthDoneSeen,
      appProverFallbackSeen' = s.appProverFallbackSeen, appProvingObs' = s.appProvingObs,
      appProveSentCount' = s.appProveSentCount, nextAppSeq' = s.nextAppSeq,
      popupDoc' = s.popupDoc, popupOrigin' = s.popupOrigin, popupGen' = s.popupGen,
      popupIsolated' = s.popupIsolated, popupPort' = s.popupPort,
      popupPortStarted' = s.popupPortStarted, popupReturnKind' = s.popupReturnKind,
      popupAllowedAppOrigin' = s.popupAllowedAppOrigin,
      popupProverConsumedReturn' = s.popupProverConsumedReturn,
      popupProvingInFlight' = s.popupProvingInFlight, popupEnded' = s.popupEnded,
      popupOps' = s.popupOps, popupKeeperChecked' = s.popupKeeperChecked,
      popupFallbackDone' = s.popupFallbackDone,
      popupPrefetchWorkerReady' = s.popupPrefetchWorkerReady,
      popupPrefetchSent' = s.popupPrefetchSent, popupStartedSent' = s.popupStartedSent,
      hsReq' = s.hsReq, nextPortId' = s.nextPortId,
      nextClaimToken' = s.nextClaimToken, popupClaimToken' = s.popupClaimToken,
      ports' = s.ports, swKeeper' = s.swKeeper, keeperClaimAudit' = s.keeperClaimAudit,
      phaseHistory' = s.phaseHistory, proverGateOrigin' = s.proverGateOrigin,
      terminalDeliveryOrigin' = s.terminalDeliveryOrigin,
      appProveSentOrigins' = s.appProveSentOrigins,
      lastRetiredPreState' = s.lastRetiredPreState,
      retiredDeliveryCount' = s.retiredDeliveryCount,
      popupSawProveRequest' = s.popupSawProveRequest,
      proverReturnAdmittedTriggered' = s.proverReturnAdmittedTriggered,
      proverProofPort' = s.proverProofPort, proverProofOps' = s.proverProofOps,
      credentialHandoffs' = s.credentialHandoffs, proverDeliveries' = s.proverDeliveries,
      outcomeHistory' = s.outcomeHistory, dupKeepTriggered' = s.dupKeepTriggered,
      keeperExpiredTriggered' = s.keeperExpiredTriggered,
      keeperPolicyMismatchTriggered' = s.keeperPolicyMismatchTriggered,
      fallbackUnavailableTriggered' = s.fallbackUnavailableTriggered,
      refusalTerminatedTriggered' = s.refusalTerminatedTriggered,
      lostAtNavTriggered' = s.lostAtNavTriggered, navRefusedTriggered' = s.navRefusedTriggered,
      windowLossDetectedTriggered' = s.windowLossDetectedTriggered,
      activeDupAbortedTriggered' = s.activeDupAbortedTriggered,
      postTerminalDupIgnoredTriggered' = s.postTerminalDupIgnoredTriggered,
      decoderClosedTriggered' = s.decoderClosedTriggered,
      bridgeResultRejectedTriggered' = s.bridgeResultRejectedTriggered,
      bmcDepth' = 0
    }
  }

  action bmcStep18 = all { bmcDepth < 18, step, bmcDepth' = bmcDepth + 1 }
  action bmcStepDeep10 = all { bmcDepth < 10, stepDeep, bmcDepth' = bmcDepth + 1 }
  action bmcStepTransportFifo14 = all { bmcDepth < 14, stepTransportFifo, bmcDepth' = bmcDepth + 1 }
}

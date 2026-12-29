// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity ^0.8.24;

import {CeremonyProfile} from "libid-contracts/ceremony/CeremonyProfile.sol";
import {HandleEscrow} from "libid-contracts/escrow/HandleEscrow.sol";
import {
    FeeToken,
    NoReturnToken,
    PayoutFeeToken,
    RejectEther,
    TestERC20,
    one
} from "libid-contracts/escrow/test/EscrowMocks.sol";
import {Create3} from "libid-contracts/factory/Create3.sol";
import {IdentityRegistry} from "libid-contracts/identity/IdentityRegistry.sol";
import {IIdentityRegistry} from "libid-contracts/identity/IIdentityRegistry.sol";

import {LibID} from "../src/LibID.sol";
import {LibIDTestBase} from "../src/test/LibIDTestBase.sol";

/// @notice A contract that uses LibID, as an integrator's would.
contract Consumer {
    function registry() external view returns (address) {
        return LibID.registry();
    }

    function escrow() external view returns (address) {
        return LibID.escrow();
    }

    function isAvailable() external view returns (bool) {
        return LibID.isAvailable();
    }

    function isEscrowAvailable() external view returns (bool) {
        return LibID.isEscrowAvailable();
    }

    function resolve(bytes32 platformId, string calldata handle) external view returns (address) {
        return LibID.resolve(platformId, handle);
    }

    function resolve(bytes32 platformId, string calldata handle, uint256 maxAge) external view returns (address) {
        return LibID.resolve(platformId, handle, maxAge);
    }

    function bindingOf(bytes32 platformId, string calldata handle) external view returns (address, uint64) {
        return LibID.bindingOf(platformId, handle);
    }

    function resolveId(bytes32 idNode) external view returns (address) {
        return LibID.resolveId(idNode);
    }

    function primaryHandleOf(address holder) external view returns (bytes32, string memory) {
        return LibID.primaryHandleOf(holder);
    }

    function isHolder(address account, bytes32 platformId, string calldata handle, uint256 maxAge)
        external
        view
        returns (bool)
    {
        return LibID.isHolder(account, platformId, handle, maxAge);
    }

    function gated(bytes32 platformId, string calldata handle, uint256 maxAge) external view returns (bool) {
        LibID.requireHolder(platformId, handle, maxAge);
        return true;
    }

    function pay(bytes32 platformId, string calldata handle, uint256 amount) external returns (bytes32) {
        return LibID.pay(platformId, handle, amount);
    }

    function payToken(bytes32 platformId, string calldata handle, address token, uint256 amount)
        external
        returns (bytes32)
    {
        return LibID.payToken(platformId, handle, token, amount);
    }

    function refund(bytes32 handleNode, address token, address recipient) external {
        LibID.refund(handleNode, token, recipient);
    }

    function contribution(bytes32 handleNode, address token) external view returns (uint256, uint64) {
        return LibID.contribution(handleNode, token);
    }

    receive() external payable {}
}

/// @notice `approve` reverts on zero, as BNB's does on Ethereum mainnet.
contract NoZeroApproveToken is TestERC20 {
    function approve(address spender, uint256 value) public override returns (bool) {
        require(value > 0, "zero approve");
        return super.approve(spender, value);
    }
}

/// @notice `approve` refuses to change a non-zero allowance, as USDT's does.
contract StrictApproveToken is TestERC20 {
    function approve(address spender, uint256 value) public override returns (bool) {
        require(value == 0 || allowance(msg.sender, spender) == 0, "reset first");
        return super.approve(spender, value);
    }

    function setAllowance(address owner, address spender, uint256 value) external {
        _approve(owner, spender, value);
    }
}

/// @notice `approve` answers with a word that is neither true nor false.
contract DirtyApproveToken is TestERC20 {
    function approve(address, uint256) public pure override returns (bool) {
        assembly {
            mstore(0, 2)
            return(0, 32)
        }
    }
}

/// @notice `approve` answers with one byte.
contract ShortApproveToken is TestERC20 {
    function approve(address, uint256) public pure override returns (bool) {
        assembly {
            mstore8(0, 1)
            return(0, 1)
        }
    }
}

/// @notice `approve` answers true followed by more words.
contract LongApproveToken is TestERC20 {
    function approve(address spender, uint256 value) public override returns (bool) {
        super.approve(spender, value);
        assembly {
            mstore(0, 1)
            mstore(32, 7)
            return(0, 64)
        }
    }
}

/// @notice `approve` answers true padded to 600 KB, to burn a caller that
///         copies the whole answer.
contract BombApproveToken is TestERC20 {
    function approve(address spender, uint256 value) public override returns (bool) {
        super.approve(spender, value);
        assembly {
            mstore(0, 1)
            return(0, 600000)
        }
    }
}

contract LibIDTest is LibIDTestBase {
    /// The factories every canonical address derives from, one per environment.
    /// From chain-configurations' networks/ethereum.toml and sepolia.toml.
    address constant FACTORY = 0x4aB4177683b8C3f40C487f9e765f77F0c5f5A023;
    address constant TESTNET_FACTORY = 0x5294f6c0f1F086f70c9b510Ba7990085D5976281;
    /// A platform no ceremony profile names.
    bytes32 constant MASTODON = keccak256("mastodon");
    /// A Google ID token lives an hour; its `exp` is the evidence time.
    uint64 constant GOOGLE_TOKEN_LIFETIME = 1 hours;

    address internal alice = makeAddr("alice");
    address internal bob = makeAddr("bob");

    Consumer internal consumer;

    function setUp() public {
        vm.warp(1_800_000_000);

        // The real contracts at their canonical addresses. X is left out, to
        // test a platform with no verifier.
        deployLibIDAt(LibID.registry(), LibID.escrow());
        addLibIDPlatform(LibID.GITHUB);
        addLibIDPlatform(LibID.GOOGLE);
        addLibIDPlatform(LibID.TELEGRAM);

        consumer = new Consumer();
        vm.deal(address(consumer), 10 ether);
    }

    // ─── Addresses ──────────────────────────────────────────────────

    /// The constants are the factory's CREATE3 addresses for the canonical
    /// names, computed here independently of the literals in LibID.
    function test_theAddressesAreTheFactoryAddressesOfTheCanonicalNames() public pure {
        assertEq(LibID.PRODUCTION_REGISTRY, Create3.addressOf(keccak256("libid.IdentityRegistry.2"), FACTORY));
        assertEq(LibID.PRODUCTION_ESCROW, Create3.addressOf(keccak256("libid.HandleEscrow.4"), FACTORY));
        assertEq(LibID.TESTNET_REGISTRY, Create3.addressOf(keccak256("libid.IdentityRegistry.2"), TESTNET_FACTORY));
        assertEq(LibID.TESTNET_ESCROW, Create3.addressOf(keccak256("libid.HandleEscrow.4"), TESTNET_FACTORY));
    }

    /// Sepolia, Arbitrum Sepolia and Eden testnet, by chain-configurations'
    /// chain ids, get the testnet addresses.
    function test_theTestnetsGetTheTestnetAddresses() public {
        uint256[3] memory testnets = [uint256(11155111), 421614, 3735928814];
        for (uint256 i; i < testnets.length; ++i) {
            vm.chainId(testnets[i]);
            assertEq(consumer.registry(), LibID.TESTNET_REGISTRY);
            assertEq(consumer.escrow(), LibID.TESTNET_ESCROW);
        }
    }

    /// Every other chain gets the production addresses: the production
    /// chains, a local anvil chain, and a testnet that is not listed.
    function test_everyOtherChainGetsTheProductionAddresses() public {
        uint256[7] memory others = [uint256(1), 42161, 8453, 56, 714, 31337, 11155420];
        for (uint256 i; i < others.length; ++i) {
            vm.chainId(others[i]);
            assertEq(consumer.registry(), LibID.PRODUCTION_REGISTRY);
            assertEq(consumer.escrow(), LibID.PRODUCTION_ESCROW);
        }
    }

    function test_thePlatformIdsAreTheContractsOwn() public pure {
        assertEq(LibID.GITHUB, CeremonyProfile.PLATFORM_GITHUB);
        assertEq(LibID.X, CeremonyProfile.PLATFORM_X);
        assertEq(LibID.GOOGLE, CeremonyProfile.PLATFORM_GOOGLE);
        assertEq(LibID.TELEGRAM, CeremonyProfile.PLATFORM_TELEGRAM);
    }

    /// The registry's and the test base's nodes match nodes computed apart
    /// from them: `printf '%s%s' libid.github.handle octocat | sha256sum`, and
    /// the same for `libid.github.user-id` and `583231`. libID-contracts'
    /// rust/identity/README.md gives their first bytes.
    function test_theNodesAreTheCircuitsNodes() public {
        _bind(alice, "583231", "Octocat", true);
        bytes32 handleNode = 0x381fb9d7d3b01214e58b94202ea10f78e169adef68bcc20d40c130deca6dfe74;
        bytes32 idNode = 0x475902b27989feb395b9b0cd3156aa573a9676c13155b8e7e3ddaf3e77181847;
        assertEq(libidRegistry.handleNodeOf(LibID.GITHUB, "octocat"), handleNode);
        assertEq(libidIdNode(LibID.GITHUB, "583231"), idNode);
        (address holder,) = libidRegistry.handleBinding(handleNode);
        assertEq(holder, alice);
        assertEq(consumer.resolveId(idNode), alice);
    }

    // ─── Resolving ──────────────────────────────────────────────────

    /// Only A-Z is folded: an at-sign or a space makes another handle,
    /// which nobody holds.
    function test_resolveFindsTheHolderWithCaseFolded() public {
        _bind(alice, "1001", "octocat", true);
        assertEq(consumer.resolve(LibID.GITHUB, "octocat"), alice);
        assertEq(consumer.resolve(LibID.GITHUB, "OctoCat"), alice);
        assertEq(consumer.resolve(LibID.GITHUB, "@octocat"), address(0));
        assertEq(consumer.resolve(LibID.GITHUB, " octocat"), address(0));
        assertEq(consumer.resolve(LibID.GITHUB, "nobody"), address(0));
        assertEq(consumer.resolve(LibID.GITHUB, "not a handle"), address(0));
    }

    /// A Google handle is an email address: case does not matter, a leading
    /// at-sign makes another handle.
    function test_aGoogleHandleIsTheAddressAsGoogleReportsIt() public {
        _bindGoogle(alice, "0xabc", "alice@gmail.com");
        assertEq(consumer.resolve(LibID.GOOGLE, "Alice@Gmail.com"), alice);
        assertEq(consumer.resolve(LibID.GOOGLE, "@alice@gmail.com"), address(0));
    }

    /// A Telegram handle binds and reads back, at the nodes sha256sum gives for
    /// `libid.telegram.handle` and `libid.telegram.user-id`.
    function test_aTelegramHandleReadsBack() public {
        bindHandle(alice, LibID.TELEGRAM, "777000", "Brynn_QX");
        assertEq(consumer.resolve(LibID.TELEGRAM, "brynn_QX"), alice);
        assertEq(consumer.resolve(LibID.TELEGRAM, "@brynn_qx"), address(0));
        assertEq(consumer.resolveId(0xca6542e19daaa153f9c325d8df762431ff6a6b4d03392e93147b79879ca91f59), alice);
        (address holder,) =
            libidRegistry.handleBinding(0xf6416e7788cea1d8d9d7ada243b2f998a33296b61db647298ce61722c04c925b);
        assertEq(holder, alice);
        _assertPrimary(alice, LibID.TELEGRAM, "brynn_qx");
    }

    /// X has no verifier here: its handles read as unheld, and paying one
    /// reverts because nobody can prove it.
    function test_aPlatformWithNoVerifierReadsAsUnheld() public {
        assertEq(consumer.resolve(LibID.X, "jack"), address(0));
        assertEq(consumer.resolve(LibID.X, "jack", 1 days), address(0));
        assertFalse(consumer.isHolder(alice, LibID.X, "jack", 1 days));
        (address holder, uint64 observedAt) = consumer.bindingOf(LibID.X, "jack");
        assertEq(holder, address(0));
        assertEq(observedAt, 0);
        _assertPrimary(alice, bytes32(0), "");
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(LibID.NotHolder.selector, address(0), alice));
        consumer.gated(LibID.X, "jack", 1 days);
        vm.expectRevert(abi.encodeWithSelector(HandleEscrow.PlatformAcceptsNoBindings.selector, LibID.X));
        consumer.pay(LibID.X, "jack", 1 ether);
    }

    function test_bindingOfTellsTheCasesApart() public {
        _bind(alice, "1001", "octocat", true);
        (address holder, uint64 observedAt) = consumer.bindingOf(LibID.GITHUB, "Octocat");
        assertEq(holder, alice);
        assertEq(observedAt, _provedAt(LibID.GITHUB, "octocat"));

        (holder, observedAt) = consumer.bindingOf(LibID.GITHUB, "nobody");
        assertEq(holder, address(0));
        assertEq(observedAt, 0);

        // A retired handle is unheld but keeps the time of its last proof.
        uint64 retiredAt = _provedAt(LibID.GITHUB, "octocat");
        _bind(alice, "1001", "octocat2", true);
        (holder, observedAt) = consumer.bindingOf(LibID.GITHUB, "octocat");
        assertEq(holder, address(0));
        assertEq(observedAt, retiredAt);
    }

    function test_everyReadRevertsForAnUnknownPlatform() public {
        bytes memory unknown = abi.encodeWithSelector(IIdentityRegistry.UnknownPlatform.selector, MASTODON);
        vm.expectRevert(unknown);
        consumer.resolve(MASTODON, "jack");
        vm.expectRevert(unknown);
        consumer.resolve(MASTODON, "jack", 1 days);
        vm.expectRevert(unknown);
        consumer.isHolder(alice, MASTODON, "jack", 1 days);
        vm.expectRevert(unknown);
        consumer.bindingOf(MASTODON, "jack");
        vm.prank(alice);
        vm.expectRevert(unknown);
        consumer.gated(MASTODON, "jack", 1 days);
        vm.expectRevert(unknown);
        consumer.pay(MASTODON, "jack", 1 ether);
    }

    function test_resolveWithAMaxAgeDropsOldProofs() public {
        _bind(alice, "1001", "octocat", true);
        uint64 provedAt = _provedAt(LibID.GITHUB, "octocat");
        assertEq(consumer.resolve(LibID.GITHUB, "octocat", 1 days), alice);
        vm.warp(provedAt + 1 days);
        assertEq(consumer.resolve(LibID.GITHUB, "octocat", 1 days), alice, "exactly maxAge old");
        vm.warp(provedAt + 1 days + 1);
        assertEq(consumer.resolve(LibID.GITHUB, "octocat", 1 days), address(0), "one second too old");
        assertEq(consumer.resolve(LibID.GITHUB, "nobody", 1 days), address(0));
    }

    /// The verifiers date a proof a fixed allowance before its evidence. With
    /// the notary's and Google's clocks on the block's, a GitHub proof made
    /// now reads 5 minutes old and a Google one an hour old.
    function test_aProofMadeNowReadsAsOldAsItsAllowance() public {
        _bind(alice, "1001", "octocat", true);
        assertFalse(consumer.isHolder(alice, LibID.GITHUB, "octocat", 5 minutes - 1));
        assertTrue(consumer.isHolder(alice, LibID.GITHUB, "octocat", 5 minutes));

        _bindGoogle(bob, "0xabc", "bob@gmail.com");
        assertFalse(consumer.isHolder(bob, LibID.GOOGLE, "bob@gmail.com", 1 hours - 1));
        assertTrue(consumer.isHolder(bob, LibID.GOOGLE, "bob@gmail.com", 1 hours));
    }

    /// The GitHub verifier accepts a session signed as far ahead of the block
    /// as its allowance, so a proof can have no age at all when bound.
    function test_aGitHubProofSignedAheadOfTheBlockCanHaveNoAge() public {
        _tick();
        uint64 blockTime = uint64(vm.getBlockTimestamp());
        uint64 ahead = CeremonyProfile.MAX_FUTURE_ATTESTATION_SKEW_SECONDS_GITHUB;
        uint64 allowance = CeremonyProfile.FUTURE_OBSERVATION_ALLOWANCE_SECONDS_GITHUB;
        if (ahead > allowance) ahead = allowance;
        _bindSignedAt(LibID.GITHUB, alice, "1001", "octocat", blockTime + ahead, true);

        uint64 youngest = allowance - ahead;
        assertEq(youngest, 0);
        assertEq(_provedAt(LibID.GITHUB, "octocat"), blockTime);
        assertTrue(consumer.isHolder(alice, LibID.GITHUB, "octocat", youngest));
    }

    /// The Google verifier accepts a token that expires as far ahead of the
    /// block as its allowance, so a proof can have no age at all when bound.
    function test_aGoogleProofExpiringAtTheAllowanceCanHaveNoAge() public {
        _tick();
        uint64 blockTime = uint64(vm.getBlockTimestamp());
        _bindGoogleExpiring(
            alice, "0xabc", "alice@gmail.com", blockTime + CeremonyProfile.FUTURE_OBSERVATION_ALLOWANCE_SECONDS_GOOGLE
        );
        assertEq(_provedAt(LibID.GOOGLE, "alice@gmail.com"), blockTime);
        assertTrue(consumer.isHolder(alice, LibID.GOOGLE, "alice@gmail.com", 0));
    }

    /// The verifiers accept a GitHub session up to an hour old, so a proof
    /// can be nearly 65 minutes old the moment it is bound.
    function test_aGitHubProofBoundLateIsAlreadyOverAnHourOld() public {
        _tick();
        uint64 blockTime = uint64(vm.getBlockTimestamp());
        uint64 oldest = blockTime - (CeremonyProfile.PROOF_LIFETIME_SECONDS_GITHUB - 1);
        _bindSignedAt(LibID.GITHUB, alice, "1001", "octocat", oldest, true);
        assertFalse(consumer.isHolder(alice, LibID.GITHUB, "octocat", 1 hours));
        assertFalse(consumer.isHolder(alice, LibID.GITHUB, "octocat", 65 minutes - 2));
        assertTrue(consumer.isHolder(alice, LibID.GITHUB, "octocat", 65 minutes - 1));
    }

    /// The Telegram verifier accepts a token issued up to 5 minutes ahead of the
    /// block, or up to an hour before it, so a proof can have no age at all when
    /// bound, or be nearly 65 minutes old.
    function test_aTelegramProofsAgeAtBothEndsOfItsWindow() public {
        _tick();
        uint64 blockTime = uint64(vm.getBlockTimestamp());
        uint64 newest = blockTime + CeremonyProfile.MAX_FUTURE_ATTESTATION_SKEW_SECONDS_TELEGRAM;
        _bindSignedAt(LibID.TELEGRAM, alice, "777000", "brynn_qx", newest, true);
        assertTrue(consumer.isHolder(alice, LibID.TELEGRAM, "brynn_qx", 0));

        uint64 oldest = blockTime - (CeremonyProfile.PROOF_LIFETIME_SECONDS_TELEGRAM - 1);
        _bindSignedAt(LibID.TELEGRAM, bob, "777001", "bob_tg", oldest, true);
        assertFalse(consumer.isHolder(bob, LibID.TELEGRAM, "bob_tg", 65 minutes - 2));
        assertTrue(consumer.isHolder(bob, LibID.TELEGRAM, "bob_tg", 65 minutes - 1));
    }

    /// The Google verifier accepts a token until it expires, so a proof can
    /// be nearly 2 hours old the moment it is bound.
    function test_aGoogleProofBoundLateIsAlreadyNearlyTwoHoursOld() public {
        _tick();
        _bindGoogleExpiring(alice, "0xabc", "alice@gmail.com", uint64(vm.getBlockTimestamp()) + 1);
        assertFalse(consumer.isHolder(alice, LibID.GOOGLE, "alice@gmail.com", 2 hours - 2));
        assertTrue(consumer.isHolder(alice, LibID.GOOGLE, "alice@gmail.com", 2 hours - 1));
    }

    function test_theLargestMaxAgeAcceptsAnyAge() public {
        _bind(alice, "1001", "octocat", true);
        vm.warp(_provedAt(LibID.GITHUB, "octocat") + 3650 days);
        assertEq(consumer.resolve(LibID.GITHUB, "octocat", type(uint256).max), alice);
        assertTrue(consumer.isHolder(alice, LibID.GITHUB, "octocat", type(uint256).max));
        assertFalse(consumer.isHolder(address(0), LibID.GITHUB, "nobody", type(uint256).max));
    }

    function test_resolveIdFollowsTheIdentityAcrossARename() public {
        _bind(alice, "1001", "octocat", true);
        _bind(alice, "1001", "octocat2", true);
        assertEq(consumer.resolveId(libidIdNode(LibID.GITHUB, "1001")), alice);
        assertEq(consumer.resolveId(libidIdNode(LibID.GITHUB, "2002")), address(0));
        assertEq(consumer.resolve(LibID.GITHUB, "octocat"), address(0));
    }

    function test_primaryHandleOfIsEmptyOnceTheHandleIsLost() public {
        _bind(alice, "1001", "octocat", true);
        _assertPrimary(alice, LibID.GITHUB, "octocat");
        _bind(bob, "2002", "octocat", false);
        _assertPrimary(alice, bytes32(0), "");
    }

    /// One primary handle per holder: a new one on another platform replaces it.
    function test_primaryHandleOfIsTheLatestPrimaryAcrossPlatforms() public {
        _bind(alice, "1001", "octocat", true);
        bindHandle(alice, LibID.GOOGLE, "0xabc", "alice@gmail.com");
        _assertPrimary(alice, LibID.GOOGLE, "alice@gmail.com");
        assertEq(consumer.resolve(LibID.GITHUB, "octocat"), alice);
    }

    function _assertPrimary(address holder, bytes32 platformId, string memory handle) private view {
        (bytes32 platform, string memory name) = consumer.primaryHandleOf(holder);
        assertEq(platform, platformId);
        assertEq(name, handle);
    }

    // ─── Gating ─────────────────────────────────────────────────────

    function test_isHolder() public {
        _bind(alice, "1001", "octocat", true);
        assertTrue(consumer.isHolder(alice, LibID.GITHUB, "octocat", 1 days));
        assertFalse(consumer.isHolder(bob, LibID.GITHUB, "octocat", 1 days));
        assertFalse(consumer.isHolder(address(0), LibID.GITHUB, "nobody", 1 days));
        vm.warp(_provedAt(LibID.GITHUB, "octocat") + 2 days);
        assertFalse(consumer.isHolder(alice, LibID.GITHUB, "octocat", 1 days));
    }

    function test_requireHolderLetsTheHolderIn() public {
        _bind(alice, "1001", "octocat", true);
        vm.prank(alice);
        assertTrue(consumer.gated(LibID.GITHUB, "octocat", 1 days));
    }

    function test_requireHolderNamesWhoHoldsTheHandle() public {
        _bind(alice, "1001", "octocat", true);
        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(LibID.NotHolder.selector, alice, bob));
        consumer.gated(LibID.GITHUB, "octocat", 1 days);

        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(LibID.NotHolder.selector, address(0), bob));
        consumer.gated(LibID.GITHUB, "nobody", 1 days);
    }

    /// A handle nobody holds must not let the zero address in, which is the
    /// sender of an `eth_call` that names none.
    function test_requireHolderNeverLetsTheZeroAddressIn() public {
        vm.prank(address(0));
        vm.expectRevert(abi.encodeWithSelector(LibID.NotHolder.selector, address(0), address(0)));
        consumer.gated(LibID.GITHUB, "nobody", type(uint256).max);
    }

    function test_requireHolderRefusesAnOldProof() public {
        _bind(alice, "1001", "octocat", true);
        uint64 provedAt = _provedAt(LibID.GITHUB, "octocat");
        vm.warp(provedAt + 2 days);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(LibID.ProofTooOld.selector, provedAt));
        consumer.gated(LibID.GITHUB, "octocat", 1 days);
    }

    // ─── Paying ─────────────────────────────────────────────────────

    function test_payReachesTheHolderAtOnce() public {
        _bind(alice, "1001", "octocat", true);
        bytes32 node = consumer.pay(LibID.GITHUB, "Octocat", 1 ether);
        assertEq(node, libidRegistry.handleNodeOf(LibID.GITHUB, "octocat"));
        assertEq(alice.balance, 1 ether);
    }

    /// `pay` returns the node the registry gives for the handle, which is the
    /// node the escrow books the deposit at, whatever formula derives it.
    function test_payReturnsTheNodeTheEscrowBooks() public {
        bytes32 node = keccak256("another node");
        vm.mockCall(
            LibID.registry(), abi.encodeCall(IdentityRegistry.handleNodeOf, (LibID.GITHUB, "carol")), abi.encode(node)
        );
        assertEq(consumer.pay(LibID.GITHUB, "carol", 1 ether), node);
        assertEq(libidEscrow.escrowed(node, LibID.NATIVE), 1 ether);

        TestERC20 token = new TestERC20();
        token.mint(address(consumer), 100);
        assertEq(consumer.payToken(LibID.GITHUB, "carol", address(token), 40), node);
        assertEq(libidEscrow.escrowed(node, address(token)), 40);
    }

    function test_payToAnUnheldHandleWaitsForItsHolder() public {
        bytes32 node = consumer.pay(LibID.GITHUB, "carol", 1 ether);
        assertEq(libidEscrow.escrowed(node, LibID.NATIVE), 1 ether);

        address carol = makeAddr("carol");
        _bind(carol, "3003", "carol", true);
        vm.prank(carol);
        libidEscrow.claim(node, one(LibID.NATIVE), carol);
        assertEq(carol.balance, 1 ether);
    }

    /// Nothing refuses text GitHub never issues: it escrows at a node nobody
    /// can claim, and only the paying contract takes it back.
    function test_aPaymentToTextThatIsNoHandleIsOnlyRefundable() public {
        bytes32 node = consumer.pay(LibID.GITHUB, "@carol", 1 ether);
        assertEq(node, libidRegistry.handleNodeOf(LibID.GITHUB, "@carol"));
        assertTrue(node != libidRegistry.handleNodeOf(LibID.GITHUB, "carol"));
        assertEq(libidEscrow.escrowed(node, LibID.NATIVE), 1 ether);

        address recipient = makeAddr("recipient");
        _passRefundGrace();
        consumer.refund(node, LibID.NATIVE, recipient);
        assertEq(recipient.balance, 1 ether);
    }

    /// The holder's code runs inside `pay`; a holder that refuses ETH makes
    /// the payment revert.
    function test_aHolderThatRefusesEtherMakesPayRevert() public {
        address holder = address(new RejectEther());
        _bind(holder, "4004", "refuser", true);
        vm.expectRevert(abi.encodeWithSelector(HandleEscrow.NativeTransferFailed.selector, holder, 1 ether));
        consumer.pay(LibID.GITHUB, "refuser", 1 ether);
    }

    function test_payTokenApprovesAndDeposits() public {
        TestERC20 token = new TestERC20();
        token.mint(address(consumer), 100);
        _bind(alice, "1001", "octocat", true);
        consumer.payToken(LibID.GITHUB, "octocat", address(token), 40);
        assertEq(token.balanceOf(alice), 40);
        assertEq(token.allowance(address(consumer), LibID.escrow()), 0);
    }

    function test_payTokenWorksWithATokenThatReturnsNothing() public {
        NoReturnToken token = new NoReturnToken();
        token.mint(address(consumer), 100);
        bytes32 node = consumer.payToken(LibID.GITHUB, "carol", address(token), 25);
        assertEq(libidEscrow.escrowed(node, address(token)), 25);
    }

    function test_payTokenWorksWithATokenThatRefusesAZeroApproval() public {
        NoZeroApproveToken token = new NoZeroApproveToken();
        token.mint(address(consumer), 100);
        bytes32 node = consumer.payToken(LibID.GITHUB, "carol", address(token), 25);
        assertEq(libidEscrow.escrowed(node, address(token)), 25);
    }

    function test_payTokenResetsAnAllowanceTheTokenWillNotChange() public {
        StrictApproveToken token = new StrictApproveToken();
        token.mint(address(consumer), 100);
        token.setAllowance(address(consumer), LibID.escrow(), 7);
        bytes32 node = consumer.payToken(LibID.GITHUB, "carol", address(token), 25);
        assertEq(libidEscrow.escrowed(node, address(token)), 25);
        assertEq(token.allowance(address(consumer), LibID.escrow()), 0);
    }

    /// The escrow books what arrives, so a token that takes a fee from the
    /// amount received still reaches the holder.
    function test_payTokenWorksWithATokenThatTakesAFeeFromTheAmount() public {
        FeeToken token = new FeeToken();
        token.mint(address(consumer), 1000);
        bytes32 node = consumer.payToken(LibID.GITHUB, "carol", address(token), 1000);
        assertEq(libidEscrow.escrowed(node, address(token)), 990);

        address carol = makeAddr("carol");
        _bind(carol, "3003", "carol", true);
        vm.prank(carol);
        libidEscrow.claim(node, one(address(token)), carol);
        assertEq(token.balanceOf(carol), 990);
    }

    function test_payTokenAcceptsATrueFollowedByMoreWords() public {
        LongApproveToken token = new LongApproveToken();
        token.mint(address(consumer), 100);
        bytes32 node = consumer.payToken(LibID.GITHUB, "carol", address(token), 25);
        assertEq(libidEscrow.escrowed(node, address(token)), 25);
    }

    /// Only the first word of the answer is copied: `payToken` costs the
    /// token's own `approve` plus the usual deposit, not a second copy of a
    /// huge answer.
    function test_aHugeApproveAnswerDoesNotBurnTheCallersGas() public {
        BombApproveToken token = new BombApproveToken();
        token.mint(address(consumer), 100);
        uint256 start = gasleft();
        token.approve(address(this), 1);
        uint256 approveCost = start - gasleft();

        start = gasleft();
        consumer.payToken(LibID.GITHUB, "carol", address(token), 25);
        assertLt(start - gasleft(), approveCost + 400_000);
    }

    function test_payTokenRefusesAnAddressWithoutCode() public {
        address notAToken = makeAddr("notAToken");
        vm.expectRevert(abi.encodeWithSelector(LibID.ApproveFailed.selector, notAToken));
        consumer.payToken(LibID.GITHUB, "carol", notAToken, 25);
    }

    function test_payTokenRefusesAnApproveAnswerThatIsNotTrue() public {
        address dirty = address(new DirtyApproveToken());
        vm.expectRevert(abi.encodeWithSelector(LibID.ApproveFailed.selector, dirty));
        consumer.payToken(LibID.GITHUB, "carol", dirty, 25);

        address short = address(new ShortApproveToken());
        vm.expectRevert(abi.encodeWithSelector(LibID.ApproveFailed.selector, short));
        consumer.payToken(LibID.GITHUB, "carol", short, 25);
    }

    // ─── Refunding ──────────────────────────────────────────────────

    function test_aContractTakesBackWhatItEscrowed() public {
        address recipient = makeAddr("recipient");
        bytes32 node = consumer.pay(LibID.GITHUB, "carol", 1 ether);
        _passRefundGrace();
        consumer.refund(node, LibID.NATIVE, recipient);
        assertEq(recipient.balance, 1 ether);
    }

    function test_aContractTakesBackTheTokensItEscrowed() public {
        TestERC20 token = new TestERC20();
        token.mint(address(consumer), 100);
        address recipient = makeAddr("recipient");
        bytes32 node = consumer.payToken(LibID.GITHUB, "carol", address(token), 40);
        _passRefundGrace();
        consumer.refund(node, address(token), recipient);
        assertEq(token.balanceOf(recipient), 40);
        assertEq(token.balanceOf(address(consumer)), 60);
        assertEq(libidEscrow.escrowed(node, address(token)), 0);
    }

    /// A token that takes a fee from what the escrow receives: the refund is
    /// what the escrow booked.
    function test_aRefundOfAFeeTakingTokenReturnsWhatWasBooked() public {
        FeeToken token = new FeeToken();
        token.mint(address(consumer), 1000);
        address recipient = makeAddr("recipient");
        bytes32 node = consumer.payToken(LibID.GITHUB, "carol", address(token), 1000);
        assertEq(libidEscrow.escrowed(node, address(token)), 990);
        _passRefundGrace();
        consumer.refund(node, address(token), recipient);
        assertEq(token.balanceOf(recipient), 990);
        assertEq(libidEscrow.escrowed(node, address(token)), 0);
    }

    /// A token that takes a fee from what the escrow sends out: the refund
    /// releases what was booked and the recipient gets it less the fee.
    function test_aRefundOfATokenThatTakesAFeeOnPayoutArrivesLessTheFee() public {
        PayoutFeeToken token = new PayoutFeeToken();
        token.mint(address(consumer), 1000);
        address recipient = makeAddr("recipient");
        bytes32 node = consumer.payToken(LibID.GITHUB, "carol", address(token), 1000);
        assertEq(libidEscrow.escrowed(node, address(token)), 1000);
        _passRefundGrace();
        consumer.refund(node, address(token), recipient);
        assertEq(token.balanceOf(recipient), 990);
        assertEq(libidEscrow.escrowed(node, address(token)), 0);
        assertEq(token.balanceOf(LibID.escrow()), 0);
    }

    function test_refundAfterTheHolderClaimedReverts() public {
        bytes32 node = consumer.pay(LibID.GITHUB, "carol", 1 ether);
        address carol = makeAddr("carol");
        _bind(carol, "3003", "carol", true);
        vm.prank(carol);
        libidEscrow.claim(node, one(LibID.NATIVE), carol);

        vm.expectRevert(
            abi.encodeWithSelector(HandleEscrow.NothingToRefund.selector, node, LibID.NATIVE, address(consumer))
        );
        consumer.refund(node, LibID.NATIVE, makeAddr("recipient"));
    }

    /// A refund opens `REFUND_GRACE` after the contract's last payment to the
    /// handle, as `contribution` reports, and each payment moves the date.
    function test_aRefundOpensAtTheDateContributionGives() public {
        bytes32 node = consumer.pay(LibID.GITHUB, "carol", 1 ether);
        vm.warp(block.timestamp + 1 days);
        consumer.pay(LibID.GITHUB, "carol", 1 ether);
        (uint256 amount, uint64 refundableAt) = consumer.contribution(node, LibID.NATIVE);
        assertEq(amount, 2 ether);
        assertEq(refundableAt, block.timestamp + libidEscrow.REFUND_GRACE());

        address recipient = makeAddr("recipient");
        vm.warp(refundableAt - 1);
        vm.expectRevert(
            abi.encodeWithSelector(
                HandleEscrow.RefundLocked.selector, node, LibID.NATIVE, address(consumer), refundableAt
            )
        );
        consumer.refund(node, LibID.NATIVE, recipient);

        vm.warp(refundableAt);
        consumer.refund(node, LibID.NATIVE, recipient);
        assertEq(recipient.balance, 2 ether);
        (amount,) = consumer.contribution(node, LibID.NATIVE);
        assertEq(amount, 0);
    }

    function _passRefundGrace() private {
        vm.warp(block.timestamp + libidEscrow.REFUND_GRACE());
    }

    // ─── Availability ───────────────────────────────────────────────

    function test_isAvailableWhenBothContractsAreThere() public view {
        assertTrue(consumer.isAvailable());
        assertTrue(consumer.isEscrowAvailable());
    }

    /// Reads and gates need only the registry; payments need the escrow too.
    function test_aChainWithOnlyTheRegistryStillReadsAndGates() public {
        _bind(alice, "1001", "octocat", true);
        vm.etch(LibID.escrow(), "");
        assertTrue(consumer.isAvailable());
        assertFalse(consumer.isEscrowAvailable());
        assertEq(consumer.resolve(LibID.GITHUB, "octocat", 1 days), alice);
        vm.prank(alice);
        assertTrue(consumer.gated(LibID.GITHUB, "octocat", 1 days));

        bytes memory unavailable = abi.encodeWithSelector(LibID.LibIDUnavailable.selector);
        vm.expectRevert(unavailable);
        consumer.pay(LibID.GITHUB, "octocat", 1 ether);
        vm.expectRevert(unavailable);
        consumer.payToken(LibID.GITHUB, "octocat", address(1), 1);
        vm.expectRevert(unavailable);
        consumer.refund(bytes32(0), LibID.NATIVE, bob);
    }

    /// An escrow that resolves through another registry is not this one's:
    /// it would book a payment at that registry's node, so paying reverts.
    /// What was escrowed before can still be refunded.
    function test_anEscrowBoundToAnotherRegistryIsNotAvailable() public {
        bytes32 node = consumer.pay(LibID.GITHUB, "carol", 1 ether);
        vm.mockCall(LibID.escrow(), abi.encodeWithSignature("registry()"), abi.encode(address(0xbeef)));
        assertFalse(consumer.isEscrowAvailable());

        bytes memory unavailable = abi.encodeWithSelector(LibID.LibIDUnavailable.selector);
        vm.expectRevert(unavailable);
        consumer.pay(LibID.GITHUB, "carol", 1 ether);
        TestERC20 token = new TestERC20();
        token.mint(address(consumer), 100);
        vm.expectRevert(unavailable);
        consumer.payToken(LibID.GITHUB, "carol", address(token), 40);

        address recipient = makeAddr("recipient");
        _passRefundGrace();
        consumer.refund(node, LibID.NATIVE, recipient);
        assertEq(recipient.balance, 1 ether);
    }

    /// An answer that is not a clean address is a plain no, not a revert.
    function test_aDirtyRegistryAnswerIsNotAvailable() public {
        uint256 dirty = uint256(uint160(LibID.registry())) | (uint256(1) << 200);
        vm.mockCall(LibID.escrow(), abi.encodeWithSignature("registry()"), abi.encode(dirty));
        assertFalse(consumer.isEscrowAvailable());
    }

    function test_everyCallRevertsClearlyWhereLibIDIsNotDeployed() public {
        vm.etch(LibID.registry(), "");
        vm.etch(LibID.escrow(), "");
        assertFalse(consumer.isAvailable());
        assertFalse(consumer.isEscrowAvailable());

        bytes memory unavailable = abi.encodeWithSelector(LibID.LibIDUnavailable.selector);
        vm.expectRevert(unavailable);
        consumer.resolve(LibID.GITHUB, "octocat");
        vm.expectRevert(unavailable);
        consumer.resolve(LibID.GITHUB, "octocat", 1 days);
        bytes32 idNode = libidIdNode(LibID.GITHUB, "1001");
        vm.expectRevert(unavailable);
        consumer.resolveId(idNode);
        vm.expectRevert(unavailable);
        consumer.primaryHandleOf(alice);
        vm.expectRevert(unavailable);
        consumer.isHolder(alice, LibID.GITHUB, "octocat", 1 days);
        vm.prank(alice);
        vm.expectRevert(unavailable);
        consumer.gated(LibID.GITHUB, "octocat", 1 days);
        vm.expectRevert(unavailable);
        consumer.pay(LibID.GITHUB, "octocat", 1 ether);
        vm.expectRevert(unavailable);
        consumer.payToken(LibID.GITHUB, "octocat", address(1), 1);
        vm.expectRevert(unavailable);
        consumer.refund(bytes32(0), LibID.NATIVE, bob);
    }

    // ─── Helpers ────────────────────────────────────────────────────

    function _provedAt(bytes32 platformId, string memory handle) internal view returns (uint64 observedAt) {
        (, observedAt) = libidRegistry.handleBinding(libidRegistry.handleNodeOf(platformId, handle));
    }

    /// Moves the clock a second, so each proof is newer than the last.
    function _tick() internal {
        vm.warp(vm.getBlockTimestamp() + 1);
    }

    /// Binds a GitHub handle from a session the notary signed in this block.
    function _bind(address who, string memory id, string memory handle, bool primary) internal {
        _tick();
        _bindSignedAt(LibID.GITHUB, who, id, handle, uint64(vm.getBlockTimestamp()), primary);
    }

    /// Binds a handle as the GitHub and Telegram verifiers date evidence signed
    /// at `createdAt`: the notary's session, or Telegram's token. They accept
    /// `createdAt` up to the skew and the allowance ahead of the block, until
    /// the proof lifetime has passed, and set `observedAt` to `createdAt` less
    /// the allowance.
    function _bindSignedAt(
        bytes32 platformId,
        address who,
        string memory id,
        string memory handle,
        uint64 createdAt,
        bool primary
    ) internal {
        uint64 blockTime = uint64(vm.getBlockTimestamp());
        uint64 allowance = CeremonyProfile.futureObservationAllowance(platformId);
        require(
            createdAt <= blockTime + CeremonyProfile.maxFutureAttestationSkew(platformId)
                && createdAt <= blockTime + allowance
                && blockTime < createdAt + CeremonyProfile.proofLifetime(platformId),
            "the verifier would refuse it"
        );
        bindHandle(who, platformId, id, handle, createdAt - allowance, primary);
    }

    /// Binds a Google handle from a token Google issued in this block.
    function _bindGoogle(address who, string memory id, string memory handle) internal {
        _tick();
        _bindGoogleExpiring(who, id, handle, uint64(vm.getBlockTimestamp()) + GOOGLE_TOKEN_LIFETIME);
    }

    /// Binds a Google handle as the Google verifier dates a token that expires
    /// at `exp`. The verifier accepts the token until it expires, if `exp` is
    /// no more than its allowance ahead of the block, and sets `observedAt` to
    /// `exp` less the allowance.
    function _bindGoogleExpiring(address who, string memory id, string memory handle, uint64 exp) internal {
        uint64 blockTime = uint64(vm.getBlockTimestamp());
        require(
            blockTime < exp && exp <= blockTime + CeremonyProfile.FUTURE_OBSERVATION_ALLOWANCE_SECONDS_GOOGLE,
            "the verifier would refuse it"
        );
        bindHandle(
            who, LibID.GOOGLE, id, handle, exp - CeremonyProfile.FUTURE_OBSERVATION_ALLOWANCE_SECONDS_GOOGLE, true
        );
    }
}

/// Reports who called it.
contract Caller {
    function caller() external view returns (address) {
        return msg.sender;
    }
}

/// `LibIDTestBase`'s entry points, as an integrator's tests use them.
contract LibIDTestBaseTest is LibIDTestBase {
    address internal alice = makeAddr("alice");
    address internal bob = makeAddr("bob");

    function setUp() public {
        vm.warp(1_800_000_000);
    }

    function deployLibIDFromOutside() external {
        deployLibID();
    }

    /// Every platform is set up, and a proof bound now reads as old as it
    /// would with the clocks in step: 5 minutes on GitHub, X and Telegram, an
    /// hour on Google.
    function test_deployLibIDSetsUpEveryPlatform() public {
        deployLibID();
        assertTrue(LibID.isEscrowAvailable());

        bindHandle(alice, LibID.GITHUB, "1001", "octocat");
        assertTrue(LibID.isHolder(alice, LibID.GITHUB, "octocat", 5 minutes));
        assertFalse(LibID.isHolder(alice, LibID.GITHUB, "octocat", 5 minutes - 1));

        bindHandle(alice, LibID.X, "2002", "jack");
        assertTrue(LibID.isHolder(alice, LibID.X, "jack", 5 minutes));
        assertFalse(LibID.isHolder(alice, LibID.X, "jack", 5 minutes - 1));

        bindHandle(alice, LibID.TELEGRAM, "777000", "brynn_qx");
        assertTrue(LibID.isHolder(alice, LibID.TELEGRAM, "brynn_qx", 5 minutes));
        assertFalse(LibID.isHolder(alice, LibID.TELEGRAM, "brynn_qx", 5 minutes - 1));

        bindHandle(alice, LibID.GOOGLE, "0xabc", "alice@gmail.com");
        assertTrue(LibID.isHolder(alice, LibID.GOOGLE, "alice@gmail.com", 1 hours));
        assertFalse(LibID.isHolder(alice, LibID.GOOGLE, "alice@gmail.com", 1 hours - 1));

        assertEq(LibID.resolve(LibID.GITHUB, "OctoCat"), alice);
        assertEq(LibID.resolve(LibID.X, "Jack"), alice);
        assertEq(LibID.resolve(LibID.GOOGLE, "Alice@Gmail.com"), alice);
        (bytes32 platform, string memory name) = LibID.primaryHandleOf(alice);
        assertEq(platform, LibID.GOOGLE);
        assertEq(name, "alice@gmail.com");
    }

    /// On a testnet's chain id, libID goes to the testnet addresses, and a
    /// contract reads, pays and refunds there.
    function test_deployLibIDOnATestnetUsesTheTestnetAddresses() public {
        vm.chainId(11155111);
        deployLibID();
        assertEq(address(libidRegistry), LibID.TESTNET_REGISTRY);
        assertEq(address(libidEscrow), LibID.TESTNET_ESCROW);
        assertEq(LibID.PRODUCTION_REGISTRY.code.length, 0);
        assertEq(LibID.PRODUCTION_ESCROW.code.length, 0);
        Consumer consumer = new Consumer();
        assertEq(consumer.escrow(), LibID.TESTNET_ESCROW);
        assertTrue(consumer.isAvailable());
        assertTrue(consumer.isEscrowAvailable());
        bindHandle(alice, LibID.GITHUB, "1001", "octocat");
        assertEq(consumer.resolve(LibID.GITHUB, "octocat"), alice);

        vm.deal(address(consumer), 1 ether);
        TestERC20 token = new TestERC20();
        token.mint(address(consumer), 40);
        bytes32 node = consumer.pay(LibID.GITHUB, "carol", 1 ether);
        assertEq(consumer.payToken(LibID.GITHUB, "carol", address(token), 40), node);
        (, uint64 refundableAt) = consumer.contribution(node, LibID.NATIVE);
        vm.warp(refundableAt);
        consumer.refund(node, LibID.NATIVE, bob);
        consumer.refund(node, address(token), bob);
        assertEq(bob.balance, 1 ether);
        assertEq(token.balanceOf(bob), 40);
    }

    /// On a local chain, libID goes to the production addresses.
    function test_deployLibIDOnALocalChainUsesTheProductionAddresses() public {
        assertEq(block.chainid, 31337);
        deployLibID();
        assertEq(address(libidRegistry), LibID.PRODUCTION_REGISTRY);
        assertEq(address(libidEscrow), LibID.PRODUCTION_ESCROW);
        assertEq(LibID.TESTNET_REGISTRY.code.length, 0);
    }

    /// Each bind moves the clock, so binds in one block do not refuse each
    /// other as stale.
    function test_bindsInOneBlockAreEachNewer() public {
        deployLibID();
        bindHandle(alice, LibID.GITHUB, "1001", "octocat");
        bindHandle(bob, LibID.GITHUB, "2002", "octocat");
        bindHandle(alice, LibID.GITHUB, "1001", "octocat2");
        assertEq(LibID.resolve(LibID.GITHUB, "octocat"), bob);
        assertEq(LibID.resolve(LibID.GITHUB, "octocat2"), alice);
    }

    /// A test's clock starts near zero, earlier than a proof's age.
    function test_bindHandleWorksAtTheStartOfATest() public {
        vm.warp(1);
        deployLibID();
        bindHandle(alice, LibID.GOOGLE, "0xabc", "alice@gmail.com");
        assertTrue(LibID.isHolder(alice, LibID.GOOGLE, "alice@gmail.com", 1 hours));
        assertFalse(LibID.isHolder(alice, LibID.GOOGLE, "alice@gmail.com", 1 hours - 1));
    }

    function test_bindHandleTakesTheProofTime() public {
        deployLibID();
        bindHandle(alice, LibID.GITHUB, "1001", "octocat", 1_700_000_000, false);
        (address holder, uint64 observedAt) = LibID.bindingOf(LibID.GITHUB, "octocat");
        assertEq(holder, alice);
        assertEq(observedAt, 1_700_000_000);
        (bytes32 platform, string memory name) = LibID.primaryHandleOf(alice);
        assertEq(platform, bytes32(0));
        assertEq(name, "");
    }

    /// A second call uses what the first deployed.
    function test_aSecondDeployKeepsTheFirst() public {
        deployLibID();
        bindHandle(alice, LibID.GITHUB, "1001", "octocat");
        deployLibID();
        assertEq(LibID.resolve(LibID.GITHUB, "octocat"), alice);
        bindHandle(bob, LibID.GITHUB, "2002", "hubot");
        assertEq(LibID.resolve(LibID.GITHUB, "hubot"), bob);
    }

    function test_codeThatIsNotLibIDIsRefused() public {
        vm.etch(LibID.registry(), hex"00");
        vm.expectRevert(bytes("LibIDTestBase: code at the addresses is not a libID deployment"));
        this.deployLibIDFromOutside();
    }

    /// The test's own prank survives every call into the base.
    function test_theTestsPrankSurvives() public {
        Caller caller = new Caller();
        address carol = makeAddr("carol");

        vm.startPrank(carol);
        deployLibID();
        bindHandle(alice, LibID.GITHUB, "1001", "octocat");
        assertEq(caller.caller(), carol);
        assertEq(caller.caller(), carol);
        vm.stopPrank();

        vm.prank(carol);
        bindHandle(bob, LibID.GITHUB, "2002", "hubot");
        assertEq(caller.caller(), carol);
        assertEq(caller.caller(), address(this));
        assertEq(LibID.resolve(LibID.GITHUB, "hubot"), bob);
    }
}

/// Runs LibID against a live deployment, on a local fork of the chain in the
/// RPC URL in `rpcVariable`. Skipped when that is empty, unless
/// LIBID_REQUIRE_FORK is set, as CI sets it: then a missing RPC fails. Where
/// the chain has no code at LibID's addresses, only
/// `test_isAvailableOnlyWhereDeployed` runs; where it has the registry but
/// not the escrow, the tests that pay are skipped.
abstract contract ForkTest is LibIDTestBase {
    Consumer internal consumer;
    IdentityRegistry internal registry;
    HandleEscrow internal escrow;

    function rpcVariable() internal pure virtual returns (string memory);

    /// The addresses LibID must pick on this chain.
    function expectedAddresses() internal pure virtual returns (address registry_, address escrow_);

    function setUp() public {
        string memory rpc = vm.envOr(rpcVariable(), string(""));
        if (bytes(rpc).length == 0) {
            require(
                !vm.envOr("LIBID_REQUIRE_FORK", false),
                string.concat("LIBID_REQUIRE_FORK is set but ", rpcVariable(), " is empty")
            );
            vm.skip(true);
        }
        vm.createSelectFork(rpc);
        consumer = new Consumer();
        (address registry_, address escrow_) = expectedAddresses();
        assertEq(consumer.registry(), registry_);
        assertEq(consumer.escrow(), escrow_);
        registry = IdentityRegistry(registry_);
        escrow = HandleEscrow(escrow_);
    }

    /// Skips a test that needs the registry where the chain has none yet.
    modifier deployed() {
        if (address(registry).code.length == 0) vm.skip(true, "libID is not deployed on this chain yet");
        _;
    }

    /// Skips a test that needs both contracts where the chain lacks one.
    modifier escrowDeployed() {
        if (address(registry).code.length == 0 || address(escrow).code.length == 0) {
            vm.skip(true, "the libID escrow is not deployed on this chain yet");
        }
        _;
    }

    /// The library reports what is deployed, and reverts `LibIDUnavailable`
    /// where nothing is.
    function test_isAvailableOnlyWhereDeployed() public {
        bool live = address(registry).code.length != 0;
        assertEq(consumer.isAvailable(), live);
        assertEq(consumer.isEscrowAvailable(), live && address(escrow).code.length != 0);
        if (live) return;
        vm.expectRevert(abi.encodeWithSelector(LibID.LibIDUnavailable.selector));
        consumer.resolve(LibID.GITHUB, "octocat");
    }

    function test_theEmbeddedAddressesRunLibID() public escrowDeployed {
        assertTrue(consumer.isAvailable());
        assertTrue(consumer.isEscrowAvailable());
        assertEq(address(escrow.registry()), address(registry));
    }

    /// The live registry knows every platform LibID names: a read of one it does
    /// not know reverts `UnknownPlatform`.
    function test_theRegistryKnowsEveryPlatform() public deployed {
        bytes32[4] memory platforms = [LibID.GITHUB, LibID.X, LibID.GOOGLE, LibID.TELEGRAM];
        for (uint256 i; i < platforms.length; ++i) {
            assertEq(consumer.resolve(platforms[i], "not a handle"), address(0));
        }
    }

    /// GitHub never issues a handle with a space, so nobody can hold it.
    function test_textGitHubCannotIssueIsUnheld() public deployed {
        _assertUnheld("not a handle");
    }

    /// Escrows ETH and a token for a handle nobody holds, at the node the
    /// live registry gives, and takes both back.
    function test_aPaymentToAnUnheldHandleIsEscrowedAndRefunded() public escrowDeployed {
        string memory handle = _unheldHandle();
        bytes32 expected = registry.handleNodeOf(LibID.GITHUB, handle);
        address recipient = makeAddr(string.concat(handle, " recipient"));
        assertEq(recipient.code.length, 0);
        uint256 before = recipient.balance;
        vm.deal(address(consumer), 1 ether);

        bytes32 node = consumer.pay(LibID.GITHUB, handle, 1 ether);
        assertEq(node, expected);
        assertEq(escrow.escrowed(node, LibID.NATIVE), 1 ether);
        (uint256 amount, uint64 refundableAt) = consumer.contribution(node, LibID.NATIVE);
        assertEq(amount, 1 ether);
        vm.warp(refundableAt);
        consumer.refund(node, LibID.NATIVE, recipient);
        assertEq(recipient.balance - before, 1 ether);
        assertEq(escrow.escrowed(node, LibID.NATIVE), 0);

        TestERC20 token = new TestERC20();
        token.mint(address(consumer), 100);
        assertEq(consumer.payToken(LibID.GITHUB, handle, address(token), 40), expected);
        assertEq(escrow.escrowed(node, address(token)), 40);
        (, refundableAt) = consumer.contribution(node, address(token));
        vm.warp(refundableAt);
        consumer.refund(node, address(token), recipient);
        assertEq(token.balanceOf(recipient), 40);
        assertEq(escrow.escrowed(node, address(token)), 0);
    }

    /// `LibIDTestBase` uses the live deployment and binds through it.
    function test_theTestBaseBindsOnTheLiveDeployment() public escrowDeployed {
        deployLibID();
        assertEq(address(libidRegistry), address(registry));
        assertEq(address(libidEscrow), address(escrow));

        string memory handle = _unheldHandle();
        // An address new to the run: a well-known test address can carry
        // code on a live chain.
        address alice = makeAddr(handle);
        assertEq(alice.code.length, 0);
        bindHandle(alice, LibID.GITHUB, vm.toString(vm.randomUint(64)), handle);
        assertEq(consumer.resolve(LibID.GITHUB, handle), alice);
        assertTrue(consumer.isHolder(alice, LibID.GITHUB, handle, 5 minutes));
        assertFalse(consumer.isHolder(alice, LibID.GITHUB, handle, 5 minutes - 1));
        (address holder, uint64 observedAt) = consumer.bindingOf(LibID.GITHUB, handle);
        assertEq(holder, alice);
        assertEq(observedAt, vm.getBlockTimestamp() - 5 minutes);

        vm.deal(address(consumer), 1 ether);
        uint256 before = alice.balance;
        consumer.pay(LibID.GITHUB, handle, 1 ether);
        assertEq(alice.balance - before, 1 ether);
    }

    /// A GitHub handle new to each run, so nobody holds it on the fork.
    function _unheldHandle() private view returns (string memory handle) {
        handle = string.concat("libid-fork-", vm.toString(vm.randomUint(64)));
        _assertUnheld(handle);
    }

    /// Nobody holds the GitHub `handle`, by every read, and no proof of it
    /// was ever bound.
    function _assertUnheld(string memory handle) private view {
        assertEq(consumer.resolve(LibID.GITHUB, handle), address(0));
        assertFalse(consumer.isHolder(address(0), LibID.GITHUB, handle, type(uint256).max));
        (address holder, uint64 observedAt) = consumer.bindingOf(LibID.GITHUB, handle);
        assertEq(holder, address(0));
        assertEq(observedAt, 0);
    }
}

/// LibID against Ethereum mainnet.
contract LibIDForkTest is ForkTest {
    function rpcVariable() internal pure override returns (string memory) {
        return "ETH_RPC_URL";
    }

    function expectedAddresses() internal pure override returns (address, address) {
        return (LibID.PRODUCTION_REGISTRY, LibID.PRODUCTION_ESCROW);
    }
}

/// LibID against a testnet chain.
abstract contract TestnetForkTest is ForkTest {
    function expectedAddresses() internal pure override returns (address, address) {
        return (LibID.TESTNET_REGISTRY, LibID.TESTNET_ESCROW);
    }
}

/// LibID against Sepolia.
contract LibIDSepoliaForkTest is TestnetForkTest {
    function rpcVariable() internal pure override returns (string memory) {
        return "SEPOLIA_RPC_URL";
    }
}

/// LibID against Eden testnet.
contract LibIDEdenForkTest is TestnetForkTest {
    function rpcVariable() internal pure override returns (string memory) {
        return "EDEN_RPC_URL";
    }
}

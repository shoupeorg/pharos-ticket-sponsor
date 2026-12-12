// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.20;

import {ISponsor} from "../contracts/interfaces/ISponsor.sol";
import {VoucherSponsor} from "../contracts/VoucherSponsor.sol";

/// @dev Minimal Foundry cheatcode surface so the tests need no external libraries.
interface Vm {
    function prank(address sender) external;
    function chainId(uint256 newChainId) external;
    function addr(uint256 privateKey) external pure returns (address);
    function sign(uint256 privateKey, bytes32 digest) external pure returns (uint8 v, bytes32 r, bytes32 s);
    function record() external;
    function accesses(address target) external returns (bytes32[] memory reads, bytes32[] memory writes);
    function assume(bool condition) external pure;
}

contract MockRegistry {
    mapping(address => uint256) public lockedBalanceOf;
    mapping(address => uint256) public maxGasPriceOf;

    function lockFor(address sponsor) external payable {
        lockedBalanceOf[sponsor] += msg.value;
    }

    function setMaxGasPrice(uint256 price) external {
        maxGasPriceOf[msg.sender] = price;
    }

    function withdrawalOf(address) external pure returns (uint256, uint256) {
        return (0, 0);
    }
}

contract MockGame {
    uint256 public plays;

    function play(uint256 n) external {
        require(n > 0, "zero");
        plays += n;
    }

    function withdrawAll() external {}
}

contract VoucherSponsorTest {
    Vm internal constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    uint256 internal constant CHAIN_ID = 688689;
    uint256 internal constant FEE = 10 gwei;
    uint64 internal constant GAS = 60_000;
    uint64 internal constant GLOBAL_GAS_CAP = 300_000;
    uint32 internal constant SERIALS = 5;
    uint96 internal constant MAX_BUDGET = 0.01 ether;
    uint96 internal constant BUDGET = 0.002 ether;

    uint256 internal constant ISSUER_PK = 0x1551;
    uint256 internal constant ATTACKER_PK = 0xBAD;
    address internal constant OPERATOR = address(0x0FE1);
    address internal constant A = address(0xA11CE);
    address internal constant B = address(0xB0B);
    address internal constant C = address(0xC0FFEE);

    address internal issuer;
    MockRegistry internal registry;
    MockGame internal game;
    MockGame internal otherApp;
    VoucherSponsor internal sponsor;

    function setUp() public {
        vm.chainId(CHAIN_ID);
        issuer = vm.addr(ISSUER_PK);
        registry = new MockRegistry();
        game = new MockGame();
        otherApp = new MockGame();
        sponsor = new VoucherSponsor(address(registry), issuer, OPERATOR, SERIALS, MAX_BUDGET, GLOBAL_GAS_CAP);
        sponsor.setAllowedTarget(address(game), true);
        sponsor.setPaused(false);
    }

    // ------------------------------------------------------------------ helpers

    function _voucher(address sender, uint32 serial) internal view returns (VoucherSponsor.Voucher memory) {
        return VoucherSponsor.Voucher({
            sender: sender,
            target: address(game),
            selector: MockGame.play.selector,
            maxGasLimit: 100_000,
            budgetWei: BUDGET,
            epoch: sponsor.epoch(),
            serial: serial
        });
    }

    function _encode(VoucherSponsor.Voucher memory t, uint8 v, bytes32 r, bytes32 s)
        internal
        pure
        returns (bytes memory)
    {
        return abi.encodePacked(
            abi.encode(t.sender, t.target, t.selector, t.maxGasLimit, t.budgetWei, t.epoch, t.serial), r, s, v
        );
    }

    function _signed(VoucherSponsor.Voucher memory t, uint256 pk) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, sponsor.voucherDigest(t));
        return _encode(t, v, r, s);
    }

    function _ctx(address sender, address to, bytes memory data, uint64 gasLimit, bytes memory payerData)
        internal
        pure
        returns (ISponsor.PaymentContext memory ctx)
    {
        ISponsor.Call[] memory calls = new ISponsor.Call[](1);
        calls[0] = ISponsor.Call({to: to, value: 0, data: data});
        ctx = ISponsor.PaymentContext({
            chainId: CHAIN_ID,
            sender: sender,
            nonce: 1,
            gasLimit: gasLimit,
            maxFeePerGas: FEE,
            effectivePriorityFeePerGas: 0,
            calls: calls,
            payerData: payerData
        });
    }

    function _playCtx(address sender, bytes memory payerData) internal view returns (ISponsor.PaymentContext memory) {
        return _ctx(sender, address(game), abi.encodeCall(MockGame.play, (1)), GAS, payerData);
    }

    function _decision(ISponsor.PaymentContext memory ctx) internal view returns (VoucherSponsor.Decision d) {
        (d,,) = sponsor.checkPayment(ctx);
    }

    function _willPay(ISponsor.PaymentContext memory ctx) internal returns (bool ok) {
        vm.prank(ctx.sender);
        ok = sponsor.willPay(ctx);
    }

    function _expect(ISponsor.PaymentContext memory ctx, VoucherSponsor.Decision want) internal {
        require(_decision(ctx) == want, "unexpected decision");
        if (want != VoucherSponsor.Decision.Approved) {
            vm.record();
            require(!_willPay(ctx), "should decline");
            (, bytes32[] memory writes) = vm.accesses(address(sponsor));
            require(writes.length == 0, "decline must not write");
        }
    }

    // ------------------------------------------------------------------ happy path

    function test_ValidVoucherIsApprovedAndChargesItsSerial() public {
        ISponsor.PaymentContext memory ctx = _playCtx(A, _signed(_voucher(A, 0), ISSUER_PK));
        (VoucherSponsor.Decision d, uint256 reserve, uint256 remaining) = sponsor.checkPayment(ctx);
        require(d == VoucherSponsor.Decision.Approved, "preview");
        require(reserve == uint256(GAS) * FEE, "reserve");
        require(remaining == BUDGET, "remaining before");

        require(_willPay(ctx), "approve");
        (address holder, uint256 spent) = sponsor.serialOf(1, 0);
        require(holder == A && spent == uint256(GAS) * FEE, "serial");
    }

    function test_WillPayWritesExactlyOneSlot() public {
        ISponsor.PaymentContext memory ctx = _playCtx(A, _signed(_voucher(A, 0), ISSUER_PK));
        vm.record();
        require(_willPay(ctx), "approve");
        (, bytes32[] memory writes) = vm.accesses(address(sponsor));
        require(writes.length == 1, "one slot only");
    }

    function test_DifferentUsersWriteDifferentSlots() public {
        vm.record();
        require(_willPay(_playCtx(A, _signed(_voucher(A, 0), ISSUER_PK))), "A");
        (, bytes32[] memory wa) = vm.accesses(address(sponsor));
        vm.record();
        require(_willPay(_playCtx(B, _signed(_voucher(B, 1), ISSUER_PK))), "B");
        (, bytes32[] memory wb) = vm.accesses(address(sponsor));
        require(wa.length == 1 && wb.length == 1 && wa[0] != wb[0], "disjoint write sets");
    }

    function test_VoucherIsReusableUntilBudgetRunsOut() public {
        bytes memory pd = _signed(_voucher(A, 0), ISSUER_PK);
        uint256 per = uint256(GAS) * FEE; // 0.0006 PROS
        uint256 approvals;
        while (_willPay(_playCtx(A, pd))) approvals++;
        require(approvals == BUDGET / per, "approvals");
        _expect(_playCtx(A, pd), VoucherSponsor.Decision.InsufficientBudget);
    }

    // ------------------------------------------------------------------ identity

    function test_NoVoucherIsDeclined() public {
        _expect(_playCtx(C, ""), VoucherSponsor.Decision.MissingVoucher);
    }

    function test_DirectCallerCannotDescribeAnotherSender() public {
        ISponsor.PaymentContext memory ctx = _playCtx(A, _signed(_voucher(A, 0), ISSUER_PK));
        vm.prank(C);
        require(!sponsor.willPay(ctx), "sender mismatch must decline");
    }

    function test_StolenVoucherIsDeclined() public {
        // C copies A's voucher bytes into its own transaction.
        _expect(_playCtx(C, _signed(_voucher(A, 0), ISSUER_PK)), VoucherSponsor.Decision.VoucherForOtherSender);
    }

    function test_ForgedVoucherIsDeclined() public {
        _expect(_playCtx(C, _signed(_voucher(C, 0), ATTACKER_PK)), VoucherSponsor.Decision.BadSignature);
    }

    function test_EditedBudgetBreaksTheSignature() public {
        VoucherSponsor.Voucher memory t = _voucher(A, 0);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(ISSUER_PK, sponsor.voucherDigest(t));
        t.budgetWei = MAX_BUDGET;
        _expect(_playCtx(A, _encode(t, v, r, s)), VoucherSponsor.Decision.BadSignature);
    }

    function test_HighSSignatureIsRejected() public {
        VoucherSponsor.Voucher memory t = _voucher(A, 0);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(ISSUER_PK, sponsor.voucherDigest(t));
        uint256 n = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141;
        bytes32 highS = bytes32(n - uint256(s));
        uint8 flipped = v == 27 ? 28 : 27;
        _expect(_playCtx(A, _encode(t, flipped, r, highS)), VoucherSponsor.Decision.BadSignature);
    }

    function test_SerialBelongsToFirstHolder() public {
        // A buggy issuer signs serial 0 for both A and B. Only the first user keeps the serial.
        require(_willPay(_playCtx(A, _signed(_voucher(A, 0), ISSUER_PK))), "A first");
        _expect(_playCtx(B, _signed(_voucher(B, 0), ISSUER_PK)), VoucherSponsor.Decision.SerialTaken);
    }

    // ------------------------------------------------------------------ call isolation

    function test_WrongTargetIsDeclined() public {
        bytes memory pd = _signed(_voucher(A, 0), ISSUER_PK);
        ISponsor.PaymentContext memory ctx =
            _ctx(A, address(otherApp), abi.encodeCall(MockGame.play, (1)), GAS, pd);
        _expect(ctx, VoucherSponsor.Decision.TargetMismatch);
    }

    function test_TargetMustBeAllowlistedEvenWithValidSignature() public {
        VoucherSponsor.Voucher memory t = _voucher(A, 0);
        t.target = address(otherApp);
        ISponsor.PaymentContext memory ctx =
            _ctx(A, address(otherApp), abi.encodeCall(MockGame.play, (1)), GAS, _signed(t, ISSUER_PK));
        _expect(ctx, VoucherSponsor.Decision.TargetNotAllowed);
    }

    function test_WrongSelectorIsDeclined() public {
        bytes memory pd = _signed(_voucher(A, 0), ISSUER_PK);
        ISponsor.PaymentContext memory ctx =
            _ctx(A, address(game), abi.encodeCall(MockGame.withdrawAll, ()), GAS, pd);
        _expect(ctx, VoucherSponsor.Decision.SelectorMismatch);
    }

    function test_NonZeroValueIsDeclined() public {
        ISponsor.PaymentContext memory ctx = _playCtx(A, _signed(_voucher(A, 0), ISSUER_PK));
        ctx.calls[0].value = 1;
        _expect(ctx, VoucherSponsor.Decision.NonZeroValue);
    }

    function test_BatchedCallsAreDeclined() public {
        ISponsor.PaymentContext memory ctx = _playCtx(A, _signed(_voucher(A, 0), ISSUER_PK));
        ISponsor.Call[] memory calls = new ISponsor.Call[](2);
        calls[0] = ctx.calls[0];
        calls[1] = ctx.calls[0];
        ctx.calls = calls;
        _expect(ctx, VoucherSponsor.Decision.NotSingleCall);
    }

    function test_InflatedGasLimitIsDeclined() public {
        bytes memory pd = _signed(_voucher(A, 0), ISSUER_PK);
        _expect(
            _ctx(A, address(game), abi.encodeCall(MockGame.play, (1)), 100_001, pd),
            VoucherSponsor.Decision.GasLimitTooHigh
        );
    }

    function test_GlobalGasCapAppliesEvenIfVoucherAllowsMore() public {
        VoucherSponsor.Voucher memory t = _voucher(A, 0);
        t.maxGasLimit = 1_000_000;
        ISponsor.PaymentContext memory ctx = _ctx(
            A, address(game), abi.encodeCall(MockGame.play, (1)), GLOBAL_GAS_CAP + 1, _signed(t, ISSUER_PK)
        );
        _expect(ctx, VoucherSponsor.Decision.GasLimitTooHigh);
    }

    // ------------------------------------------------------------------ expiry and caps

    function test_AdvancingTheEpochVoidsOldVouchers() public {
        bytes memory pd = _signed(_voucher(A, 0), ISSUER_PK);
        require(_willPay(_playCtx(A, pd)), "valid today");
        vm.prank(OPERATOR);
        sponsor.advanceEpoch();
        _expect(_playCtx(A, pd), VoucherSponsor.Decision.WrongEpoch);
        // A fresh voucher for the new epoch works at once.
        require(_willPay(_playCtx(A, _signed(_voucher(A, 0), ISSUER_PK))), "new epoch voucher");
    }

    function test_RotatingTheIssuerVoidsOldVouchers() public {
        bytes memory pd = _signed(_voucher(A, 0), ISSUER_PK);
        sponsor.setIssuer(vm.addr(0x2222));
        _expect(_playCtx(A, pd), VoucherSponsor.Decision.BadSignature);
    }

    function test_SerialAboveSerialCountIsDeclined() public {
        _expect(_playCtx(A, _signed(_voucher(A, SERIALS), ISSUER_PK)), VoucherSponsor.Decision.SerialOutOfRange);
    }

    function test_OversizedBudgetIsDeclinedEvenIfSigned() public {
        VoucherSponsor.Voucher memory t = _voucher(A, 0);
        t.budgetWei = MAX_BUDGET + 1;
        _expect(_playCtx(A, _signed(t, ISSUER_PK)), VoucherSponsor.Decision.BudgetAboveCap);
    }

    /// @notice Worst case: the issuer key leaks. Spend in one epoch still stops at the on-chain cap.
    function test_LeakedIssuerKeyCannotExceedEpochCap() public {
        uint256 total;
        for (uint32 serial = 0; serial < SERIALS + 3; serial++) {
            address sybil = address(uint160(0x5000 + serial));
            VoucherSponsor.Voucher memory t = _voucher(sybil, serial);
            t.budgetWei = MAX_BUDGET;
            bytes memory pd = _signed(t, ISSUER_PK);
            while (_willPay(_playCtx(sybil, pd))) total += uint256(GAS) * FEE;
        }
        require(total <= sponsor.epochExposureCapWei(), "cap breached");
        require(sponsor.epochExposureCapWei() == uint256(SERIALS) * MAX_BUDGET, "cap value");
    }

    function test_PausedSponsorDeclines() public {
        vm.prank(OPERATOR);
        sponsor.setPaused(true);
        _expect(_playCtx(A, _signed(_voucher(A, 0), ISSUER_PK)), VoucherSponsor.Decision.Paused);
    }

    function test_WrongChainIsDeclined() public {
        ISponsor.PaymentContext memory ctx = _playCtx(A, _signed(_voucher(A, 0), ISSUER_PK));
        ctx.chainId = 1;
        _expect(ctx, VoucherSponsor.Decision.WrongChain);
    }

    // ------------------------------------------------------------------ malformed input

    function test_TruncatedPayerDataIsMalformed() public {
        bytes memory pd = _signed(_voucher(A, 0), ISSUER_PK);
        bytes memory cut = new bytes(pd.length - 1);
        for (uint256 i; i < cut.length; i++) cut[i] = pd[i];
        _expect(_playCtx(A, cut), VoucherSponsor.Decision.MalformedVoucher);
    }

    function test_DirtyAddressBitsAreMalformed() public {
        bytes memory pd = _signed(_voucher(A, 0), ISSUER_PK);
        pd[0] = 0x01; // high byte of the sender word
        _expect(_playCtx(A, pd), VoucherSponsor.Decision.MalformedVoucher);
    }

    // ------------------------------------------------------------------ fuzz

    /// @notice No key other than the issuer's ever gets a voucher approved.
    function testFuzz_OnlyIssuerSignaturesApprove(uint256 pk, uint32 serial) public {
        vm.assume(pk != 0 && pk != ISSUER_PK && pk < 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141);
        serial = serial % SERIALS;
        ISponsor.PaymentContext memory ctx = _playCtx(A, _signed(_voucher(A, serial), pk));
        require(!_willPay(ctx), "forged approval");
    }

    /// @notice Random payerData never gets approved.
    function testFuzz_GarbagePayerDataNeverApproves(bytes memory junk) public {
        require(!_willPay(_playCtx(A, junk)), "garbage approval");
    }

    // ------------------------------------------------------------------ admin

    function test_OnlyOwnerCanResume() public {
        vm.prank(OPERATOR);
        sponsor.setPaused(true);
        vm.prank(OPERATOR);
        (bool ok,) = address(sponsor).call(abi.encodeCall(VoucherSponsor.setPaused, (false)));
        require(!ok, "operator cannot resume");
    }

    function test_StrangerCannotAdvanceEpochOrRotateIssuer() public {
        vm.prank(C);
        (bool ok1,) = address(sponsor).call(abi.encodeCall(VoucherSponsor.advanceEpoch, ()));
        vm.prank(C);
        (bool ok2,) = address(sponsor).call(abi.encodeCall(VoucherSponsor.setIssuer, (C)));
        require(!ok1 && !ok2, "stranger admin");
    }
}

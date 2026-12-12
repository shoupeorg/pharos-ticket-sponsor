// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.20;

import {ISponsor, ISponsorRegistry} from "./interfaces/ISponsor.sol";

/**
 * @title VoucherSponsor
 * @notice A Pharos native sponsor (`willPay`, selector 0x1e0cf379) that pays gas for holders of
 *         signed "vouchers" issued off-chain by an app backend.
 *
 * A voucher is an EIP-712 permission signed by the app's issuer key. It:
 *   - names one sender (only that wallet can use it),
 *   - is valid for one epoch; advancing the epoch voids every older voucher,
 *   - carries a serial in [0, maxSerialsPerEpoch); the first sender to use a serial owns it,
 *   - carries a gas budget, a target contract, a function selector and a gas-limit cap.
 *
 * Why this design fits Pharos Atlantic:
 *   - Instant onboarding: a voucher is a signature, so a new user can transact the moment the
 *     backend signs. No on-chain registration transaction.
 *   - Hard on-chain ceiling: spend per epoch can never exceed
 *     `maxSerialsPerEpoch * maxBudgetPerVoucherWei`, even if the issuer key leaks.
 *   - Parallel-safe: `willPay` writes exactly one slot, the serial `(epoch, serial)`. Different
 *     users use different serials, so the payer never serialises the block.
 *   - Deterministic: no block.timestamp / block.number / blockhash and no external contract
 *     calls. Expiry comes from the epoch counter, which an operator advances off-chain.
 *
 * payerData layout (exactly 289 bytes):
 *   abi.encode(sender, target, selector, maxGasLimit, budgetWei, epoch, serial)  // 7 x 32 bytes
 *   ++ r (32) ++ s (32) ++ v (1)                                                  // EIP-712 signature
 */
contract VoucherSponsor is ISponsor {
    // ---------------------------------------------------------------------
    // Types
    // ---------------------------------------------------------------------

    /// @notice Outcome of the policy check. Index 0 is the only approval.
    enum Decision {
        Approved,
        Paused,
        WrongChain,
        NotSingleCall,
        NonZeroValue,
        MissingVoucher,
        MalformedVoucher,
        VoucherForOtherSender,
        WrongEpoch,
        SerialOutOfRange,
        TargetMismatch,
        TargetNotAllowed,
        SelectorMismatch,
        GasLimitTooHigh,
        BudgetAboveCap,
        BadSignature,
        SerialTaken,
        InsufficientBudget
    }

    struct Voucher {
        address sender;
        address target;
        bytes4 selector;
        uint64 maxGasLimit;
        uint96 budgetWei;
        uint32 epoch;
        uint32 serial;
    }

    /// @dev One storage slot per serial: holder (20 bytes) + spent (12 bytes).
    struct SerialState {
        address holder;
        uint96 spentWei;
    }

    // ---------------------------------------------------------------------
    // Constants
    // ---------------------------------------------------------------------

    uint256 public constant PAYER_DATA_LENGTH = 289;

    bytes32 public constant VOUCHER_TYPEHASH = keccak256(
        "Voucher(address sender,address target,bytes4 selector,uint64 maxGasLimit,uint96 budgetWei,uint32 epoch,uint32 serial)"
    );
    bytes32 internal constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 internal constant NAME_HASH = keccak256("VoucherSponsor");
    bytes32 internal constant VERSION_HASH = keccak256("1");

    /// @dev secp256k1n / 2. Signatures with a higher `s` are rejected (malleability).
    uint256 internal constant HALF_N = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0;

    // ---------------------------------------------------------------------
    // Storage
    // ---------------------------------------------------------------------

    ISponsorRegistry public immutable registry;

    address public owner;
    /// @notice Keeper role: advances the epoch and can pause.
    address public operator;
    /// @notice Backend key that signs vouchers.
    address public issuer;
    bool public paused;

    /// @notice Current epoch. Only vouchers for this epoch are accepted.
    uint32 public epoch;
    /// @notice Serials per epoch. Serials must be below this value.
    uint32 public maxSerialsPerEpoch;
    /// @notice Largest budget a single voucher may carry.
    uint96 public maxBudgetPerVoucherWei;
    /// @notice Global gas-limit cap, applied on top of each voucher's own cap.
    uint64 public maxGasLimitPerTx;

    /// @notice Contracts vouchers may target. Defence in depth if the issuer key leaks.
    mapping(address => bool) public allowedTarget;

    /// @notice Serial state, keyed by `(epoch << 32) | serial`.
    mapping(uint64 => SerialState) internal serials;

    // ---------------------------------------------------------------------
    // Events and errors
    // ---------------------------------------------------------------------

    event VoucherCharged(
        address indexed sender,
        uint32 indexed epoch,
        uint32 indexed serial,
        uint64 nonce,
        uint256 reservedWei,
        uint256 spentWei,
        uint256 budgetWei
    );
    event EpochAdvanced(uint32 newEpoch);
    event IssuerSet(address indexed issuer);
    event OperatorSet(address indexed operator);
    event LimitsSet(uint32 maxSerialsPerEpoch, uint96 maxBudgetPerVoucherWei, uint64 maxGasLimitPerTx);
    event TargetAllowed(address indexed target, bool allowed);
    event PausedSet(bool paused);
    event OwnershipTransferred(address indexed previousOwner, address indexed newOwner);

    error NotOwner();
    error NotOperator();
    error ZeroAddress();
    error InvalidConfig();
    error TransferFailed();

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    modifier onlyOperator() {
        if (msg.sender != operator && msg.sender != owner) revert NotOperator();
        _;
    }

    /// @dev Deploys paused. Configure targets, fund the vault, then unpause.
    constructor(
        address registry_,
        address issuer_,
        address operator_,
        uint32 maxSerialsPerEpoch_,
        uint96 maxBudgetPerVoucherWei_,
        uint64 maxGasLimitPerTx_
    ) {
        if (registry_ == address(0) || issuer_ == address(0) || operator_ == address(0)) revert ZeroAddress();
        registry = ISponsorRegistry(registry_);
        owner = msg.sender;
        issuer = issuer_;
        operator = operator_;
        epoch = 1;
        paused = true;
        _setLimits(maxSerialsPerEpoch_, maxBudgetPerVoucherWei_, maxGasLimitPerTx_);
        emit OwnershipTransferred(address(0), msg.sender);
        emit IssuerSet(issuer_);
        emit OperatorSet(operator_);
        emit EpochAdvanced(1);
        emit PausedSet(true);
    }

    // ---------------------------------------------------------------------
    // Sponsorship
    // ---------------------------------------------------------------------

    /// @inheritdoc ISponsor
    function willPay(PaymentContext calldata ctx) external override returns (bool) {
        // The native frame calls as the recovered sender. A direct caller can only describe itself.
        if (ctx.sender != msg.sender) return false;
        (Decision decision, uint256 reserveWei, uint64 key, uint256 newSpent, Voucher memory t) = _evaluate(ctx);
        if (decision != Decision.Approved) return false;

        // The only write: this serial's slot.
        serials[key] = SerialState({holder: msg.sender, spentWei: uint96(newSpent)});
        emit VoucherCharged(msg.sender, t.epoch, t.serial, ctx.nonce, reserveWei, newSpent, t.budgetWei);
        return true;
    }

    /**
     * @notice Read-only preview of the decision `willPay` would make if `ctx.sender` sent `ctx`.
     * @dev Uses the latest state; another transaction in the same block can still change the outcome.
     * @return decision   Policy outcome (0 = Approved).
     * @return reserveWei Upfront reservation, `gasLimit * maxFeePerGas`.
     * @return remainingWei Budget left on the serial before this transaction.
     */
    function checkPayment(PaymentContext calldata ctx)
        external
        view
        returns (Decision decision, uint256 reserveWei, uint256 remainingWei)
    {
        uint256 newSpent;
        Voucher memory t;
        (decision, reserveWei,, newSpent, t) = _evaluate(ctx);
        // For InsufficientBudget, _evaluate returns the serial's current spend in `newSpent`.
        if (decision == Decision.Approved) {
            remainingWei = uint256(t.budgetWei) - (newSpent - reserveWei);
        } else if (decision == Decision.InsufficientBudget) {
            remainingWei = t.budgetWei > newSpent ? uint256(t.budgetWei) - newSpent : 0;
        }
    }

    function _evaluate(PaymentContext calldata ctx)
        internal
        view
        returns (Decision, uint256 reserveWei, uint64 key, uint256 newSpent, Voucher memory t)
    {
        if (paused) return (Decision.Paused, 0, 0, 0, t);
        if (ctx.chainId != block.chainid) return (Decision.WrongChain, 0, 0, 0, t);
        if (ctx.calls.length != 1) return (Decision.NotSingleCall, 0, 0, 0, t);
        Call calldata c = ctx.calls[0];
        if (c.value != 0) return (Decision.NonZeroValue, 0, 0, 0, t);

        bytes calldata pd = ctx.payerData;
        if (pd.length == 0) return (Decision.MissingVoucher, 0, 0, 0, t);
        bool ok;
        (ok, t) = _decodeVoucher(pd);
        if (!ok) return (Decision.MalformedVoucher, 0, 0, 0, t);

        if (t.sender != ctx.sender) return (Decision.VoucherForOtherSender, 0, 0, 0, t);
        if (t.epoch != epoch) return (Decision.WrongEpoch, 0, 0, 0, t);
        if (t.serial >= maxSerialsPerEpoch) return (Decision.SerialOutOfRange, 0, 0, 0, t);
        if (c.to != t.target) return (Decision.TargetMismatch, 0, 0, 0, t);
        if (!allowedTarget[c.to]) return (Decision.TargetNotAllowed, 0, 0, 0, t);
        if (c.data.length < 4 || bytes4(c.data[:4]) != t.selector) return (Decision.SelectorMismatch, 0, 0, 0, t);
        if (ctx.gasLimit > t.maxGasLimit || ctx.gasLimit > maxGasLimitPerTx) {
            return (Decision.GasLimitTooHigh, 0, 0, 0, t);
        }
        if (t.budgetWei > maxBudgetPerVoucherWei) return (Decision.BudgetAboveCap, 0, 0, 0, t);
        if (!_validSignature(t, pd)) return (Decision.BadSignature, 0, 0, 0, t);

        key = (uint64(t.epoch) << 32) | uint64(t.serial);
        SerialState memory serial = serials[key];
        if (serial.holder != address(0) && serial.holder != t.sender) return (Decision.SerialTaken, 0, key, 0, t);

        reserveWei = uint256(ctx.gasLimit) * ctx.maxFeePerGas;
        newSpent = uint256(serial.spentWei) + reserveWei;
        if (newSpent > t.budgetWei) return (Decision.InsufficientBudget, reserveWei, key, serial.spentWei, t);
        return (Decision.Approved, reserveWei, key, newSpent, t);
    }

    /// @dev Strict decoding: every field must fit its type, or the voucher is malformed.
    function _decodeVoucher(bytes calldata pd) internal pure returns (bool, Voucher memory t) {
        if (pd.length != PAYER_DATA_LENGTH) return (false, t);
        uint256 sender = uint256(bytes32(pd[0:32]));
        uint256 target = uint256(bytes32(pd[32:64]));
        bytes32 selector = bytes32(pd[64:96]);
        uint256 maxGas = uint256(bytes32(pd[96:128]));
        uint256 budget = uint256(bytes32(pd[128:160]));
        uint256 ep = uint256(bytes32(pd[160:192]));
        uint256 serial = uint256(bytes32(pd[192:224]));
        if (
            sender > type(uint160).max || target > type(uint160).max || uint224(uint256(selector)) != 0
                || maxGas > type(uint64).max || budget > type(uint96).max || ep > type(uint32).max
                || serial > type(uint32).max
        ) return (false, t);
        t = Voucher({
            sender: address(uint160(sender)),
            target: address(uint160(target)),
            selector: bytes4(selector),
            maxGasLimit: uint64(maxGas),
            budgetWei: uint96(budget),
            epoch: uint32(ep),
            serial: uint32(serial)
        });
        return (true, t);
    }

    function _validSignature(Voucher memory t, bytes calldata pd) internal view returns (bool) {
        bytes32 r = bytes32(pd[224:256]);
        bytes32 s = bytes32(pd[256:288]);
        uint8 v = uint8(pd[288]);
        if (uint256(s) > HALF_N) return false;
        if (v != 27 && v != 28) return false;
        address signer = ecrecover(voucherDigest(t), v, r, s);
        return signer != address(0) && signer == issuer;
    }

    // ---------------------------------------------------------------------
    // Views
    // ---------------------------------------------------------------------

    function domainSeparator() public view returns (bytes32) {
        return keccak256(abi.encode(DOMAIN_TYPEHASH, NAME_HASH, VERSION_HASH, block.chainid, address(this)));
    }

    /// @notice EIP-712 digest the issuer signs for `t`.
    function voucherDigest(Voucher memory t) public view returns (bytes32) {
        bytes32 structHash = keccak256(
            abi.encode(
                VOUCHER_TYPEHASH, t.sender, t.target, t.selector, t.maxGasLimit, t.budgetWei, t.epoch, t.serial
            )
        );
        return keccak256(abi.encodePacked("\x19\x01", domainSeparator(), structHash));
    }

    /// @notice Who holds a serial and how much of its budget has been reserved.
    function serialOf(uint32 epoch_, uint32 serial) external view returns (address holder, uint256 spentWei) {
        SerialState memory s = serials[(uint64(epoch_) << 32) | uint64(serial)];
        return (s.holder, s.spentWei);
    }

    /// @notice Hard ceiling on what one epoch can cost, whatever the issuer signs.
    function epochExposureCapWei() external view returns (uint256) {
        return uint256(maxSerialsPerEpoch) * uint256(maxBudgetPerVoucherWei);
    }

    // ---------------------------------------------------------------------
    // Operator
    // ---------------------------------------------------------------------

    /// @notice Starts a new epoch. Every voucher of the previous epoch stops working at once.
    function advanceEpoch() external onlyOperator {
        uint32 next = epoch + 1;
        epoch = next;
        emit EpochAdvanced(next);
    }

    /// @notice The operator can pause in an emergency. Only the owner can resume.
    function setPaused(bool paused_) external {
        if (paused_) {
            if (msg.sender != operator && msg.sender != owner) revert NotOperator();
        } else if (msg.sender != owner) {
            revert NotOwner();
        }
        paused = paused_;
        emit PausedSet(paused_);
    }

    // ---------------------------------------------------------------------
    // Owner
    // ---------------------------------------------------------------------

    /// @notice Rotates the backend key. Vouchers signed by the old key stop working at once.
    function setIssuer(address issuer_) external onlyOwner {
        if (issuer_ == address(0)) revert ZeroAddress();
        issuer = issuer_;
        emit IssuerSet(issuer_);
    }

    function setOperator(address operator_) external onlyOwner {
        if (operator_ == address(0)) revert ZeroAddress();
        operator = operator_;
        emit OperatorSet(operator_);
    }

    function setLimits(uint32 maxSerialsPerEpoch_, uint96 maxBudgetPerVoucherWei_, uint64 maxGasLimitPerTx_)
        external
        onlyOwner
    {
        _setLimits(maxSerialsPerEpoch_, maxBudgetPerVoucherWei_, maxGasLimitPerTx_);
    }

    function setAllowedTarget(address target, bool allowed) external onlyOwner {
        if (target == address(0)) revert ZeroAddress();
        allowedTarget[target] = allowed;
        emit TargetAllowed(target, allowed);
    }

    function transferOwnership(address newOwner) external onlyOwner {
        if (newOwner == address(0)) revert ZeroAddress();
        emit OwnershipTransferred(owner, newOwner);
        owner = newOwner;
    }

    function _setLimits(uint32 serials, uint96 budget, uint64 gasCap) internal {
        if (serials == 0 || budget == 0 || gasCap == 0) revert InvalidConfig();
        maxSerialsPerEpoch = serials;
        maxBudgetPerVoucherWei = budget;
        maxGasLimitPerTx = gasCap;
        emit LimitsSet(serials, budget, gasCap);
    }

    // ---------------------------------------------------------------------
    // Vault (SponsorRegistry)
    // ---------------------------------------------------------------------

    /// @notice Raising the cap also raises the registry water level this sponsor must stay above.
    function setVaultMaxGasPrice(uint256 priceWei) external onlyOwner {
        registry.setMaxGasPrice(priceWei);
    }

    /// @notice Locks `msg.value` in the registry for this sponsor. Set the gas-price cap first.
    function fundAndLock() external payable onlyOwner {
        registry.lockFor{value: msg.value}(address(this));
    }

    /// @notice Starts a full exit. Sponsorship stops while the exit is pending.
    function requestVaultExit() external onlyOwner {
        registry.withdraw(registry.lockedBalanceOf(address(this)));
    }

    /// @notice Claims an exit after the registry delay and sends the proceeds to the owner.
    function claimVaultExit() external onlyOwner {
        registry.claim();
        uint256 amount = address(this).balance;
        if (amount == 0) return;
        (bool ok,) = payable(owner).call{value: amount}("");
        if (!ok) revert TransferFailed();
    }

    function vaultStatus()
        external
        view
        returns (uint256 lockedWei, uint256 maxGasPriceWei, uint256 pendingExitWei, uint256 exitReadyBlock)
    {
        lockedWei = registry.lockedBalanceOf(address(this));
        maxGasPriceWei = registry.maxGasPriceOf(address(this));
        (pendingExitWei, exitReadyBlock) = registry.withdrawalOf(address(this));
    }

    /// @dev Receives registry claims.
    receive() external payable {}
}

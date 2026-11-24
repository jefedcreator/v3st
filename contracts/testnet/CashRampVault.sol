// SPDX-License-Identifier: MIT
// V3ST beta test fixture: the cash ramp's on-chain peg. The vault holds a reserve
// of the six-decimal test dollar and is the only ramp path that issues or redeems
// it. Every amount is computed here from a Chainlink-format NGN / USD round
// (US dollars per naira), so a mirrored Chainlink observation fixes how many test
// dollars a verified naira payment buys and how many a naira payout costs.
//
// The token owner keeps its test-fixture powers. The vault enforces the rate for
// ramp operations; it is not a trustless issuer.
pragma solidity 0.8.30;

interface IRampFeed {
    function decimals() external view returns (uint8);

    function getRoundData(uint80 roundId)
        external
        view
        returns (uint80 id, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound);
}

interface IRampToken {
    function balanceOf(address account) external view returns (uint256);

    function transfer(address to, uint256 amount) external returns (bool);

    function railOperations(bytes32 operationId) external view returns (bytes32);
}

contract CashRampVault {
    enum RedemptionState {
        None,
        Open,
        Paid,
        Cancelled,
        Reversed
    }

    struct Redemption {
        address account;
        uint256 microUsd;
        uint256 grossKobo;
        uint80 roundId;
        RedemptionState state;
    }

    IRampToken public immutable token;
    IRampFeed public immutable feed;
    address public immutable operator;
    uint256 public immutable maxRoundAge;
    // Kobo per naira times the feed's fixed-point scale: 100 * 10**decimals.
    uint256 public immutable feedScale;

    uint256 public lockedMicroUsd;
    mapping(bytes32 => bytes32) public issues;
    mapping(bytes32 => Redemption) public redemptions;
    mapping(bytes32 => bytes32) public escrowClaims;

    event Issued(
        bytes32 indexed operationId, address indexed to, uint256 netKobo, uint80 roundId, int256 answer, uint256 microUsd
    );
    event RedemptionOpened(
        bytes32 indexed redemptionId,
        address indexed account,
        uint256 microUsd,
        uint256 grossKobo,
        uint80 roundId,
        int256 answer
    );
    event RedemptionPaid(bytes32 indexed redemptionId, address indexed account, uint256 microUsd);
    event RedemptionCancelled(bytes32 indexed redemptionId, address indexed account, uint256 microUsd);
    event RedemptionReversed(bytes32 indexed redemptionId, address indexed account, uint256 microUsd);

    constructor(address token_, address feed_, address operator_, uint256 maxRoundAge_) {
        require(token_ != address(0) && feed_ != address(0) && operator_ != address(0), "zero address");
        require(maxRoundAge_ != 0, "zero round age");
        token = IRampToken(token_);
        feed = IRampFeed(feed_);
        operator = operator_;
        maxRoundAge = maxRoundAge_;
        feedScale = 100 * 10 ** uint256(IRampFeed(feed_).decimals());
    }

    modifier onlyOperator() {
        require(msg.sender == operator, "not operator");
        _;
    }

    /// @notice Test dollars (micro-units) bought by `netKobo` at a round, rounded down.
    function quoteIssue(uint256 netKobo, uint80 roundId) public view returns (uint256 microUsd, int256 answer) {
        answer = _usableAnswer(roundId);
        microUsd = (netKobo * uint256(answer) * 1e6) / feedScale;
    }

    /// @notice Test dollars (micro-units) a `grossKobo` payout costs at a round, rounded up.
    function quoteRedemption(uint256 grossKobo, uint80 roundId) public view returns (uint256 microUsd, int256 answer) {
        answer = _usableAnswer(roundId);
        microUsd = (grossKobo * uint256(answer) * 1e6 + feedScale - 1) / feedScale;
    }

    /// @notice Reserve that issuance and reversals may spend. Open redemptions stay locked.
    function available() public view returns (uint256) {
        return token.balanceOf(address(this)) - lockedMicroUsd;
    }

    function issue(bytes32 operationId, address to, uint256 netKobo, uint80 roundId)
        external
        onlyOperator
        returns (uint256 microUsd)
    {
        require(to != address(0), "zero recipient");
        bytes32 payload = keccak256(abi.encode(to, netKobo, roundId));
        bytes32 recorded = issues[operationId];
        if (recorded != bytes32(0)) {
            require(recorded == payload, "operation payload changed");
            return 0;
        }
        int256 answer;
        (microUsd, answer) = quoteIssue(netKobo, roundId);
        require(microUsd != 0, "zero issue");
        require(available() >= microUsd, "reserve too low");

        issues[operationId] = payload;
        require(token.transfer(to, microUsd), "transfer failed");
        emit Issued(operationId, to, netKobo, roundId, answer, microUsd);
    }

    /// @notice Lock tokens that a recorded managed escrow already moved into the vault.
    function openRedemption(
        bytes32 redemptionId,
        bytes32 escrowOperationId,
        address account,
        uint256 microUsd,
        uint256 grossKobo,
        uint80 roundId
    ) external onlyOperator {
        Redemption storage existing = redemptions[redemptionId];
        if (existing.state != RedemptionState.None) {
            require(
                existing.account == account && existing.microUsd == microUsd && existing.grossKobo == grossKobo
                    && existing.roundId == roundId && escrowClaims[escrowOperationId] == redemptionId,
                "redemption changed"
            );
            return;
        }
        require(account != address(0), "zero account");
        require(escrowClaims[escrowOperationId] == bytes32(0), "escrow already claimed");
        require(
            token.railOperations(escrowOperationId) == keccak256(abi.encode(account, address(this), microUsd)),
            "escrow not recorded"
        );
        (uint256 owed, int256 answer) = quoteRedemption(grossKobo, roundId);
        require(owed != 0 && microUsd == owed, "amount differs from rate");
        require(token.balanceOf(address(this)) >= lockedMicroUsd + microUsd, "escrow not held");

        escrowClaims[escrowOperationId] = redemptionId;
        lockedMicroUsd += microUsd;
        redemptions[redemptionId] = Redemption(account, microUsd, grossKobo, roundId, RedemptionState.Open);
        emit RedemptionOpened(redemptionId, account, microUsd, grossKobo, roundId, answer);
    }

    /// @notice The naira payout succeeded: the redeemed tokens return to the reserve.
    function settleRedemption(bytes32 redemptionId) external onlyOperator {
        Redemption storage redemption = redemptions[redemptionId];
        if (redemption.state == RedemptionState.Paid || redemption.state == RedemptionState.Reversed) return;
        require(redemption.state == RedemptionState.Open, "not open");
        redemption.state = RedemptionState.Paid;
        lockedMicroUsd -= redemption.microUsd;
        emit RedemptionPaid(redemptionId, redemption.account, redemption.microUsd);
    }

    /// @notice The naira payout failed: the escrowed tokens return to the account.
    function cancelRedemption(bytes32 redemptionId) external onlyOperator {
        Redemption storage redemption = redemptions[redemptionId];
        if (redemption.state == RedemptionState.Cancelled) return;
        require(redemption.state == RedemptionState.Open, "not open");
        redemption.state = RedemptionState.Cancelled;
        lockedMicroUsd -= redemption.microUsd;
        require(token.transfer(redemption.account, redemption.microUsd), "transfer failed");
        emit RedemptionCancelled(redemptionId, redemption.account, redemption.microUsd);
    }

    /// @notice A paid payout was reversed: the account is repaid from the reserve once.
    function reverseRedemption(bytes32 redemptionId) external onlyOperator {
        Redemption storage redemption = redemptions[redemptionId];
        if (redemption.state == RedemptionState.Reversed) return;
        require(redemption.state == RedemptionState.Paid, "not paid");
        require(available() >= redemption.microUsd, "reserve too low");
        redemption.state = RedemptionState.Reversed;
        require(token.transfer(redemption.account, redemption.microUsd), "transfer failed");
        emit RedemptionReversed(redemptionId, redemption.account, redemption.microUsd);
    }

    function _usableAnswer(uint80 roundId) private view returns (int256 answer) {
        (uint80 id, int256 roundAnswer,, uint256 updatedAt, uint80 answeredInRound) = feed.getRoundData(roundId);
        require(id == roundId && answeredInRound >= roundId, "incomplete round");
        require(roundAnswer > 0, "nonpositive answer");
        require(updatedAt != 0 && updatedAt <= block.timestamp, "invalid round time");
        require(block.timestamp - updatedAt <= maxRoundAge, "round too old");
        return roundAnswer;
    }
}

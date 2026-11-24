// SPDX-License-Identifier: MIT
// V3ST beta test fixture: AggregatorV3-compatible mirror of Chainlink's NGN / USD
// data feed. Chainlink publishes NGN / USD on Base mainnet only, so the V3ST
// relayer copies each source round onto the test network under its original
// round ID and timestamps. Anyone can compare a mirrored round with
// getRoundData on the source proxy. The answer is US dollars per naira.
pragma solidity 0.8.30;

contract NgnUsdFeedMirror {
    struct Round {
        int256 answer;
        uint64 startedAt;
        uint64 updatedAt;
    }

    uint8 public constant decimals = 8;
    string public constant description = "NGN / USD";
    uint256 public constant version = 1;

    uint256 public immutable sourceChainId;
    address public immutable sourceFeed;
    address public immutable relayer;

    uint80 public latestRoundId;
    mapping(uint80 => Round) private rounds;

    event RoundRelayed(uint80 indexed roundId, int256 answer, uint256 startedAt, uint256 updatedAt);
    event AnswerUpdated(int256 indexed current, uint256 indexed roundId, uint256 updatedAt);

    constructor(uint256 sourceChainId_, address sourceFeed_, address relayer_) {
        require(sourceChainId_ != 0 && sourceFeed_ != address(0), "source required");
        require(relayer_ != address(0), "zero relayer");
        sourceChainId = sourceChainId_;
        sourceFeed = sourceFeed_;
        relayer = relayer_;
    }

    /// @notice Copy one source round. Rounds and their observation times only move forward.
    function relay(uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt) external {
        require(msg.sender == relayer, "not relayer");
        require(roundId > latestRoundId, "round must advance");
        require(answer > 0, "nonpositive answer");
        require(startedAt != 0 && startedAt <= updatedAt, "incomplete round");
        require(updatedAt <= block.timestamp, "future round");
        if (latestRoundId != 0) {
            require(updatedAt >= rounds[latestRoundId].updatedAt, "time must advance");
        }

        rounds[roundId] = Round(answer, uint64(startedAt), uint64(updatedAt));
        latestRoundId = roundId;
        emit RoundRelayed(roundId, answer, startedAt, updatedAt);
        emit AnswerUpdated(answer, roundId, updatedAt);
    }

    function getRoundData(uint80 requestedRoundId)
        public
        view
        returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)
    {
        Round storage round = rounds[requestedRoundId];
        require(round.updatedAt != 0, "No data present");
        return (requestedRoundId, round.answer, round.startedAt, round.updatedAt, requestedRoundId);
    }

    function latestRoundData()
        external
        view
        returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)
    {
        return getRoundData(latestRoundId);
    }
}

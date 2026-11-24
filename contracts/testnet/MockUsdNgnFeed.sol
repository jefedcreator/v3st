// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

/// @notice Local FX fixture with caller-controlled observations for reader tests.
contract MockUsdNgnFeed {
    struct Observation {
        int256 answer;
        uint256 startedAt;
        uint256 updatedAt;
        uint80 answeredInRound;
        bool exists;
    }

    uint8 public immutable decimals;
    string public constant description = "USD / NGN";
    uint256 public constant version = 1;

    address public immutable owner;
    uint80 private latestRoundId;
    mapping(uint80 => Observation) private observations;

    constructor(uint8 feedDecimals) {
        require(block.chainid == 31337, "Anvil only");
        decimals = feedDecimals;
        owner = msg.sender;
    }

    /// @notice Publish a new round. Observation fields may be invalid to exercise reader rejection.
    function setRound(uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)
        external
    {
        require(msg.sender == owner, "not owner");
        require(roundId > latestRoundId, "round must advance");

        observations[roundId] = Observation(answer, startedAt, updatedAt, answeredInRound, true);
        latestRoundId = roundId;
    }

    function getRoundData(uint80 requestedRoundId)
        public
        view
        returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)
    {
        Observation storage observation = observations[requestedRoundId];
        // A strictly increasing ID can leave gaps. Track presence independently of the round fields.
        require(observation.exists, "No data present");
        return (
            requestedRoundId,
            observation.answer,
            observation.startedAt,
            observation.updatedAt,
            observation.answeredInRound
        );
    }

    function latestRoundData()
        external
        view
        returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)
    {
        return getRoundData(latestRoundId);
    }
}

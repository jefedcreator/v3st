// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Cheats} from "./Cheats.sol";
import {TestBase} from "./TestBase.sol";
import {MockUsdNgnFeed} from "../testnet/MockUsdNgnFeed.sol";

interface ChainIdCheat {
    function chainId(uint256 newChainId) external;
}

contract MockUsdNgnFeedTest is Cheats, TestBase {
    MockUsdNgnFeed private feed;

    function setUp() public {
        ChainIdCheat(address(vm)).chainId(31337);
        feed = new MockUsdNgnFeed(8);
    }

    function testReadsLatestAndHistoricalRounds() public {
        assertEqU(feed.decimals(), 8);
        feed.setRound(1, 1500e8, 100, 101, 1);
        feed.setRound(3, -1, 200, 0, 1);

        (uint80 id, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound) =
            feed.latestRoundData();
        assertEqU(id, 3);
        assertTrue(answer == -1, "signed answer");
        assertEqU(startedAt, 200);
        assertEqU(updatedAt, 0);
        assertEqU(answeredInRound, 1);

        (id, answer, startedAt, updatedAt, answeredInRound) = feed.getRoundData(1);
        assertEqU(id, 1);
        assertTrue(answer == 1500e8, "historical answer");
        assertEqU(startedAt, 100);
        assertEqU(updatedAt, 101);
        assertEqU(answeredInRound, 1);

        vm.expectRevert(bytes("No data present"));
        feed.getRoundData(2);
    }

    function testEmptyFeedReverts() public {
        vm.expectRevert(bytes("No data present"));
        feed.latestRoundData();
    }

    function testOnlyOwnerCanPublishAndRoundsMustAdvance() public {
        vm.expectRevert(bytes("not owner"));
        vm.prank(address(1));
        feed.setRound(1, 1500e8, 100, 101, 1);

        feed.setRound(1, 1500e8, 100, 101, 1);
        vm.expectRevert(bytes("round must advance"));
        feed.setRound(1, 1600e8, 102, 103, 1);
    }

    function testRejectsBaseSepoliaDeployment() public {
        ChainIdCheat(address(vm)).chainId(84532);
        vm.expectRevert(bytes("Anvil only"));
        new MockUsdNgnFeed(8);
    }
}

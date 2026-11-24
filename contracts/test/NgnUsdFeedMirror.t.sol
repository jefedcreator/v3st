// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Cheats} from "./Cheats.sol";
import {TestBase} from "./TestBase.sol";
import {NgnUsdFeedMirror} from "../testnet/NgnUsdFeedMirror.sol";

contract NgnUsdFeedMirrorTest is Cheats, TestBase {
    address private constant SOURCE = 0xdfbb5Cbc88E382de007bfe6CE99C388176ED80aD;
    uint80 private constant ROUND = 36893488147419109697; // phase 2, aggregator round 6465
    uint256 private constant T = 1_800_000_000;

    NgnUsdFeedMirror private mirror;

    function setUp() public {
        vm.warp(T);
        mirror = new NgnUsdFeedMirror(8453, SOURCE, address(this));
    }

    function testDescribesTheChainlinkSource() public view {
        assertEqU(mirror.decimals(), 8);
        assertTrue(keccak256(bytes(mirror.description())) == keccak256("NGN / USD"), "description");
        assertEqU(mirror.sourceChainId(), 8453);
        assertEqA(mirror.sourceFeed(), SOURCE);
        assertEqA(mirror.relayer(), address(this));
    }

    function testRelaysUnderTheSourceRoundId() public {
        mirror.relay(ROUND, 73232, T - 12, T);
        (uint80 id, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound) =
            mirror.latestRoundData();
        assertEqU(id, ROUND);
        assertTrue(answer == 73232, "answer");
        assertEqU(startedAt, T - 12);
        assertEqU(updatedAt, T);
        assertEqU(answeredInRound, ROUND);
        assertEqU(mirror.latestRoundId(), ROUND);
    }

    function testKeepsHistoricalRounds() public {
        mirror.relay(ROUND, 73232, T - 100, T - 90);
        mirror.relay(ROUND + 2, 73300, T - 10, T - 5);
        (, int256 answer,, uint256 updatedAt,) = mirror.getRoundData(ROUND);
        assertTrue(answer == 73232, "historical answer");
        assertEqU(updatedAt, T - 90);
        vm.expectRevert(bytes("No data present"));
        mirror.getRoundData(ROUND + 1);
    }

    function testEmptyMirrorReverts() public {
        vm.expectRevert(bytes("No data present"));
        mirror.latestRoundData();
    }

    function testOnlyTheRelayerWrites() public {
        vm.expectRevert(bytes("not relayer"));
        vm.prank(address(0xBAD));
        mirror.relay(ROUND, 73232, T - 12, T);
    }

    function testRejectsInvalidObservations() public {
        vm.expectRevert(bytes("nonpositive answer"));
        mirror.relay(ROUND, 0, T - 12, T);
        vm.expectRevert(bytes("nonpositive answer"));
        mirror.relay(ROUND, -1, T - 12, T);
        vm.expectRevert(bytes("incomplete round"));
        mirror.relay(ROUND, 73232, 0, T);
        vm.expectRevert(bytes("incomplete round"));
        mirror.relay(ROUND, 73232, T, T - 1);
        vm.expectRevert(bytes("future round"));
        mirror.relay(ROUND, 73232, T, T + 1);
    }

    function testRoundsAndTimeOnlyMoveForward() public {
        mirror.relay(ROUND, 73232, T - 20, T - 10);
        vm.expectRevert(bytes("round must advance"));
        mirror.relay(ROUND, 73232, T - 5, T);
        vm.expectRevert(bytes("time must advance"));
        mirror.relay(ROUND + 1, 73232, T - 30, T - 11);
        mirror.relay(ROUND + 1, 73240, T - 10, T - 10);
        assertEqU(mirror.latestRoundId(), ROUND + 1);
    }

    function testConstructorRequiresSourceAndRelayer() public {
        vm.expectRevert(bytes("source required"));
        new NgnUsdFeedMirror(0, SOURCE, address(this));
        vm.expectRevert(bytes("source required"));
        new NgnUsdFeedMirror(8453, address(0), address(this));
        vm.expectRevert(bytes("zero relayer"));
        new NgnUsdFeedMirror(8453, SOURCE, address(0));
    }
}

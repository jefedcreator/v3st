// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Cheats} from "./Cheats.sol";
import {TestBase} from "./TestBase.sol";
import {CashRampVault} from "../testnet/CashRampVault.sol";
import {NgnUsdFeedMirror} from "../testnet/NgnUsdFeedMirror.sol";
import {TestSettlementToken} from "../testnet/TestSettlementToken.sol";

contract CashRampVaultTest is Cheats, TestBase {
    address private constant SOURCE = 0xdfbb5Cbc88E382de007bfe6CE99C388176ED80aD;
    address private constant ALICE = address(0xA11CE);
    uint80 private constant ROUND = 7;
    // 62,500 at 8 decimals is $0.000625 per naira: N1,600 buys one test dollar.
    int256 private constant ANSWER = 62_500;
    uint256 private constant T = 1_800_000_000;
    uint256 private constant MAX_AGE = 7 days;
    uint256 private constant RESERVE = 100_000e6;

    TestSettlementToken private token;
    NgnUsdFeedMirror private mirror;
    CashRampVault private vault;

    function setUp() public {
        vm.warp(T);
        token = new TestSettlementToken("V3ST Test USDC", "tUSDC", 6);
        mirror = new NgnUsdFeedMirror(8453, SOURCE, address(this));
        mirror.relay(ROUND, ANSWER, T - 120, T - 60);
        vault = new CashRampVault(address(token), address(mirror), address(this), MAX_AGE);
        token.managedMint(keccak256("reserve"), address(vault), RESERVE);
    }

    function _escrow(bytes32 escrowId, uint256 amount) private {
        token.managedMint(keccak256(abi.encode("fund", escrowId)), ALICE, amount);
        token.managedTransfer(escrowId, ALICE, address(vault), amount);
    }

    function _state(bytes32 redemptionId) private view returns (CashRampVault.RedemptionState state) {
        (,,,, state) = vault.redemptions(redemptionId);
    }

    function testQuotesMatchTheRoundRate() public view {
        (uint256 issued, int256 answer) = vault.quoteIssue(160_000, ROUND);
        assertEqU(issued, 1_000_000);
        assertTrue(answer == ANSWER, "answer");
        (issued,) = vault.quoteIssue(160_001, ROUND);
        assertEqU(issued, 1_000_006);
        (uint256 owed,) = vault.quoteRedemption(160_001, ROUND);
        assertEqU(owed, 1_000_007);
        assertEqU(vault.feedScale(), 100e8);
    }

    function testIssuesFromTheReserveAtTheRoundRate() public {
        uint256 issued = vault.issue(keccak256("deposit-1"), ALICE, 160_000, ROUND);
        assertEqU(issued, 1_000_000);
        assertEqU(token.balanceOf(ALICE), 1_000_000);
        assertEqU(vault.available(), RESERVE - 1_000_000);
    }

    function testIssueReplayIsANoOpAndAChangedPayloadReverts() public {
        bytes32 op = keccak256("deposit-1");
        vault.issue(op, ALICE, 160_000, ROUND);
        assertEqU(vault.issue(op, ALICE, 160_000, ROUND), 0);
        assertEqU(token.balanceOf(ALICE), 1_000_000);
        vm.expectRevert(bytes("operation payload changed"));
        vault.issue(op, ALICE, 320_000, ROUND);
    }

    function testIssueRejectsStaleMissingAndTinyAmounts() public {
        vm.expectRevert(bytes("zero issue"));
        vault.issue(keccak256("tiny"), ALICE, 0, ROUND);
        vm.expectRevert(bytes("No data present"));
        vault.issue(keccak256("missing"), ALICE, 160_000, ROUND + 1);
        vm.warp(T - 60 + MAX_AGE + 1);
        vm.expectRevert(bytes("round too old"));
        vault.issue(keccak256("stale"), ALICE, 160_000, ROUND);
    }

    function testIssueCannotSpendLockedEscrow() public {
        CashRampVault empty = new CashRampVault(address(token), address(mirror), address(this), MAX_AGE);
        bytes32 escrowId = keccak256("escrow-locked");
        token.managedMint(keccak256("alice-funds"), ALICE, 1_000_000);
        token.managedTransfer(escrowId, ALICE, address(empty), 1_000_000);
        empty.openRedemption(keccak256("payout-locked"), escrowId, ALICE, 1_000_000, 160_000, ROUND);
        assertEqU(empty.available(), 0);
        vm.expectRevert(bytes("reserve too low"));
        empty.issue(keccak256("deposit-blocked"), address(0xB0B), 160_000, ROUND);
    }

    function testOnlyTheOperatorActs() public {
        vm.expectRevert(bytes("not operator"));
        vm.prank(address(0xBAD));
        vault.issue(keccak256("deposit-1"), ALICE, 160_000, ROUND);
        vm.expectRevert(bytes("not operator"));
        vm.prank(address(0xBAD));
        vault.settleRedemption(keccak256("payout-1"));
    }

    function testRedemptionPaidThenReversedOnce() public {
        bytes32 escrowId = keccak256("escrow-1");
        bytes32 redemptionId = keccak256("payout-1");
        _escrow(escrowId, 1_000_000);
        vault.openRedemption(redemptionId, escrowId, ALICE, 1_000_000, 160_000, ROUND);
        assertEqU(vault.lockedMicroUsd(), 1_000_000);
        assertEqU(vault.available(), RESERVE);
        assertTrue(_state(redemptionId) == CashRampVault.RedemptionState.Open, "open");

        vault.settleRedemption(redemptionId);
        vault.settleRedemption(redemptionId);
        assertEqU(vault.lockedMicroUsd(), 0);
        assertEqU(vault.available(), RESERVE + 1_000_000);
        assertTrue(_state(redemptionId) == CashRampVault.RedemptionState.Paid, "paid");

        vault.reverseRedemption(redemptionId);
        vault.reverseRedemption(redemptionId);
        assertEqU(token.balanceOf(ALICE), 1_000_000);
        assertEqU(vault.available(), RESERVE);
        assertTrue(_state(redemptionId) == CashRampVault.RedemptionState.Reversed, "reversed");
    }

    function testCancelledRedemptionReturnsTheEscrowOnce() public {
        bytes32 escrowId = keccak256("escrow-2");
        bytes32 redemptionId = keccak256("payout-2");
        _escrow(escrowId, 1_000_000);
        vault.openRedemption(redemptionId, escrowId, ALICE, 1_000_000, 160_000, ROUND);
        vault.cancelRedemption(redemptionId);
        vault.cancelRedemption(redemptionId);
        assertEqU(token.balanceOf(ALICE), 1_000_000);
        assertEqU(vault.lockedMicroUsd(), 0);
        assertEqU(vault.available(), RESERVE);
        vm.expectRevert(bytes("not open"));
        vault.settleRedemption(redemptionId);
    }

    function testOpenRequiresTheRecordedEscrow() public {
        bytes32 escrowId = keccak256("escrow-3");
        vm.expectRevert(bytes("escrow not recorded"));
        vault.openRedemption(keccak256("payout-3"), escrowId, ALICE, 1_000_000, 160_000, ROUND);

        _escrow(escrowId, 999_999);
        vm.expectRevert(bytes("escrow not recorded"));
        vault.openRedemption(keccak256("payout-3"), escrowId, ALICE, 1_000_000, 160_000, ROUND);
    }

    function testOpenRequiresTheExactRateAmount() public {
        bytes32 escrowId = keccak256("escrow-4");
        _escrow(escrowId, 1_000_000);
        vm.expectRevert(bytes("amount differs from rate"));
        vault.openRedemption(keccak256("payout-4"), escrowId, ALICE, 1_000_000, 160_001, ROUND);
    }

    function testAnEscrowIsClaimedOnce() public {
        bytes32 escrowId = keccak256("escrow-5");
        bytes32 redemptionId = keccak256("payout-5");
        _escrow(escrowId, 1_000_000);
        vault.openRedemption(redemptionId, escrowId, ALICE, 1_000_000, 160_000, ROUND);
        vault.openRedemption(redemptionId, escrowId, ALICE, 1_000_000, 160_000, ROUND);
        assertEqU(vault.lockedMicroUsd(), 1_000_000);

        vm.expectRevert(bytes("escrow already claimed"));
        vault.openRedemption(keccak256("payout-5b"), escrowId, ALICE, 1_000_000, 160_000, ROUND);
        vm.expectRevert(bytes("redemption changed"));
        vault.openRedemption(redemptionId, escrowId, ALICE, 1_000_000, 160_001, ROUND);
    }

    function testLifecycleGuards() public {
        bytes32 redemptionId = keccak256("payout-6");
        vm.expectRevert(bytes("not open"));
        vault.settleRedemption(redemptionId);
        vm.expectRevert(bytes("not open"));
        vault.cancelRedemption(redemptionId);
        vm.expectRevert(bytes("not paid"));
        vault.reverseRedemption(redemptionId);

        bytes32 escrowId = keccak256("escrow-6");
        _escrow(escrowId, 1_000_000);
        vault.openRedemption(redemptionId, escrowId, ALICE, 1_000_000, 160_000, ROUND);
        vm.expectRevert(bytes("not paid"));
        vault.reverseRedemption(redemptionId);
    }

    function testReversalNeedsAvailableReserve() public {
        CashRampVault empty = new CashRampVault(address(token), address(mirror), address(this), MAX_AGE);
        bytes32 escrowId = keccak256("escrow-7");
        bytes32 redemptionId = keccak256("payout-7");
        token.managedMint(keccak256("alice-funds-7"), ALICE, 1_000_000);
        token.managedTransfer(escrowId, ALICE, address(empty), 1_000_000);
        empty.openRedemption(redemptionId, escrowId, ALICE, 1_000_000, 160_000, ROUND);
        empty.settleRedemption(redemptionId);
        empty.issue(keccak256("drain"), address(0xB0B), 160_000, ROUND);
        vm.expectRevert(bytes("reserve too low"));
        empty.reverseRedemption(redemptionId);
    }

    function testConstructorRejectsMissingInputs() public {
        vm.expectRevert(bytes("zero address"));
        new CashRampVault(address(0), address(mirror), address(this), MAX_AGE);
        vm.expectRevert(bytes("zero round age"));
        new CashRampVault(address(token), address(mirror), address(this), 0);
    }
}

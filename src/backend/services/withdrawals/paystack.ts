import type { RampOrder } from "@/server/prisma";
import { db, withTx } from "@/server/db";
import { alertService } from "@/backend/services/alerts";
import { chainIdForLedgerChain, isManagedChain } from "@/backend/services/app/network";
import { controlsService } from "@/backend/services/controls";
import { txExists } from "@/backend/services/execution/receipts";
import { PermanentJobError, RetryableError } from "@/backend/services/jobs/types";
import { cashReleased, rampRedeemed, rampRedemptionReversed } from "@/backend/services/ledger/postings";
import { orderService } from "@/backend/services/orders";
import { paystackPayout } from "@/backend/services/ramp/paystack/payout";
import {
  cancelVaultRedemption,
  escrowToVault,
  openVaultRedemption,
  rampKeys,
  reverseVaultRedemption,
  settleVaultRedemption,
  type VaultResult,
} from "@/backend/services/ramp/paystack/vault";
import { RelayerCallRejected } from "@/backend/services/wallets/managed-transfers";
import { transferWithPrivyCash } from "@/backend/services/wallets/privy-cash";

// A vault call the contract rejects in simulation signs nothing. Raise it for the
// operator (a low reserve is topped up; a changed rate needs review) and retry.
async function alertOnRejection<T>(order: RampOrder, call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (error instanceof RelayerCallRejected) {
      await alertService.raise(db, {
        kind: "paystack.vault_rejected",
        severity: "critical",
        dedupeKey: `paystack.vault_rejected:${order.id}`,
        message: `The cash ramp vault rejected a payout step: ${error.reason}`,
        context: { orderId: order.id, userId: order.userId, chain: order.chain ?? "" },
      });
    }
    throw error;
  }
}

export async function progressPaystackWithdrawal(orderId: string): Promise<void> {
  const order = await db.rampOrder.findUniqueOrThrow({ where: { id: orderId } });
  if (
    order.provider !== "paystack" || order.providerMode !== "sandbox" ||
    !isManagedChain(order.chain) || order.kind !== "withdrawal" || order.stockId !== null
  ) {
    throw new PermanentJobError("PAYSTACK_WITHDRAWAL_CONTEXT_MISMATCH");
  }
  if (order.status === "failed" || order.status === "reversed") return;
  const chain = order.chain;
  const chainId = chainIdForLedgerChain(chain);
  const wallet = order.paystackPayoutWallet;
  const amount = order.debitUsdc;
  if (!wallet || !amount || !order.netNgn || !order.quoteRoundId) {
    throw new PermanentJobError("PAYSTACK_WITHDRAWAL_INCOMPLETE");
  }

  const release = cashReleased({ key: `order:${order.id}`, userId: order.userId, chain, amount, to: "cash" });
  const redemption = { chainId, orderId: order.id, account: wallet, microUsd: amount };

  if (order.status === "created") {
    // A redemption the vault rejected after escrow waits for the operator.
    if (order.holdReason === "needs_review") return;
    if (await controlsService.isPaused("payouts") || await controlsService.isPaused("provider:paystack")) {
      const movement = await db.localChainTransfer.findUnique({ where: { key: rampKeys.escrow(order.id) } });
      // A signed payload can survive a crash before broadcast. It may only
      // continue under a pause once the node knows its transaction.
      if (!movement || !(await txExists(movement.txHash as `0x${string}`, chainId))) return;
    }
    const escrow = await transferWithPrivyCash(order.userId, chainId, {
      key: rampKeys.escrow(order.id), account: wallet, amount,
    }, () => escrowToVault(redemption));
    if (escrow.status === "failed") {
      await withTx(async (tx) => {
        const locked = await orderService.loadForUpdate(tx, order.id);
        if (locked.status !== "created") return;
        await orderService.transition(tx, {
          order: locked, to: "failed", journals: [release],
          patch: { failureReason: "ESCROW_FAILED" }, actor: "system",
        });
      });
      return;
    }

    let opened: VaultResult | null = null;
    let rejection: string | null = null;
    try {
      opened = await openVaultRedemption({
        ...redemption, grossKobo: order.ngnAmount, roundId: BigInt(order.quoteRoundId),
      });
    } catch (error) {
      if (!(error instanceof RelayerCallRejected)) throw error;
      rejection = error.reason;
    }
    await withTx(async (tx) => {
      const locked = await orderService.loadForUpdate(tx, order.id);
      if (locked.status !== "created") return;
      if (!opened || opened.status === "failed") {
        // The escrow sits in the vault for this customer; reconciliation counts it.
        await orderService.transition(tx, {
          order: locked, to: "created", actor: "system",
          patch: { holdReason: "needs_review", failureReason: "PAYSTACK_REDEMPTION_REJECTED" },
        });
        await alertService.raise(tx, {
          kind: "paystack.redemption_rejected",
          severity: "critical",
          dedupeKey: `paystack.redemption_rejected:${order.id}`,
          message: `The cash ramp vault rejected a redemption after escrow: ${rejection ?? "reverted"}`,
          context: { orderId: order.id, userId: order.userId, chain },
        });
        return;
      }
      await orderService.transition(tx, {
        order: locked, to: "funds_collected", actor: "system",
        patch: { providerRef: `v3st-payout-${order.id}` },
        jobs: [{ kind: "payout.progress", subjectId: order.id }],
      });
    });
    return;
  }

  if (order.status === "funds_collected") {
    await withTx(async (tx) => {
      const locked = await orderService.loadForUpdate(tx, order.id);
      if (locked.status !== "funds_collected") return;
      if (await controlsService.isPaused("payouts", tx) ||
          await controlsService.isPaused("provider:paystack", tx)) return;
      if (!locked.destBankCode || !locked.destAccountNumber || !locked.providerRef) {
        throw new PermanentJobError("PAYSTACK_WITHDRAWAL_INCOMPLETE");
      }
      const recipient = await paystackPayout.forSandbox().createRecipient(
        locked.destBankCode, locked.destAccountNumber,
      );
      await orderService.transition(tx, {
        order: locked, to: "submitted", actor: "system",
        patch: { paystackRecipientCode: recipient },
        jobs: [{ kind: "payout.progress", subjectId: order.id }],
      });
    }, { timeoutMs: 15_000 });
    return;
  }

  const stage = order.paystackPayoutStage;
  if (order.status === "submitted" && stage === "success") {
    const settled = await alertOnRejection(order, () => settleVaultRedemption(redemption));
    await finish(order, "paid", settled, [rampRedeemed({ orderId: order.id, userId: order.userId, chain, amount })]);
    return;
  }
  if (order.status === "submitted" && stage === "release") {
    const cancelled = await alertOnRejection(order, () => cancelVaultRedemption(redemption));
    await finish(order, "reversed", cancelled, [release]);
    return;
  }
  if (order.status === "paid" && stage === "reversal") {
    const repaid = await alertOnRejection(order, () => reverseVaultRedemption(redemption));
    await finish(order, "reversed", repaid, [
      rampRedemptionReversed({ orderId: order.id, userId: order.userId, chain, amount }),
    ]);
    return;
  }

  if (order.status !== "submitted" && order.status !== "paid") return;
  await withTx(async (tx) => {
    const locked = await orderService.loadForUpdate(tx, order.id);
    if (locked.version !== order.version) return;
    if (!locked.providerRef || !locked.paystackRecipientCode || !locked.netNgn) {
      throw new PermanentJobError("PAYSTACK_WITHDRAWAL_INCOMPLETE");
    }
    const allowInitiation = locked.status === "submitted" &&
      !(await controlsService.isPaused("payouts", tx)) &&
      !(await controlsService.isPaused("provider:paystack", tx));
    const outcome = await paystackPayout.forSandbox().reconcile({
      reference: locked.providerRef, recipient: locked.paystackRecipientCode, amountKobo: locked.netNgn,
    }, allowInitiation);
    if (locked.status === "paid") {
      if (outcome.state !== "reversed") return;
      await orderService.transition(tx, {
        order: locked, to: "paid", actor: "system",
        patch: { paystackPayoutStage: "reversal", failureReason: "PAYOUT_REVERSED" },
        jobs: [{ kind: "payout.progress", subjectId: order.id }],
      });
    } else if (outcome.state === "initiation_rejected") {
      if (locked.holdReason === "needs_review") return;
      await orderService.transition(tx, {
        order: locked, to: "submitted", actor: "system",
        patch: { holdReason: "needs_review" },
      });
    } else if (outcome.state === "success") {
      await orderService.transition(tx, {
        order: locked, to: "submitted", actor: "system",
        patch: { paystackPayoutStage: "success", bankReference: outcome.bankReference, holdReason: null },
        jobs: [{ kind: "payout.progress", subjectId: order.id }],
      });
    } else if (outcome.state === "failed" || outcome.state === "reversed") {
      await orderService.transition(tx, {
        order: locked, to: "submitted", actor: "system",
        patch: { paystackPayoutStage: "release", holdReason: null, failureReason: outcome.state === "failed" ? "PAYOUT_FAILED" : "PAYOUT_REVERSED" },
        jobs: [{ kind: "payout.progress", subjectId: order.id }],
      });
    }
  }, { timeoutMs: 25_000 });
}

async function finish(
  order: RampOrder,
  to: "paid" | "reversed",
  result: VaultResult,
  journals: Parameters<typeof orderService.transition>[1]["journals"],
): Promise<void> {
  if (result.status !== "confirmed") {
    throw new RetryableError("PAYSTACK_TOKEN_MOVEMENT_REQUIRES_RECONCILIATION");
  }
  await withTx(async (tx) => {
    const locked = await orderService.loadForUpdate(tx, order.id);
    if (locked.version !== order.version) return;
    await orderService.transition(tx, { order: locked, to, journals, actor: "system" });
  });
}

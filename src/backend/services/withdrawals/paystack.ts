import { getAddress, keccak256, stringToHex, type Hex } from "viem";

import type { RampOrder } from "@/server/prisma";
import { db, withTx } from "@/server/db";
import { TESTNET_CHAIN_ID } from "@/backend/integrations/onchain-policy";
import { txExists } from "@/backend/services/execution/receipts";
import { controlsService } from "@/backend/services/controls";
import { PermanentJobError, RetryableError } from "@/backend/services/jobs/types";
import { acct } from "@/backend/services/ledger/accounts";
import { cashReleased, payoutCollected, transferReserved } from "@/backend/services/ledger/postings";
import { ledgerService } from "@/backend/services/ledger";
import { orderService } from "@/backend/services/orders";
import { paystackPayout } from "@/backend/services/ramp/paystack/payout";
import { movePaystackTestTokens } from "@/backend/services/treasury/settlement";
import { walletService } from "@/backend/services/wallets";

const chain = "testnet";

export function paystackEscrowAddress(orderId: string) {
  return getAddress(`0x${keccak256(stringToHex(`paystack-payout:${orderId}`)).slice(-40)}`);
}

export async function progressPaystackWithdrawal(orderId: string): Promise<void> {
  const order = await db.rampOrder.findUniqueOrThrow({ where: { id: orderId } });
  if (
    order.provider !== "paystack" || order.providerMode !== "sandbox" ||
    order.chain !== chain || order.kind !== "withdrawal" || order.stockId !== null
  ) {
    throw new PermanentJobError("PAYSTACK_WITHDRAWAL_CONTEXT_MISMATCH");
  }
  if (order.status === "failed" || order.status === "reversed") return;
  const wallet = order.paystackPayoutWallet;
  const amount = order.debitUsdc;
  if (!wallet || !amount || !order.netNgn) {
    throw new PermanentJobError("PAYSTACK_WITHDRAWAL_INCOMPLETE");
  }

  const key = `paystack-payout:${order.id}`;
  const escrow = paystackEscrowAddress(order.id);
  const release = cashReleased({ key: `order:${order.id}`, userId: order.userId, chain, amount, to: "cash" });

  if (order.status === "created") {
    const escrowKey = `${key}:escrow`;
    if (await controlsService.isPaused("payouts") || await controlsService.isPaused("provider:paystack")) {
      const movement = await db.localChainTransfer.findUnique({ where: { key: escrowKey } });
      // A signed payload can survive a crash before broadcast. It may only
      // continue under a pause once Anvil knows its transaction.
      if (!movement || !(await txExists(movement.txHash as Hex, TESTNET_CHAIN_ID))) return;
    }
    const result = await movePaystackTestTokens({
      key: escrowKey, fromAddress: wallet, toAddress: escrow, amount,
    });
    await withTx(async (tx) => {
      const locked = await orderService.loadForUpdate(tx, order.id);
      if (locked.status !== "created") return;
      if (result.status === "failed") {
        await orderService.transition(tx, {
          order: locked, to: "failed", journals: [release],
          patch: { failureReason: "ESCROW_FAILED" }, actor: "system",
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
    const treasury = await walletService.treasuryAddress(chain);
    await finish(order, "paid", `${key}:treasury`, escrow, treasury, amount, [
      payoutCollected({ id: `${key}:treasury`, userId: order.userId, chain, amount }),
    ]);
    return;
  }
  if (order.status === "submitted" && stage === "release") {
    await finish(order, "reversed", `${key}:release`, escrow, wallet, amount, [release]);
    return;
  }
  if (order.status === "paid" && stage === "reversal") {
    const reversalKey = `${key}:reversal`;
    const treasury = await walletService.treasuryAddress(chain);
    await withTx(async (tx) => {
      const locked = await orderService.loadForUpdate(tx, order.id);
      if (locked.status !== "paid") return;
      await ledgerService.post(tx, transferReserved({ id: reversalKey, chain, amount }));
    });
    await finish(order, "reversed", reversalKey, treasury, wallet, amount, [{
      key: `${reversalKey}:settled`,
      kind: "paystackPayoutReversed",
      orderId: order.id,
      entries: [{ debit: acct.treasuryOutbound(chain), credit: acct.userCash(order.userId, chain), amount }],
    }]);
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
  key: string,
  fromAddress: string,
  toAddress: string,
  amount: bigint,
  journals: Parameters<typeof orderService.transition>[1]["journals"],
): Promise<void> {
  const result = await movePaystackTestTokens({ key, fromAddress, toAddress, amount });
  if (result.status !== "confirmed") {
    throw new RetryableError("PAYSTACK_TOKEN_MOVEMENT_REQUIRES_RECONCILIATION");
  }
  await withTx(async (tx) => {
    const locked = await orderService.loadForUpdate(tx, order.id);
    if (locked.version !== order.version) return;
    await orderService.transition(tx, { order: locked, to, journals, actor: "system" });
  });
}

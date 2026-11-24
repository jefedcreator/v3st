import { db } from "@/server/db";
import { policy } from "@/backend/config/policy";
import { jobService } from "@/backend/services/jobs";
import type { JobKind } from "@/backend/services/jobs/types";

const paidPayoutCooldownMs = 15 * 60_000;
const paidPayoutBatchSize = 4;

async function pollPaidPaystackPayouts(at: Date): Promise<number> {
  const idleSince = new Date(at.getTime() - paidPayoutCooldownMs);
  const runAt = new Date(at.getTime() + policy.schedule.pollEveryMinutes * 60_000);
  const payouts = await db.$queryRaw<Array<{ id: string }>>`
    SELECT payout.id
    FROM "ramp_orders" payout
    LEFT JOIN "jobs" job ON job.key = 'payout.progress:' || payout.id
    WHERE payout.provider = 'paystack'
      AND payout."providerMode" = 'sandbox'
      AND payout.kind = 'withdrawal'
      AND payout.direction = 'out'
      AND payout.status = 'paid'
      AND payout.chain IN ('testnet', 'basesepolia')
      AND payout."stockId" IS NULL
      AND payout."providerRef" <> ''
      AND (job.id IS NULL OR (
        job.status IN ('done', 'dead') AND job."updatedAt" <= (${idleSince}::timestamptz AT TIME ZONE 'UTC')
      ))
    ORDER BY COALESCE(job."updatedAt", payout."updatedAt"), payout.id
    LIMIT ${paidPayoutBatchSize}
  `;
  let count = 0;
  for (const payout of payouts) {
    const queued = await jobService.enqueue(
      db,
      { kind: "payout.progress", subjectId: payout.id, runAt },
      { idleSince, recoverDead: true },
    );
    if (queued) count += 1;
  }
  return count;
}

export async function pollOpenWork(at: Date): Promise<number> {
  let count = 0;
  const rearm = async (kind: JobKind, subjectId: string): Promise<void> => {
    const job = await db.job.findUnique({ where: { key: `${kind}:${subjectId}` } });
    if (job?.status === "dead") return;
    await jobService.enqueue(db, { kind, subjectId, runAt: at });
    count += 1;
  };

  const watchFrom = new Date(at.getTime() - policy.deposits.latePaymentWatchHours * 3_600_000);
  const deposits = await db.rampOrder.findMany({
    where: {
      kind: "deposit",
      OR: [
        { status: { in: ["created", "awaiting_transfer", "received"] } },
        { status: "expired", updatedAt: { gte: watchFrom } },
        { status: "expired", provider: "paystack", providerMode: "sandbox", depositRefundRef: { not: null } },
      ],
    },
  });
  for (const order of deposits) {
    await rearm("deposit.progress", order.id);
  }

  const transfers = await db.chainTransfer.findMany({
    where: { status: { in: ["pending", "submitted"] } },
  });
  for (const transfer of transfers) {
    await rearm("chain.progress", transfer.id);
  }

  const trades = await db.tradeOrder.findMany({
    where: { status: { in: ["pending", "submitted"] } },
  });
  for (const trade of trades) {
    await rearm("trade.progress", trade.id);
  }

  const payouts = await db.rampOrder.findMany({
    where: {
      kind: { in: ["withdrawal", "earnings_payout"] },
      status: { in: ["created", "funds_collected", "submitted", "reversed"] },
    },
  });
  for (const order of payouts) {
    await rearm("payout.progress", order.id);
  }

  const ops = await db.treasuryOperation.findMany({
    where: { status: { notIn: ["complete", "failed"] } },
  });
  for (const op of ops) {
    await rearm("treasury.progress", op.id);
  }

  return count + await pollPaidPaystackPayouts(at);
}

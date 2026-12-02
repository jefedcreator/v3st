import { decodeFunctionData, getAddress, parseTransaction, type Hex } from "viem";

import { db } from "@/server/db";
import { readTokenBalance } from "@/backend/services/execution/receipts";
import { withLease } from "@/backend/services/jobs/lease";
import { RetryableError } from "@/backend/services/jobs/types";
import { settlementTokenAbi } from "@/backend/services/onchain/abis";
import { ledgerChainFor, settlementAssetKeyOn } from "@/backend/services/onchain/manifests";
import { toDbRaw } from "@/utils/asset-units";
import { ConflictException } from "@/utils/exceptions";

import { performManagedTransfer } from "./managed-transfers";

type Spend = { key: string; account: string; amount: bigint };
export type PrepareCash = (spend: Spend) => Promise<void>;

async function prepareCash(chainId: number, wallet: string, spend: Spend): Promise<void> {
  if (spend.account.toLowerCase() === wallet || spend.amount <= 0n) return;
  const key = `privy-cash:${spend.key}`;
  const stored = await db.localChainTransfer.findUnique({ where: { key } });
  let amount: bigint;
  if (stored) {
    // Once signed, the shortfall belongs to this operation. A retry uses the
    // same payload even if the transfer already changed either balance.
    const { data } = parseTransaction(stored.signedTx as Hex);
    const call = data ? decodeFunctionData({ abi: settlementTokenAbi, data }) : null;
    if (call?.functionName !== "managedTransfer" || call.args[3] <= 0n || call.args[3] > spend.amount) {
      throw new ConflictException("Invalid wallet funding payload", "OPERATION_UNRESOLVED");
    }
    amount = call.args[3];
  } else {
    const asset = settlementAssetKeyOn(chainId);
    const available = await readTokenBalance(asset, getAddress(spend.account));
    amount = spend.amount - available;
    if (amount <= 0n || await readTokenBalance(asset, getAddress(wallet)) < amount) return;
  }
  await performManagedTransfer({
    key,
    fromAddress: wallet,
    toAddress: spend.account,
    amount: toDbRaw(amount),
  }, chainId);
}

// A confirmed cash reservation authorizes just the shortfall for its spend.
// Keep setup and spend under one lease so concurrent jobs cannot both count
// the same execution-account balance. The token and relayer are beta-only.
export async function withPrivyCash<T>(
  userId: string,
  chainId: number,
  spend: (prepare: PrepareCash | null) => Promise<T>,
): Promise<T> {
  const user = await db.user.findUnique({ where: { id: userId }, select: { privyWalletAddress: true } });
  const wallet = user?.privyWalletAddress;
  if (!wallet) return spend(null);
  const deposit = await db.rampOrder.findFirst({
    where: {
      userId,
      chain: ledgerChainFor(chainId),
      kind: "deposit",
      provider: "paystack",
      providerMode: "sandbox",
      depositRecipient: wallet,
      status: { in: ["funded", "settled"] },
    },
    select: { id: true },
  });
  if (!deposit) return spend(null);

  const locked = await withLease(`cash-spend:${chainId}:${userId}`, 900, async () => ({
    result: await spend((request) => prepareCash(chainId, wallet, request)),
  }));
  if (!locked) throw new RetryableError("WALLET_CASH_BUSY");
  return locked.result;
}

export function transferWithPrivyCash<T>(
  userId: string,
  chainId: number,
  spend: Spend,
  transfer: () => Promise<T>,
): Promise<T> {
  return withPrivyCash(userId, chainId, async (prepare) => {
    // Once the outgoing transfer has a signed payload, resume it before doing
    // anything based on its source balance.
    if (prepare && !await db.localChainTransfer.findUnique({ where: { key: spend.key }, select: { id: true } })) {
      await prepare(spend);
    }
    return transfer();
  });
}

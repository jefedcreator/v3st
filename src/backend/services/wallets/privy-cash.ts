import { decodeFunctionData, getAddress, keccak256, parseTransaction, toHex, type Hex } from "viem";

import { db } from "@/server/db";
import { readTokenBalance } from "@/backend/services/execution/receipts";
import { withLease } from "@/backend/services/jobs/lease";
import { RetryableError } from "@/backend/services/jobs/types";
import { settlementTokenAbi } from "@/backend/services/onchain/abis";
import { ledgerChainFor, manifestFor, settlementAssetKeyOn } from "@/backend/services/onchain/manifests";
import { toDbRaw } from "@/utils/asset-units";
import { ConflictException } from "@/utils/exceptions";

import { performManagedTransfer } from "./managed-transfers";

type Spend = { key: string; account: string; amount: bigint };
export type PrepareCash = (spend: Spend, preferWallet?: boolean) => Promise<void>;
type WalletCash = { prepare: PrepareCash; restore: (spend: Spend) => Promise<void> };

export class WalletFundingFailed extends Error {}

const fundingKey = (spend: Spend) => `privy-cash:${spend.key}`;

async function recordedAmount(chainId: number, wallet: string, spend: Spend): Promise<bigint | null> {
  const key = fundingKey(spend);
  const stored = await db.localChainTransfer.findUnique({ where: { key } });
  if (!stored) return null;
  const manifest = manifestFor(chainId);
  const { to, data } = parseTransaction(stored.signedTx as Hex);
  const call = data ? decodeFunctionData({ abi: settlementTokenAbi, data }) : null;
  if (
    stored.deploymentId !== manifest.deploymentId ||
    to?.toLowerCase() !== manifest.contracts.TestSettlementToken?.address.toLowerCase() ||
    call?.functionName !== "managedTransfer" ||
    call.args[0] !== keccak256(toHex(key)) ||
    call.args[1].toLowerCase() !== wallet.toLowerCase() ||
    call.args[2].toLowerCase() !== spend.account.toLowerCase() ||
    call.args[3] <= 0n ||
    call.args[3] > spend.amount
  ) {
    throw new ConflictException("Invalid wallet funding payload", "OPERATION_UNRESOLVED");
  }
  return call.args[3];
}

async function prepareCash(chainId: number, wallet: string, spend: Spend, preferWallet: boolean): Promise<void> {
  if (spend.account.toLowerCase() === wallet.toLowerCase() || spend.amount <= 0n) return;
  // A retry reuses the recorded amount after the funding changes the balances.
  let amount = await recordedAmount(chainId, wallet, spend);
  if (amount === null) {
    const asset = settlementAssetKeyOn(chainId);
    const available = await readTokenBalance(asset, getAddress(spend.account));
    const shortfall = spend.amount - available;
    if (!preferWallet && shortfall <= 0n) return;
    const walletBalance = await readTokenBalance(asset, getAddress(wallet));
    if (walletBalance < shortfall) return;
    amount = shortfall;
    if (preferWallet) {
      amount = walletBalance < spend.amount ? walletBalance : spend.amount;
    }
    if (amount === 0n) return;
  }
  const transfer = await performManagedTransfer({
    key: fundingKey(spend),
    fromAddress: wallet,
    toAddress: spend.account,
    amount: toDbRaw(amount),
  }, chainId);
  if (preferWallet && transfer.status === "failed") {
    throw new WalletFundingFailed("Wallet funding failed");
  }
}

async function restoreCash(chainId: number, wallet: string, spend: Spend): Promise<void> {
  const amount = await recordedAmount(chainId, wallet, spend);
  if (amount === null) return;
  // Finish checking the persisted funding before returning it. A reverted
  // funding transaction left the balance in the wallet.
  const funding = await performManagedTransfer({
    key: fundingKey(spend),
    fromAddress: wallet,
    toAddress: spend.account,
    amount: toDbRaw(amount),
  }, chainId);
  if (funding.status === "failed") return;
  const returned = await performManagedTransfer({
    key: `privy-cash-return:${spend.key}`,
    fromAddress: spend.account,
    toAddress: wallet,
    amount: toDbRaw(amount),
  }, chainId);
  if (returned.status === "failed") {
    throw new ConflictException("Wallet funding return requires reconciliation", "OPERATION_UNRESOLVED");
  }
}

// A confirmed cash reservation bounds the amount that can move. The lease
// serializes funding, spending and returns against the same pair of balances.
// The token and relayer are beta-only.
export async function withPrivyCash<T>(
  userId: string,
  chainId: number,
  spend: (cash: WalletCash | null) => Promise<T>,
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
    result: await spend({
      prepare: (request, preferWallet = false) => prepareCash(chainId, wallet, request, preferWallet),
      restore: (request) => restoreCash(chainId, wallet, request),
    }),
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
  return withPrivyCash(userId, chainId, async (cash) => {
    // Once the outgoing transfer has a signed payload, resume it before doing
    // anything based on its source balance.
    if (cash && !await db.localChainTransfer.findUnique({ where: { key: spend.key }, select: { id: true } })) {
      await cash.prepare(spend);
    }
    return transfer();
  });
}

export async function restorePrivyCashSpend(userId: string, chainId: number, spend: Spend): Promise<void> {
  const funding = await db.localChainTransfer.findUnique({ where: { key: fundingKey(spend) }, select: { id: true } });
  if (!funding) return;
  await withPrivyCash(userId, chainId, async (cash) => {
    if (!cash) throw new ConflictException("Wallet funding source requires reconciliation", "OPERATION_UNRESOLVED");
    await cash.restore(spend);
  });
}

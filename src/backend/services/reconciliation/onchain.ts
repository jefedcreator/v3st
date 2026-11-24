import { parseEventLogs, TransactionReceiptNotFoundError, zeroAddress, type Address, type Hex } from "viem";

import { policy } from "@/backend/config/policy";
import { TESTNET_CHAIN_ID } from "@/backend/integrations/onchain-policy";
import { paystackEscrowAddress } from "@/backend/services/withdrawals/paystack";

import { db } from "@/server/db";
import { ledgerService } from "@/backend/services/ledger";
import { acct } from "@/backend/services/ledger/accounts";
import { hydrexPoolAbi, settlementTokenAbi } from "@/backend/services/onchain/abis";
import { publicClientOn } from "@/backend/services/onchain/chains";
import { ledgerChainFor, manifestFor, verifyManifest } from "@/backend/services/onchain/manifests";
import { requiredConfirmations } from "@/backend/services/execution/receipts";
import { fromDbRaw } from "@/utils/asset-units";
import type { CheckResult } from ".";

const UNRESOLVED = ["pending", "prepared", "signed", "broadcast", "confirmed", "unknown", "needs_review"] as const;

async function localCashBook(wallets: { userId: string }[], deploymentId: string) {
  return db.$transaction(async (tx) => {
    const orders = await tx.rampOrder.findMany({
      where: { provider: "paystack", providerMode: "sandbox", chain: "testnet" },
    });
    const movements = await tx.localChainTransfer.findMany({
      where: { deploymentId, OR: [
        { key: { startsWith: "paystack-payout:" } },
        { key: { startsWith: "paystack-deposit:" } },
      ] },
      select: { key: true, txHash: true },
    });
    const cash = new Map<string, bigint>();
    for (const { userId } of wallets) {
      cash.set(userId,
        await ledgerService.balance(acct.userCash(userId, "testnet"), tx) +
        await ledgerService.balance(acct.userReserved(userId, "testnet"), tx) +
        await ledgerService.balance(acct.userEarnings(userId, "testnet"), tx));
    }
    return {
      cash, orders, hashes: new Map(movements.map((movement) => [movement.key, movement.txHash])),
      treasury: await tx.treasuryWallet.findUnique({ where: { chain: "testnet" } }),
      treasuryBalance: await ledgerService.balance(acct.treasury("testnet"), tx) +
        await ledgerService.balance(acct.treasuryOutbound("testnet"), tx),
    };
  }, { isolationLevel: "RepeatableRead" });
}

async function reconcileLocalCash(
  client: ReturnType<typeof publicClientOn>,
  cutoff: bigint,
  token: Address,
  book: Awaited<ReturnType<typeof localCashBook>>,
  compareEscrow: (name: string, expected: bigint, observed: bigint) => void,
) {
  const escrowBalances = new Map<string, bigint>();
  let treasuryDelta = 0n;
  const balance = (address: Address) => client.readContract({
    address: token, abi: settlementTokenAbi, functionName: "balanceOf", args: [address], blockNumber: cutoff,
  });

  async function atCutoff(key: string, from: string, to: string, amount: bigint, required: boolean) {
    const hash = book.hashes.get(key);
    const receipt = hash ? await client.getTransactionReceipt({ hash: hash as Hex }).catch((error: unknown) => {
      if (error instanceof TransactionReceiptNotFoundError) return null;
      throw error;
    }) : null;
    if (receipt?.status !== "success") {
      if (required) throw new Error("Missing confirmed Paystack movement");
      return false;
    }
    const block = await client.getBlock({ blockNumber: receipt.blockNumber });
    const transfers = parseEventLogs({ abi: settlementTokenAbi, eventName: "Transfer", logs: receipt.logs });
    if (block.hash !== receipt.blockHash || !transfers.some((event) =>
      event.address.toLowerCase() === token.toLowerCase() &&
      event.args.from.toLowerCase() === from.toLowerCase() &&
      event.args.to.toLowerCase() === to.toLowerCase() && event.args.value === amount
    )) throw new Error("Unbound Paystack movement");
    return receipt.blockNumber <= cutoff;
  }

  function adjustCash(userId: string, delta: bigint) {
    book.cash.set(userId, (book.cash.get(userId) ?? 0n) + delta);
  }

  for (const order of book.orders) {
    if (order.kind === "deposit") {
      const key = `paystack-deposit:${order.id}`;
      const booked = order.status === "funded" || order.status === "settled";
      if (!booked && !book.hashes.has(key)) continue;
      if (!order.depositRecipient || !order.usdAmount) throw new Error("Missing Paystack mint context");
      const minted = await atCutoff(key, zeroAddress, order.depositRecipient, order.usdAmount, booked);
      if (minted !== booked) adjustCash(order.userId, minted ? order.usdAmount : -order.usdAmount);
      continue;
    }

    const key = `paystack-payout:${order.id}`;
    const escrowKey = `${key}:escrow`;
    const wallet = order.paystackPayoutWallet;
    const amount = order.debitUsdc;
    const escrowRequired = ["funds_collected", "submitted", "paid", "reversed"].includes(order.status);
    if (!escrowRequired && !book.hashes.has(escrowKey)) continue;
    if (!wallet || !amount) throw new Error("Missing Paystack escrow context");

    const escrow = paystackEscrowAddress(order.id);
    const escrowed = await atCutoff(escrowKey, wallet, escrow, amount, escrowRequired);
    const released = await atCutoff(`${key}:release`, escrow, wallet, amount,
      order.status === "reversed" && order.paystackPayoutStage === "release");
    const treasuryBooked = order.status === "paid" ||
      (order.status === "reversed" && order.paystackPayoutStage === "reversal");
    const reversalBooked = order.status === "reversed" && order.paystackPayoutStage === "reversal";
    let toTreasury = false;
    if (treasuryBooked || book.hashes.has(`${key}:treasury`)) {
      if (!book.treasury) throw new Error("Missing Paystack treasury");
      toTreasury = await atCutoff(`${key}:treasury`, escrow, book.treasury.address, amount, treasuryBooked);
      const reversed = await atCutoff(`${key}:reversal`, book.treasury.address, wallet, amount, reversalBooked);
      const delta = (toTreasury ? amount : 0n) - (treasuryBooked ? amount : 0n) -
        (reversed ? amount : 0n) + (reversalBooked ? amount : 0n);
      treasuryDelta += delta;
      adjustCash(order.userId, -delta);
    }
    if (!escrowed) continue;
    const observed = await balance(escrow);
    const expected = released || toTreasury ? 0n : amount;
    compareEscrow(`escrow:${order.id}`, expected, observed);
    escrowBalances.set(order.userId, (escrowBalances.get(order.userId) ?? 0n) + observed);
  }

  const expected = book.treasuryBalance + treasuryDelta;
  const observed = book.treasury ? await balance(book.treasury.address as Address) : null;
  const delta = observed === null ? null : observed - expected;
  const threshold = policy.recon.thresholdMicro;
  const treasury: CheckResult = {
    check: "treasury:testnet", expected: expected.toString(), observed: observed?.toString() ?? null,
    delta: delta?.toString() ?? null, threshold: threshold.toString(),
    status: delta === null ? "unavailable" : delta > threshold || delta < -threshold ? "breach" : "ok",
  };
  return { escrowBalances, treasury: book.treasury || expected !== 0n ? treasury : null };
}

// All quantities are compared at one canonical block. An account with unfinished
// work is explicitly incomplete; a live balance is never compared to a stale book.
export async function onchainChecks(): Promise<CheckResult[]> {
  const networks = await db.onchainNetwork.findMany();
  if (networks.length === 0) return [];
  const results: CheckResult[] = [];
  for (const network of networks) {
    const check = `onchain:${network.deploymentId}`;
    const unavailable = (reason: string): void => {
      results.push({ check: `${check}:${reason}`, expected: "0", observed: null, delta: null, threshold: "0", status: "unavailable" });
    };
    try {
      const chainId = network.chainId;
      const manifest = manifestFor(chainId);
      const verified = await verifyManifest(chainId);
      if (!verified.ok || manifest.deploymentId !== network.deploymentId || manifest.networkId !== network.networkId) {
        unavailable("deployment_mismatch");
        await db.onchainOperation.updateMany({ where: { networkId: network.id, status: { in: [...UNRESOLVED] } }, data: { status: "needs_review", errorReason: "DEPLOYMENT_MISMATCH" } });
        continue;
      }
      const client = publicClientOn(chainId);
      const head = await client.getBlockNumber();
      const depth = BigInt(requiredConfirmations(chainId));
      if (head < depth) { unavailable("finality_unavailable"); continue; }
      const cutoff = await client.getBlock({ blockNumber: head - depth });
      // Each network reconciles its own execution accounts against its own ledger
      // namespace: the local replica mirrors the account on Wallet.executionAddress,
      // other networks (Base Sepolia) keep it only in execution_accounts.
      const ledgerChain = ledgerChainFor(chainId);
      const wallets: { id: string; userId: string; executionAddress: string }[] = [];
      if (chainId === TESTNET_CHAIN_ID) {
        for (const w of await db.wallet.findMany({ where: { executionAddress: { not: null } } })) {
          wallets.push({ id: w.id, userId: w.userId, executionAddress: w.executionAddress! });
        }
      } else {
        const rows = await db.executionAccount.findMany({ where: { deploymentId: network.deploymentId, chainId }, include: { wallet: true } });
        for (const row of rows) wallets.push({ id: row.walletId, userId: row.wallet.userId, executionAddress: row.address });
      }
      const stocks = await db.stock.findMany({ where: { networkId: network.id } });
      const compare = (name: string, expected: bigint, observed: bigint): void => {
        const delta = observed - expected;
        results.push({ check: `${check}:${name}:block:${cutoff.number}:${cutoff.hash}`, expected: expected.toString(), observed: observed.toString(), delta: delta.toString(), threshold: "0", status: delta === 0n ? "ok" : "breach" });
      };
      const token = manifest.contracts.TestSettlementToken!.address;
      const localBook = chainId === TESTNET_CHAIN_ID ? await localCashBook(wallets, network.deploymentId) : null;
      const local = localBook ? await reconcileLocalCash(client, cutoff.number, token, localBook, compare) : null;
      if (local?.treasury) results.push(local.treasury);
      for (const wallet of wallets) {
        const operations = await db.onchainOperation.findMany({ where: { networkId: network.id, userId: wallet.userId } });
        if (operations.some((op) => ["unknown", "needs_review"].includes(op.status))) {
          unavailable(`account:${wallet.id}:unresolved`);
          continue;
        }
        if (operations.some((op) => UNRESOLVED.includes(op.status as typeof UNRESOLVED[number]) || (op.blockNumber && fromDbRaw(op.blockNumber) > cutoff.number))) {
          results.push({ check: `${check}:account:${wallet.id}:in_flight`, expected: "0", observed: null, delta: null, threshold: "0", status: "in_flight" });
          continue;
        }
        const accounts = [wallet.executionAddress as Address];
        const managed = await db.custodyProfile.findMany({ where: { walletId: wallet.id, kind: "provider_managed", managedAddress: { not: null } } });
        for (const profile of managed) accounts.push(profile.managedAddress as Address);
        const balance = async (token: Address): Promise<bigint> => {
          let total = 0n;
          for (const address of accounts) total += await client.readContract({ address: token, abi: settlementTokenAbi, functionName: "balanceOf", args: [address], blockNumber: cutoff.number });
          return total;
        };
        const balances = await ledgerService.balancesForUser(wallet.userId);
        const get = (code: string): bigint => balances.get(code) ?? 0n;
        const cash = localBook?.cash.get(wallet.userId) ??
          (get(acct.userCash(wallet.userId, ledgerChain).code) + get(acct.userReserved(wallet.userId, ledgerChain).code) + get(acct.userEarnings(wallet.userId, ledgerChain).code));
        compare(`cash:${wallet.id}`, cash, await balance(token) + (local?.escrowBalances.get(wallet.userId) ?? 0n));
        for (const stock of stocks) {
          const owned = get(acct.userStock(wallet.userId, stock.id).code) + get(acct.userStockReserved(wallet.userId, stock.id).code);
          compare(`stock:${wallet.id}:${stock.id}`, owned, await balance(stock.tokenAddress as Address));
        }
        const positions = await db.strategyPosition.findMany({ where: { userId: wallet.userId }, include: { strategy: true } });
        for (const position of positions) {
          const provenance = position.strategy.provenance as { pool?: Hex; kind?: string; chainId?: number };
          const pool = provenance.pool;
          if (!pool) continue;
          // Only this network's replica share pools expose sharesOf; real Hydrex NFT
          // positions are proved by their position-manager events, not a share count.
          if (provenance.kind === "hydrex_nft" || (provenance.chainId ?? 31337) !== chainId) continue;
          const shares = await client.readContract({ address: pool, abi: hydrexPoolAbi, functionName: "sharesOf", args: [wallet.executionAddress as Address], blockNumber: cutoff.number });
          const samePool = positions.filter((p) => (p.strategy.provenance as { pool?: string }).pool === pool);
          const expected = samePool.reduce((sum, p) => sum + fromDbRaw(p.receiptRaw), 0n);
          compare(`receipts:${wallet.id}:${pool}`, expected, shares);
        }
      }
      if (wallets.length === 0) results.push({ check: `${check}:identity`, expected: "0", observed: "0", delta: "0", threshold: "0", status: "ok" });
    } catch {
      unavailable("read_unavailable");
    }
  }
  return results;
}

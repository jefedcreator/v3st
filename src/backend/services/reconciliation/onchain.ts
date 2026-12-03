import { parseEventLogs, TransactionReceiptNotFoundError, type Address, type Hex, type TransactionReceipt } from "viem";

import { TESTNET_CHAIN_ID } from "@/backend/integrations/onchain-policy";
import { rampKeys, redemptionIdFor } from "@/backend/services/ramp/paystack/vault";

import { db } from "@/server/db";
import { ledgerService } from "@/backend/services/ledger";
import { acct } from "@/backend/services/ledger/accounts";
import { cashRampVaultAbi, hydrexPoolAbi, settlementTokenAbi } from "@/backend/services/onchain/abis";
import { publicClientOn } from "@/backend/services/onchain/chains";
import { ledgerChainFor, verifyManifest } from "@/backend/services/onchain/manifests";
import { requiredConfirmations } from "@/backend/services/execution/receipts";
import { fromDbRaw } from "@/utils/asset-units";
import type { CheckResult } from ".";

const UNRESOLVED = ["pending", "prepared", "signed", "broadcast", "confirmed", "unknown", "needs_review"] as const;

async function paystackCashBook(wallets: { userId: string }[], deploymentId: string, ledgerChain: string) {
  return db.$transaction(async (tx) => {
    const orders = await tx.rampOrder.findMany({
      where: { provider: "paystack", providerMode: "sandbox", chain: ledgerChain },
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
        await ledgerService.balance(acct.userCash(userId, ledgerChain), tx) +
        await ledgerService.balance(acct.userReserved(userId, ledgerChain), tx) +
        await ledgerService.balance(acct.userEarnings(userId, ledgerChain), tx));
    }
    return { cash, orders, hashes: new Map(movements.map((movement) => [movement.key, movement.txHash])) };
  }, { isolationLevel: "RepeatableRead" });
}

// Reconciles the cash ramp's chain movements against the ledger at the cutoff. The
// vault is the ramp's external counterparty: an open redemption's escrow still
// belongs to the customer, and a settled one has left the customer's book.
async function reconcilePaystackCash(
  client: ReturnType<typeof publicClientOn>,
  cutoff: bigint,
  token: Address,
  vault: Address,
  book: Awaited<ReturnType<typeof paystackCashBook>>,
) {
  const escrowBalances = new Map<string, bigint>();
  const depositRecipients = new Map<string, Set<string>>();
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  const transfer = (from: string, to: string, amount: bigint) => (receipt: TransactionReceipt) =>
    parseEventLogs({ abi: settlementTokenAbi, eventName: "Transfer", logs: receipt.logs }).some((event) =>
      same(event.address, token) && same(event.args.from, from) && same(event.args.to, to) && event.args.value === amount);
  const paid = (redemptionId: Hex) => (receipt: TransactionReceipt) =>
    parseEventLogs({ abi: cashRampVaultAbi, eventName: "RedemptionPaid", logs: receipt.logs }).some((event) =>
      same(event.address, vault) && event.args.redemptionId === redemptionId);

  // Whether the movement is confirmed at or before the cutoff. A movement the ledger
  // has already booked must exist, and every movement must carry its bound event.
  async function atCutoff(key: string, required: boolean, bound: (receipt: TransactionReceipt) => boolean) {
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
    if (block.hash !== receipt.blockHash || !bound(receipt)) throw new Error("Unbound Paystack movement");
    return receipt.blockNumber <= cutoff;
  }

  function adjustCash(userId: string, delta: bigint) {
    if (delta !== 0n) book.cash.set(userId, (book.cash.get(userId) ?? 0n) + delta);
  }

  for (const order of book.orders) {
    if (order.kind === "deposit") {
      const key = rampKeys.issue(order.id);
      const booked = order.status === "funded" || order.status === "settled";
      if (!booked && !book.hashes.has(key)) continue;
      if (!order.depositRecipient || !order.usdAmount) throw new Error("Missing Paystack issuance context");
      const issued = await atCutoff(key, booked, transfer(vault, order.depositRecipient, order.usdAmount));
      if (issued) {
        const addresses = depositRecipients.get(order.userId) ?? new Set<string>();
        addresses.add(order.depositRecipient.toLowerCase());
        depositRecipients.set(order.userId, addresses);
      }
      adjustCash(order.userId, (issued ? order.usdAmount : 0n) - (booked ? order.usdAmount : 0n));
      continue;
    }

    const escrowKey = rampKeys.escrow(order.id);
    const wallet = order.paystackPayoutWallet;
    const amount = order.debitUsdc;
    const escrowRequired = ["funds_collected", "submitted", "paid", "reversed"].includes(order.status);
    if (!escrowRequired && !book.hashes.has(escrowKey)) continue;
    if (!wallet || !amount) throw new Error("Missing Paystack escrow context");

    const stage = order.paystackPayoutStage;
    const paidBooked = order.status === "paid" || (order.status === "reversed" && stage === "reversal");
    const reversalBooked = order.status === "reversed" && stage === "reversal";
    const settleKey = rampKeys.settle(order.id);
    const reverseKey = rampKeys.reverse(order.id);

    const escrowed = await atCutoff(escrowKey, escrowRequired, transfer(wallet, vault, amount));
    const cancelled = await atCutoff(rampKeys.cancel(order.id),
      order.status === "reversed" && stage === "release", transfer(vault, wallet, amount));
    const settled = paidBooked || book.hashes.has(settleKey)
      ? await atCutoff(settleKey, paidBooked, paid(redemptionIdFor(order.id)))
      : false;
    const repaid = reversalBooked || book.hashes.has(reverseKey)
      ? await atCutoff(reverseKey, reversalBooked, transfer(vault, wallet, amount))
      : false;

    // The customer owns the amount on chain (in the account, or locked in the vault)
    // unless the redemption settled and was not repaid; the ledger counts it until
    // the payout is booked as paid and not reversed.
    if (escrowed && !cancelled && !settled) {
      escrowBalances.set(order.userId, (escrowBalances.get(order.userId) ?? 0n) + amount);
    }
    const onChain = settled && !repaid ? 0n : amount;
    const booked = paidBooked && !reversalBooked ? 0n : amount;
    adjustCash(order.userId, onChain - booked);
  }
  return { escrowBalances, depositRecipients };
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
      const verified = await verifyManifest(chainId);
      if (!verified.ok && verified.kind === "unavailable") {
        unavailable("read_unavailable");
        continue;
      }
      if (!verified.ok || verified.manifest.deploymentId !== network.deploymentId || verified.manifest.networkId !== network.networkId) {
        unavailable("deployment_mismatch");
        await db.onchainOperation.updateMany({ where: { networkId: network.id, status: { in: [...UNRESOLVED] } }, data: { status: "needs_review", errorReason: "DEPLOYMENT_MISMATCH" } });
        continue;
      }
      const manifest = verified.manifest;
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
      // Paystack cash movements exist only where the cash ramp vault is deployed.
      const vault = manifest.contracts.CashRampVault?.address;
      const paystackBook = vault ? await paystackCashBook(wallets, network.deploymentId, ledgerChain) : null;
      const paystack = paystackBook && vault
        ? await reconcilePaystackCash(client, cutoff.number, token, vault, paystackBook)
        : null;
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
        const balance = async (token: Address, addresses: Iterable<string> = accounts): Promise<bigint> => {
          let total = 0n;
          for (const address of addresses) total += await client.readContract({ address: token, abi: settlementTokenAbi, functionName: "balanceOf", args: [address as Address], blockNumber: cutoff.number });
          return total;
        };
        const balances = await ledgerService.balancesForUser(wallet.userId);
        const get = (code: string): bigint => balances.get(code) ?? 0n;
        const cash = paystackBook?.cash.get(wallet.userId) ??
          (get(acct.userCash(wallet.userId, ledgerChain).code) + get(acct.userReserved(wallet.userId, ledgerChain).code) + get(acct.userEarnings(wallet.userId, ledgerChain).code));
        const cashAddresses = new Set(accounts.map((address) => address.toLowerCase()));
        for (const address of paystack?.depositRecipients.get(wallet.userId) ?? []) cashAddresses.add(address);
        compare(`cash:${wallet.id}`, cash, await balance(token, cashAddresses) + (paystack?.escrowBalances.get(wallet.userId) ?? 0n));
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

import { encodeFunctionData, keccak256, parseEventLogs, toHex, type Address, type Hex, type TransactionReceipt } from "viem";

import { cashRampVaultAbi, settlementTokenAbi } from "@/backend/services/onchain/abis";
import { rampContracts } from "@/backend/services/onchain/manifests";
import { performManagedTransfer, performRelayerCall } from "@/backend/services/wallets/managed-transfers";
import { canonicalJson, sha256Hex } from "@/utils";
import { toDbRaw } from "@/utils/asset-units";
import { ConflictException } from "@/utils/exceptions";

// Durable keys of the cash ramp's chain movements. A rail operation ID is the
// keccak256 of its key, the same derivation the managed transfer rail uses.
export const rampKeys = {
  issue: (orderId: string) => `paystack-deposit:${orderId}`,
  escrow: (orderId: string) => `paystack-payout:${orderId}:escrow`,
  open: (orderId: string) => `paystack-payout:${orderId}:open`,
  settle: (orderId: string) => `paystack-payout:${orderId}:settle`,
  cancel: (orderId: string) => `paystack-payout:${orderId}:release`,
  reverse: (orderId: string) => `paystack-payout:${orderId}:reversal`,
};

export function railOperationId(key: string): Hex {
  return keccak256(toHex(key));
}

export function redemptionIdFor(orderId: string): Hex {
  return railOperationId(`paystack-payout:${orderId}`);
}

export type VaultResult = { status: "confirmed" | "failed"; txHash: string };

const VAULT_GAS = 300_000n;

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

function mismatch(): never {
  throw new ConflictException("Vault receipt mismatch", "OPERATION_UNRESOLVED");
}

async function vaultCall(chainId: number, key: string, data: Hex): Promise<{ receipt: TransactionReceipt; vault: Address; token: Address }> {
  const { vault, token, deploymentId } = rampContracts(chainId);
  const receipt = await performRelayerCall({
    key,
    chainId,
    to: vault,
    data,
    requestHash: sha256Hex(canonicalJson([deploymentId, vault, data])),
    gas: VAULT_GAS,
    simulate: true,
  });
  return { receipt, vault, token };
}

// The receipt must move exactly `amount` test dollars from the vault to `to`, and
// nothing else on the token.
function assertSingleTransfer(receipt: TransactionReceipt, token: Address, from: Address, to: string, amount: bigint): void {
  const transfers = parseEventLogs({
    abi: settlementTokenAbi, eventName: "Transfer", logs: receipt.logs.filter((log) => same(log.address, token)),
  });
  if (transfers.length !== 1) mismatch();
  const [transfer] = transfers;
  if (!transfer || !same(transfer.args.from, from) || !same(transfer.args.to, to) || transfer.args.value !== amount) {
    mismatch();
  }
}

function vaultLogs(receipt: TransactionReceipt, vault: Address) {
  return receipt.logs.filter((log) => same(log.address, vault));
}

// Settles a verified naira payment: the vault prices `netKobo` at the locked round
// and releases the test dollars from its reserve to the recipient.
export async function issueFromVault(input: {
  chainId: number;
  orderId: string;
  to: string;
  netKobo: bigint;
  roundId: bigint;
  microUsd: bigint;
}): Promise<VaultResult> {
  const key = rampKeys.issue(input.orderId);
  const operationId = railOperationId(key);
  const data = encodeFunctionData({
    abi: cashRampVaultAbi, functionName: "issue", args: [operationId, input.to as Address, input.netKobo, input.roundId],
  });
  const { receipt, vault, token } = await vaultCall(input.chainId, key, data);
  if (receipt.status !== "success") return { status: "failed", txHash: receipt.transactionHash };
  assertSingleTransfer(receipt, token, vault, input.to, input.microUsd);
  const issued = parseEventLogs({ abi: cashRampVaultAbi, eventName: "Issued", logs: vaultLogs(receipt, vault) });
  const [event] = issued;
  if (issued.length !== 1 || !event || event.args.operationId !== operationId ||
      event.args.netKobo !== input.netKobo || event.args.roundId !== input.roundId ||
      event.args.microUsd !== input.microUsd) {
    mismatch();
  }
  return { status: "confirmed", txHash: receipt.transactionHash };
}

// Moves a payout's reserved test dollars from the customer's account into the vault.
export async function escrowToVault(input: { chainId: number; orderId: string; account: string; microUsd: bigint }): Promise<VaultResult> {
  const { vault } = rampContracts(input.chainId);
  return performManagedTransfer({
    key: rampKeys.escrow(input.orderId),
    fromAddress: input.account,
    toAddress: vault,
    amount: toDbRaw(input.microUsd),
  }, input.chainId);
}

// Records the escrow as a redemption at the locked round. The vault verifies the
// escrow rail operation and that `microUsd` is the round's exact price of the gross
// naira payout.
export async function openVaultRedemption(input: {
  chainId: number;
  orderId: string;
  account: string;
  microUsd: bigint;
  grossKobo: bigint;
  roundId: bigint;
}): Promise<VaultResult> {
  const redemptionId = redemptionIdFor(input.orderId);
  const data = encodeFunctionData({
    abi: cashRampVaultAbi,
    functionName: "openRedemption",
    args: [
      redemptionId, railOperationId(rampKeys.escrow(input.orderId)), input.account as Address,
      input.microUsd, input.grossKobo, input.roundId,
    ],
  });
  const { receipt, vault } = await vaultCall(input.chainId, rampKeys.open(input.orderId), data);
  if (receipt.status !== "success") return { status: "failed", txHash: receipt.transactionHash };
  const opened = parseEventLogs({ abi: cashRampVaultAbi, eventName: "RedemptionOpened", logs: vaultLogs(receipt, vault) });
  const [event] = opened;
  if (opened.length !== 1 || !event || event.args.redemptionId !== redemptionId ||
      !same(event.args.account, input.account) || event.args.microUsd !== input.microUsd ||
      event.args.grossKobo !== input.grossKobo || event.args.roundId !== input.roundId) {
    mismatch();
  }
  return { status: "confirmed", txHash: receipt.transactionHash };
}

type Close = { chainId: number; orderId: string; account: string; microUsd: bigint };

async function closeRedemption(
  input: Close,
  functionName: "settleRedemption" | "cancelRedemption" | "reverseRedemption",
  key: string,
): Promise<VaultResult> {
  const redemptionId = redemptionIdFor(input.orderId);
  const data = encodeFunctionData({ abi: cashRampVaultAbi, functionName, args: [redemptionId] });
  const { receipt, vault, token } = await vaultCall(input.chainId, key, data);
  if (receipt.status !== "success") return { status: "failed", txHash: receipt.transactionHash };
  const eventName = ({
    settleRedemption: "RedemptionPaid",
    cancelRedemption: "RedemptionCancelled",
    reverseRedemption: "RedemptionReversed",
  } as const)[functionName];
  const events = parseEventLogs({ abi: cashRampVaultAbi, eventName, logs: vaultLogs(receipt, vault) });
  const [event] = events;
  if (events.length !== 1 || !event || event.args.redemptionId !== redemptionId ||
      !same(event.args.account, input.account) || event.args.microUsd !== input.microUsd) {
    mismatch();
  }
  if (functionName !== "settleRedemption") assertSingleTransfer(receipt, token, vault, input.account, input.microUsd);
  return { status: "confirmed", txHash: receipt.transactionHash };
}

// The naira payout succeeded: the redeemed test dollars return to the reserve.
export function settleVaultRedemption(input: Close): Promise<VaultResult> {
  return closeRedemption(input, "settleRedemption", rampKeys.settle(input.orderId));
}

// The naira payout failed: the escrow returns to the customer's account.
export function cancelVaultRedemption(input: Close): Promise<VaultResult> {
  return closeRedemption(input, "cancelRedemption", rampKeys.cancel(input.orderId));
}

// A paid payout was reversed: the vault repays the customer's account once.
export function reverseVaultRedemption(input: Close): Promise<VaultResult> {
  return closeRedemption(input, "reverseRedemption", rampKeys.reverse(input.orderId));
}

import type { Address } from "viem";

import { cashRampVaultAbi } from "@/backend/services/onchain/abis";
import { rampContracts } from "@/backend/services/onchain/manifests";
import { ANVIL_NGN_USD_ANSWER } from "@/backend/services/onchain/ramp-fixture";
import { publicClientFor } from "@/backend/services/onchain/testnet";
import { rateFromNgnUsdAnswer, type PaystackFxObservation } from "@/backend/services/ramp/paystack/fx";
import { mirroredLatestRoundId, relayRound } from "@/backend/services/ramp/paystack/relay";

// Other suites advance the shared Anvil clock by days, past the vault's round age
// limit. Relay a synthetic N1,600 round at the chain's current time so vault calls
// price against a fresh observation.
export async function relayFreshRound(): Promise<PaystackFxObservation> {
  const { mirror } = rampContracts(31337);
  const { timestamp } = await publicClientFor().getBlock();
  const roundId = (await mirroredLatestRoundId(31337)) + 1n;
  await relayRound(31337, { roundId, answer: ANVIL_NGN_USD_ANSWER, startedAt: timestamp, updatedAt: timestamp });
  return {
    rate: rateFromNgnUsdAnswer(ANVIL_NGN_USD_ANSWER, 8),
    source: { chainId: 31337, feedAddress: mirror, roundId, observedAt: new Date(Number(timestamp) * 1_000) },
  };
}

export async function vaultState(): Promise<{ vault: Address; available: bigint; locked: bigint }> {
  const { vault } = rampContracts(31337);
  const client = publicClientFor();
  const [available, locked] = await Promise.all([
    client.readContract({ address: vault, abi: cashRampVaultAbi, functionName: "available" }),
    client.readContract({ address: vault, abi: cashRampVaultAbi, functionName: "lockedMicroUsd" }),
  ]);
  return { vault, available, locked };
}

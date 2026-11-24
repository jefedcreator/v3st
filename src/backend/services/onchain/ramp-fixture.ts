import { keccak256, toHex, type Address } from "viem";

import { policy } from "@/backend/config/policy";
import { CHAINLINK_NGN_USD } from "@/backend/integrations/chainlink";

import { cashRampVaultAbi, feedMirrorAbi, settlementTokenAbi } from "./abis";
import {
  publicClientFor,
  relayerAccount,
  TestnetError,
  walletClientFor,
  type DeployContractSpec,
  type TestnetManifest,
} from "./testnet";

// A synthetic NGN / USD answer for offline fixtures: $0.000625 per naira, which is
// N1,600 per test dollar and converts both ways without rounding.
export const ANVIL_NGN_USD_ANSWER = 62_500n;

export type FixtureRound = { roundId: bigint; answer: bigint; startedAt: bigint; updatedAt: bigint };

// The cash ramp contracts beside the test settlement token. The relayer (the
// deployer) writes the mirror and operates the vault.
export function rampFixtureSpecs(relayer: Address = relayerAccount().address): DeployContractSpec[] {
  return [
    {
      name: "NgnUsdFeedMirror",
      artifact: "NgnUsdFeedMirror",
      args: [BigInt(CHAINLINK_NGN_USD.chainId), CHAINLINK_NGN_USD.proxy, relayer],
    },
    {
      name: "CashRampVault",
      artifact: "CashRampVault",
      args: (deployed) => {
        const token = deployed.TestSettlementToken;
        const mirror = deployed.NgnUsdFeedMirror;
        if (!token || !mirror) throw new TestnetError("Deploy the settlement token and feed mirror before the vault");
        return [token.address, mirror.address, relayer, BigInt(policy.paystack.fx.vaultMaxRoundAgeSeconds)];
      },
    },
  ];
}

export function rampReserveOperationId(deploymentId: string) {
  return keccak256(toHex(`ramp-reserve:${deploymentId}`));
}

// Deploy-time fixture writes, signed directly before any application process uses
// the relayer: one mirrored round (synthetic unless a live round is given) and the
// vault's reserve. The reserve mint is keyed to the deployment, so a rerun cannot
// mint it twice. Running services relay through the durable path instead.
export async function seedRampFixture(manifest: TestnetManifest, round?: FixtureRound): Promise<FixtureRound> {
  const mirror = manifest.contracts.NgnUsdFeedMirror;
  const vault = manifest.contracts.CashRampVault;
  const token = manifest.contracts.TestSettlementToken;
  if (!mirror || !vault || !token) throw new TestnetError("Anvil deployment has no cash ramp contracts");

  const publicClient = publicClientFor(manifest.rpcUrl);
  const wallet = walletClientFor(relayerAccount(), manifest.rpcUrl);
  let relayed = round;
  if (!relayed) {
    const { timestamp } = await publicClient.getBlock();
    const latest = await publicClient.readContract({
      address: mirror.address, abi: feedMirrorAbi, functionName: "latestRoundId",
    });
    relayed = { roundId: latest + 1n, answer: ANVIL_NGN_USD_ANSWER, startedAt: timestamp, updatedAt: timestamp };
  }

  const writes = [
    await wallet.writeContract({
      address: mirror.address,
      abi: feedMirrorAbi,
      functionName: "relay",
      args: [relayed.roundId, relayed.answer, relayed.startedAt, relayed.updatedAt],
    }),
    await wallet.writeContract({
      address: token.address,
      abi: settlementTokenAbi,
      functionName: "managedMint",
      args: [rampReserveOperationId(manifest.deploymentId), vault.address, policy.paystack.vault.reserveSeedMicroUsd],
    }),
  ];
  for (const hash of writes) {
    const receipt = await publicClient.waitForTransactionReceipt({ hash });
    if (receipt.status !== "success") throw new TestnetError("Cash ramp fixture seed reverted");
  }
  const available = await publicClient.readContract({
    address: vault.address, abi: cashRampVaultAbi, functionName: "available",
  });
  if (available < policy.paystack.vault.reserveSeedMicroUsd) {
    throw new TestnetError("Cash ramp vault reserve was not seeded");
  }
  return relayed;
}

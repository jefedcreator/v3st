import { encodeFunctionData } from "viem";

import { db } from "@/server/db";
import { customerChainId } from "@/backend/services/app/network";
import { RetryableError } from "@/backend/services/jobs/types";
import { feedMirrorAbi } from "@/backend/services/onchain/abis";
import { publicClientOn } from "@/backend/services/onchain/chains";
import { rampContracts } from "@/backend/services/onchain/manifests";
import { performRelayerCall, rebroadcastRelayerCall } from "@/backend/services/wallets/managed-transfers";
import { canonicalJson, sha256Hex } from "@/utils";

import { ProviderError } from "../errors";
import { chainlinkSource, type SourceRound } from "./chainlink-source";
import { fxRelayEnabled, paystackCashEnabled } from "./config";

export type RelayRound = Pick<SourceRound, "roundId" | "answer" | "startedAt" | "updatedAt">;

function relayKeyPrefix(deploymentId: string): string {
  return `fx-relay:${deploymentId}:`;
}

// Copies one round into the network's feed mirror through the relayer's durable
// transaction path, so the relay shares the nonce allocator with every other
// relayer transaction.
export async function relayRound(chainId: number, round: RelayRound): Promise<void> {
  const { mirror, deploymentId } = rampContracts(chainId);
  const data = encodeFunctionData({
    abi: feedMirrorAbi,
    functionName: "relay",
    args: [round.roundId, round.answer, round.startedAt, round.updatedAt],
  });
  const receipt = await performRelayerCall({
    key: `${relayKeyPrefix(deploymentId)}${round.roundId}`,
    chainId,
    to: mirror,
    data,
    requestHash: sha256Hex(canonicalJson([deploymentId, mirror, data])),
    gas: 150_000n,
    simulate: true,
  });
  if (receipt.status !== "success") throw new RetryableError("FX_RELAY_REVERTED");
}

export async function mirroredLatestRoundId(chainId: number): Promise<bigint> {
  const { mirror } = rampContracts(chainId);
  return publicClientOn(chainId).readContract({ address: mirror, abi: feedMirrorAbi, functionName: "latestRoundId" });
}

export const rampFxRelay = {
  async run(chainId: number = customerChainId()): Promise<"disabled" | "current" | "relayed"> {
    if (!fxRelayEnabled(chainId) || !paystackCashEnabled()) return "disabled";
    const { deploymentId } = rampContracts(chainId);

    // A relay signed before a crash may never have reached the node. Send it first,
    // so the next relayer transaction never waits behind its nonce.
    const pending = await db.localChainTransfer.findFirst({
      where: { deploymentId, key: { startsWith: relayKeyPrefix(deploymentId) } },
      orderBy: { nonce: "desc" },
      select: { key: true },
    });
    if (pending) await rebroadcastRelayerCall(pending.key, chainId);

    const source = await chainlinkSource().latestRound();
    if (source.answer <= 0n || source.startedAt === 0n || source.updatedAt < source.startedAt ||
        source.answeredInRound < source.roundId) {
      throw new ProviderError("transient", "FX_SOURCE_INVALID_ROUND");
    }
    if (source.roundId <= await mirroredLatestRoundId(chainId)) return "current";
    await relayRound(chainId, source);
    return "relayed";
  },
};

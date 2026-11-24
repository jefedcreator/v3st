import { parseAbi } from "viem";

import {
  publicClientFor,
  relayerAccount,
  TestnetError,
  walletClientFor,
  type DeployContractSpec,
  type TestnetManifest,
} from "./testnet";

export const ANVIL_USD_NGN_FEED_DECIMALS = 8;

export const anvilUsdNgnFeedSpec = {
  name: "MockUsdNgnFeed",
  artifact: "MockUsdNgnFeed",
  args: [ANVIL_USD_NGN_FEED_DECIMALS],
} satisfies DeployContractSpec;

const mockUsdNgnFeedAbi = parseAbi([
  "function setRound(uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)",
  "function latestRoundId() view returns (uint80)",
]);

export async function seedAnvilUsdNgnFeed(manifest: TestnetManifest): Promise<void> {
  const feed = manifest.contracts[anvilUsdNgnFeedSpec.name];
  if (!feed) throw new TestnetError("Anvil deployment has no MockUsdNgnFeed");

  const publicClient = publicClientFor(manifest.rpcUrl);
  const wallet = walletClientFor(relayerAccount(), manifest.rpcUrl);
  const { timestamp } = await publicClient.getBlock();
  const roundId = await publicClient.readContract({
    address: feed.address,
    abi: mockUsdNgnFeedAbi,
    functionName: "latestRoundId",
  }) + 1n;
  const answer = 1_500n * 10n ** BigInt(ANVIL_USD_NGN_FEED_DECIMALS);
  const hash = await wallet.writeContract({
    address: feed.address,
    abi: mockUsdNgnFeedAbi,
    functionName: "setRound",
    args: [roundId, answer, timestamp, timestamp, roundId],
  });
  const receipt = await publicClient.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") throw new TestnetError("Anvil FX fixture seed reverted");
}

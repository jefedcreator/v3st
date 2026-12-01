import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadEnv } from "vite";
import { defineConfig } from "vitest/config";

const dirname = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig(({ mode }) => {
  const loaded = loadEnv(mode === "test" ? "test" : mode, process.cwd(), "");
  return {
    resolve: {
      alias: {
        "@": path.resolve(dirname, "src"),
      },
    },
    esbuild: { jsx: "automatic" },
    test: {
      environment: "node",
      testTimeout: 30_000,
      hookTimeout: 30_000,
      fileParallelism: false,
      include: ["tests/**/*.test.ts"],
      setupFiles: ["tests/setup.ts"],
      globalSetup: ["tests/global-setup.ts"],
      env: {
        DATABASE_URL: process.env.TEST_DATABASE_URL ?? loaded.TEST_DATABASE_URL ?? "",
        APP_STAGE: "beta",
        APP_CUSTOMER_CHAIN: "testnet",
        PRIVY_MODE: "simulated",
        YELLOWCARD_MODE: "simulated",
        // Keep Prisma's dotenv loader from enabling provider-backed jobs in the
        // local test worker. Tests that exercise those paths configure fixtures.
        BASE_SEPOLIA_RPC_URL: "",
        BASE_SEPOLIA_RELAYER_PRIVATE_KEY: "",
        BASE_SEPOLIA_KEEPER_PRIVATE_KEY: "",
        PAYSTACK_SECRET_KEY: "",
        PAYSTACK_CASH_ENABLED: "0",
        // Tests never read Chainlink on Base mainnet; source reads use injected fixtures.
        CHAINLINK_SOURCE_RPC_URL: "",
        SIMULATED_IDENTITY_SECRET: "vitest-simulated-identity-secret-0001",
        PAYCREST_SIM_WEBHOOK_SECRET: "paycrest-test-secret",
        RATE_LIMIT_SECRET: "vitest-rate-limit-secret-00000000000000001",
        NEXT_PUBLIC_APP_URL: "http://localhost:3000",
      },
    },
  };
});

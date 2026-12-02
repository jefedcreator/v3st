ALTER TABLE "users" ADD COLUMN "privyWalletAddress" TEXT;

CREATE UNIQUE INDEX "users_privyWalletAddress_key" ON "users"("privyWalletAddress");

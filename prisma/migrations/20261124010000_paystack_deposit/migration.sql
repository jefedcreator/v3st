ALTER TABLE "ramp_orders"
    ADD COLUMN "checkoutUrl" TEXT,
    ADD COLUMN "quoteFeedAddress" TEXT,
    ADD COLUMN "quoteRoundId" TEXT,
    ADD COLUMN "quoteObservedAt" TIMESTAMP(3),
    ADD COLUMN "depositPaidAt" TIMESTAMP(3),
    ADD COLUMN "depositTransactionId" BIGINT,
    ADD COLUMN "depositRecipient" TEXT,
    ADD COLUMN "depositRefundRef" TEXT,
    ADD COLUMN "paystackPayoutWallet" TEXT,
    ADD COLUMN "paystackRecipientCode" TEXT,
    ADD COLUMN "paystackPayoutStage" TEXT;

ALTER TABLE "withdrawal_quotes"
    ADD COLUMN "quoteFeedAddress" TEXT,
    ADD COLUMN "quoteRoundId" TEXT,
    ADD COLUMN "quoteObservedAt" TIMESTAMP(3);

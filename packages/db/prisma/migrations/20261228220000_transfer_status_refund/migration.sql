CREATE TYPE "TransferStatus" AS ENUM ('Pending', 'Confirmed', 'Refunded');

ALTER TABLE "WalletTransfer"
ADD COLUMN "status" "TransferStatus" NOT NULL DEFAULT 'Confirmed',
ADD COLUMN "reason" TEXT;

CREATE INDEX "WalletTransfer_userId_direction_status_idx" ON "WalletTransfer"("userId", "direction", "status");

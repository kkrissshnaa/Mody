-- DropForeignKey
ALTER TABLE "TokenConversion" DROP CONSTRAINT "TokenConversion_userId_fkey";

-- DropTable
DROP TABLE "TokenConversion";

-- DropEnum
DROP TYPE "ConversionDirection";

-- CreateEnum
CREATE TYPE "TransferDirection" AS ENUM ('DepositFromWallet', 'WithdrawToWallet');

-- AlterTable
ALTER TABLE "User"
DROP COLUMN "usdtBalance",
ADD COLUMN "bonusBalance" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN "bonusGranted" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "Position"
ADD COLUMN "bonusCost" INTEGER NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "WalletTransfer" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "direction" "TransferDirection" NOT NULL,
    "asset" TEXT NOT NULL DEFAULT 'USDT',
    "amount" INTEGER NOT NULL,
    "walletAddress" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "WalletTransfer_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "WalletTransfer_userId_createdAt_idx" ON "WalletTransfer"("userId", "createdAt");

-- AddForeignKey
ALTER TABLE "WalletTransfer" ADD CONSTRAINT "WalletTransfer_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

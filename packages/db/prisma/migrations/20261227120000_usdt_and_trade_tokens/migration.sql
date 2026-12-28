-- CreateEnum
CREATE TYPE "ConversionDirection" AS ENUM ('UsdtToTradeToken', 'TradeTokenToUsdt');

-- AlterTable
ALTER TABLE "User"
RENAME COLUMN "usdcBalance" TO "usdtBalance";

-- AlterTable
ALTER TABLE "User"
ADD COLUMN "tradeTokenBalance" INTEGER NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "TokenConversion" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "direction" "ConversionDirection" NOT NULL,
    "amount" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TokenConversion_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "TokenConversion_userId_createdAt_idx" ON "TokenConversion"("userId", "createdAt");

-- AddForeignKey
ALTER TABLE "TokenConversion" ADD CONSTRAINT "TokenConversion_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

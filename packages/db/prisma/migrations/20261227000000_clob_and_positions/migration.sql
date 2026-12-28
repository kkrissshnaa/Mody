-- CreateEnum
CREATE TYPE "OrderStatus" AS ENUM ('Open', 'Partial', 'Filled', 'Cancelled');

-- AlterTable
ALTER TABLE "User"
ADD COLUMN "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
ADD COLUMN "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
ALTER COLUMN "usdcBalance" SET DEFAULT 0;

-- AlterTable
ALTER TABLE "Market"
ADD COLUMN "creatorId" TEXT,
ADD COLUMN "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
ADD COLUMN "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
ALTER COLUMN "yesOrderbook" SET DEFAULT '{"bids":[],"asks":[]}',
ALTER COLUMN "noOrderbook" SET DEFAULT '{"bids":[],"asks":[]}',
ALTER COLUMN "totalQty" SET DEFAULT 0;

-- AlterTable
ALTER TABLE "Position"
ADD COLUMN "qty" INTEGER NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "OrderHistory"
ADD COLUMN "positionType" "PositionType",
ADD COLUMN "status" "OrderStatus" NOT NULL DEFAULT 'Filled',
ADD COLUMN "filledQty" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
ADD COLUMN "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

-- CreateIndex
CREATE UNIQUE INDEX "User_address_key" ON "User"("address");

-- CreateIndex
CREATE UNIQUE INDEX "Position_userId_marketId_type_key" ON "Position"("userId", "marketId", "type");

-- CreateIndex
CREATE INDEX "OrderHistory_userId_createdAt_idx" ON "OrderHistory"("userId", "createdAt");

-- CreateIndex
CREATE INDEX "OrderHistory_marketId_idx" ON "OrderHistory"("marketId");

-- AddForeignKey
ALTER TABLE "Market" ADD CONSTRAINT "Market_creatorId_fkey" FOREIGN KEY ("creatorId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
